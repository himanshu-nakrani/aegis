// Run against a production frontend and an unauthenticated, disposable local API (inline execution).
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/hidden-experiment-polls.mjs
// Override FRONTEND_ORIGIN or API_ORIGIN; set SHOTS_DIR to save screenshots.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  if (!response.ok) assert.fail(`${method} ${path}: HTTP ${response.status}: ${await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function until(read, matches) {
  const deadline = Date.now() + 10_000;
  do {
    const value = await read();
    if (matches(value)) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for the fixture");
}

async function createWorkflow() {
  return request("/api/workflows", "POST", {
    name: `Experiment polling ${randomUUID().slice(0, 8)}`,
    graph_json: {
      nodes: [
        { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
        { id: "approval", position: { x: 0, y: 150 }, data: { nodeType: "human_approval", label: "Human approval" } },
        { id: "end", position: { x: 0, y: 300 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [
        { id: "trigger-approval", source: "trigger", target: "approval" },
        { id: "approval-end", source: "approval", target: "end" },
      ],
    },
  });
}

async function runAtWidth(browser, viewport) {
  const { width } = viewport;
  const workflow = await createWorkflow();
  let page;
  let experiment;
  let approved = false;
  let passed = false;

  const pendingRun = async () =>
    (await request("/api/runs?status=awaiting_approval")).find((row) => row.workflow_id === workflow.id);
  const readExperiment = () => request(`/api/experiments/${experiment.id}`);
  const isTerminal = ({ status }) => !["pending", "running"].includes(status);

  async function resolveApproval(run, approved) {
    await request(`/api/runs/${run.id}/approve`, "POST", {
      approval_id: run.metrics_json.pending_approval.approval_id, approved,
    });
  }

  async function screenshot(phase) {
    if (shots) await page.screenshot({ path: join(shots, `${phase}-${width}.png`), animations: "disabled" });
  }

  try {
    page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: width === 390 });
    page.setDefaultTimeout(10_000);
    const dataset = await request("/api/datasets", "POST", {
      workflow_id: workflow.id, name: workflow.name,
    });
    await request(`/api/datasets/${dataset.id}/items`, "POST", { input_text: "Review this example" });
    experiment = await request("/api/experiments", "POST", {
      workflow_id: workflow.id, dataset_id: dataset.id, version_id: workflow.latest_version.id, kind: "batch",
    });
    const waitingRun = await until(pendingRun, Boolean);
    const run = await request(`/api/runs/${waitingRun.id}`);
    assert.equal(run.metrics_json.pending_approval.node_id, "approval");

    const requests = new Map();
    let phase = "initial";
    const listUrl = `${api}/api/experiments?workflow_id=${workflow.id}`;
    const isListRequest = (req) => req.method() === "GET" && req.url() === listUrl;
    page.on("request", (req) => {
      if (isListRequest(req)) requests.set(req, phase);
    });
    const entries = (name) => [...requests].filter(([, phase]) => phase === name).map(([req]) => req);
    const verifyResponses = async (name, status) => {
      for (const req of entries(name)) {
        const response = await req.response();
        assert.equal(response?.status(), 200, `${name}: experiment list response`);
        const rows = await response.json();
        assert.equal(rows.find((row) => row.id === experiment.id)?.status, status, name);
      }
    };

    await page.goto(`${frontend}/workflows/${workflow.id}`);
    const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
    const quality = page.getByRole("tab", { name: "Quality", exact: true });
    const nodes = page.getByRole("tab", { name: "Nodes", exact: true });
    await show.or(quality).filter({ visible: true }).first().waitFor();
    if (await show.isVisible()) await show.click();
    await quality.click();

    const panel = page.getByRole("tabpanel", { name: "Quality" });
    const draft = panel.getByRole("textbox", { name: "New dataset name" });
    await draft.fill("Unsubmitted dataset draft");
    const running = panel.locator("summary").getByText("running", { exact: true });
    await running.waitFor();
    await verifyResponses("initial", "running");
    if (shots) await running.scrollIntoViewIfNeeded();
    await screenshot("quality");

    await nodes.click();
    assert.equal(await nodes.getAttribute("aria-selected"), "true");
    await panel.waitFor({ state: "hidden" });
    phase = "hidden";
    await delay(9_000);
    await screenshot("nodes");

    phase = "reentry";
    await quality.click();
    await running.waitFor();
    assert.equal(await draft.inputValue(), "Unsubmitted dataset draft");
    // A refresh should start immediately, before either build's next scheduled poll.
    await delay(1_800);
    phase = "visible";
    await page.waitForRequest(isListRequest, { timeout: 6_000 });

    const counts = Object.fromEntries(["initial", "hidden", "reentry", "visible"].map((name) => [name, entries(name).length]));
    for (const name of Object.keys(counts)) await verifyResponses(name, "running");
    console.log(`${width}px: initial=${counts.initial}, hidden (9s)=${counts.hidden}, re-entry=${counts.reentry}, visible poll=${counts.visible}; HTTP 200, running; draft retained`);

    phase = "completing";
    await resolveApproval(run, true);
    approved = true;
    await panel.locator("summary").getByText("batch", { exact: true }).waitFor();
    assert.equal((await readExperiment()).status, "completed");
    phase = "completed";
    await delay(4_500);
    assert.equal(entries("completed").length, 0, "Completed experiment was still polled");
    console.log(`${width}px: completed (4.5s)=0 GETs`);

    assert.equal(counts.hidden, 0, "Experiment History polled while Quality was hidden");
    assert(counts.reentry > 0, "Experiment History did not refresh immediately on re-entry");
    passed = true;
  } finally {
    const cleanupErrors = [];
    async function cleanup(action) {
      try {
        await action();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    await cleanup(() => page?.close());
    if (experiment) {
      if (!approved) {
        await cleanup(async () => {
          const { waiting } = await until(
            async () => ({ terminal: isTerminal(await readExperiment()), waiting: await pendingRun() }),
            ({ terminal, waiting }) => terminal || waiting,
          );
          if (waiting) await resolveApproval(await request(`/api/runs/${waiting.id}`), false);
        });
      }
      await cleanup(() => until(readExperiment, isTerminal));
    }
    await cleanup(() => request(`/api/workflows/${workflow.id}`, "DELETE"));
    if (cleanupErrors.length) {
      if (passed) throw new AggregateError(cleanupErrors, "Fixture cleanup failed");
      console.error("Fixture cleanup failed:", cleanupErrors);
    }
  }
  console.log(`PASS ${width}px`);
}

if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await runAtWidth(browser, viewport);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px:`, error);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
