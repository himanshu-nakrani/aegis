// With a production frontend and disposable local SQLite API (inline execution):
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-approval-reconciliation.mjs
// Override FRONTEND_ORIGIN or API_ORIGIN; set SHOTS_DIR to save viewport screenshots.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const workflows = [];
const runs = [];
const failures = [];
const liveStatuses = ["pending", "queued", "running", "awaiting_approval"];
const runPath = (id) => `/api/runs/${id}`;
const pending = (run) => run.metrics_json?.pending_approval;

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function until(read, matches, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (matches(value)) return value;
    await delay(50);
  } while (Date.now() < deadline);
  return value;
}

async function waitForRun(id, status, nodeId) {
  const run = await until(() => request(runPath(id)), (value) =>
    value.status === status && (!nodeId || pending(value)?.node_id === nodeId), status === "completed" ? 24000 : 12000);
  assert.equal(run.status, status, `Run ${id} never reached ${status}`);
  if (nodeId) assert.equal(pending(run)?.node_id, nodeId);
  return run;
}

async function createWorkflow(nodes) {
  const workflow = await request("/api/workflows", "POST", {
    name: `Run approval reconciliation ${crypto.randomUUID()}`,
    graph_json: {
      nodes: nodes.map(([id, nodeType, config]) => ({ id, data: { nodeType, label: id, ...config } })),
      edges: nodes.slice(1).map(([target], index) => ({
        id: `${nodes[index][0]}-${target}`, source: nodes[index][0], target,
      })),
    },
  });
  workflows.push(workflow.id);
  return workflow.id;
}

async function createRun(workflowId, firstGate) {
  const { id } = await request("/api/runs", "POST", { workflow_id: workflowId, input_text: "Approval evidence" });
  runs.push(id);
  return waitForRun(id, "awaiting_approval", firstGate);
}

async function approve(run) {
  await request(`${runPath(run.id)}/approve`, "POST", { approval_id: pending(run).approval_id, approved: true });
}

async function openRun(context, id, configure) {
  const page = await context.newPage();
  const streamPath = `${runPath(id)}/stream`;
  // Observe the real proxied frames without blocking or modifying what the app reads.
  await page.addInitScript((path) => {
    window.runEvents = [];
    const fetchOriginal = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetchOriginal(...args);
      const url = typeof args[0] === "string" && new URL(args[0], location.href);
      if (url && url.pathname === path && response.ok && response.body) {
        const reader = response.clone().body.getReader();
        const decoder = new TextDecoder();
        void (async () => {
          let buffer = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) return;
            const lines = (buffer + decoder.decode(value, { stream: true })).split("\n");
            buffer = lines.pop();
            for (const line of lines) {
              if (line.startsWith("data: ")) window.runEvents.push(JSON.parse(line.slice(6)));
            }
          }
        })().catch(() => {});
      }
      return response;
    };
  }, streamPath);
  await configure?.(page, streamPath);
  await page.goto(`${frontend}/runs/${id}`);
  await page.getByRole("heading", { name: "Run details" }).waitFor();
  return page;
}

async function waitForFrame(page, type, approvalId) {
  await page.waitForFunction(([type, id]) => window.runEvents.some((event) =>
    event.type === type && (!id || event.approval_id === id)), [type, approvalId], { timeout: 5000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function readUi(page) {
  return page.evaluate(() => {
    const value = (label) => Array.from(document.querySelectorAll(".surface-card"))
      .find((card) => card.querySelector("p")?.textContent === label)?.querySelectorAll("p")[1]?.textContent;
    const gate = Array.from(document.querySelectorAll('[role="alert"]'))
      .find((alert) => alert.textContent.includes("Approval required"));
    return {
      status: value("Status"),
      duration: value("Duration"),
      title: document.title,
      gate: gate?.querySelector("span.font-medium")?.textContent ?? null,
      buttons: Array.from(gate?.querySelectorAll("button") ?? [], (button) => button.textContent),
      enabled: Array.from(gate?.querySelectorAll("button:enabled") ?? [], (button) => button.textContent),
      finalOutput: document.querySelector("main")?.textContent.includes("Final output") &&
        document.querySelector("main")?.textContent.includes("Rejected by reviewer"),
    };
  });
}

const hasStatus = (ui, status) => ui.status === status && ui.title.includes(` · ${status}`);
const running = (ui) => hasStatus(ui, "running") && ui.gate === null && ui.buttons.length === 0;
const hasGate = (ui, gate) => hasStatus(ui, "awaiting approval") && ui.gate === gate &&
  ui.enabled.join("/") === "Approve/Reject";
const hasDuration = (ui) => Boolean(ui.duration && ui.duration !== "—");

async function check(page, width, name, matches, timeout = 2500) {
  const ui = await until(() => readUi(page), matches, timeout);
  const pass = matches(ui);
  const line = `${width}px ${name}: ${JSON.stringify(ui)}`;
  console.log(`${pass ? "PASS" : "FAIL"} ${line}`);
  if (!pass) failures.push(line);
  return pass;
}

async function screenshot(page, width, name, atOutput = false) {
  if (!shots) return;
  await page.evaluate(() => document.fonts.ready);
  if (atOutput && width === 390) {
    await page.getByText("Add uses completed output", { exact: false }).evaluate((anchor) => {
      anchor.scrollIntoView({ block: "start" });
      window.scrollBy(0, -80);
    });
  } else {
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(shots, `${width}-${name}.png`), animations: "disabled" });
}

let browser;
let testPassed = false;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  if (shots) await mkdir(shots, { recursive: true });
  const trigger = ["trigger", "trigger", { triggerType: "manual" }];
  const end = ["end", "end"];
  const delayed = await createWorkflow([
    trigger, ["transform", "transform", { template: "Review {{input.text}}" }],
    ["review", "human_approval"], ["delay", "delay", { delaySeconds: 18 }], end,
  ]);
  const consecutive = await createWorkflow([
    trigger, ["review_one", "human_approval"], ["review_two", "human_approval"], end,
  ]);

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    try {
      const parked = await createRun(delayed, "review");
      const a = await openRun(context, parked.id);
      await waitForFrame(a, "approval_required", pending(parked).approval_id);
      assert(hasGate(await readUi(a), "review"), "Tab A never displayed the starting gate");
      await approve(parked);
      await waitForRun(parked.id, "running");
      await check(a, width, "external approval updates attached A", running);
      assert.equal((await request(runPath(parked.id))).status, "running");
      const c = await openRun(context, parked.id, (page, streamPath) =>
        page.route((url) => url.pathname === streamPath, (route) => route.fulfill({
          contentType: "text/event-stream",
          body: 'data: {"type":"stream_end"}\n\n',
        }), { times: 1 }));
      await waitForFrame(c, "stream_end");
      await waitForFrame(c, "approval_decision", pending(parked).approval_id);
      await check(c, width, "fresh C stays running after durable decision replay", running, 800);
      assert.equal((await request(runPath(parked.id))).status, "running", "Replay must be checked during the real delay");
      await screenshot(c, width, "fresh-replay", true);
      await c.close();
      let failedFetches = 0;
      await a.route(`${api}${runPath(parked.id)}`, (route) => {
        failedFetches += 1;
        return route.fulfill({ status: 503 });
      }, { times: 3 });
      assert((await waitForRun(parked.id, "completed")).completed_at);
      await check(a, width, "attached A shows canonical completion duration after failed GETs", (ui) =>
        failedFetches === 3 && hasStatus(ui, "completed") && hasDuration(ui), 10000);
      await screenshot(a, width, "completed-duration");
      await a.close();

      const gateOne = await createRun(consecutive, "review_one");
      const first = await openRun(context, gateOne.id);
      await waitForFrame(first, "approval_required", pending(gateOne).approval_id);
      assert(hasGate(await readUi(first), "review_one"), "Tab A never displayed gate 1");
      await approve(gateOne);
      const gateTwo = await waitForRun(gateOne.id, "awaiting_approval", "review_two");
      assert.notEqual(pending(gateTwo).approval_id, pending(gateOne).approval_id);
      await check(first, width, "attached A advances to distinct gate 2", (ui) => hasGate(ui, "review_two"));
      const second = await openRun(context, gateOne.id);
      await waitForFrame(second, "approval_decision", pending(gateOne).approval_id);
      await waitForFrame(second, "approval_required", pending(gateTwo).approval_id);
      const showsGateTwo = await check(second, width, "fresh C shows gate 2 after replay of gate 1", (ui) => hasGate(ui, "review_two"));
      if (showsGateTwo) {
        const posted = second.waitForResponse((response) => response.url() === `${api}${runPath(gateTwo.id)}/approve`
          && response.request().method() === "POST");
        await second.getByRole("button", { name: "Approve", exact: true }).click();
        const response = await posted;
        assert.equal(response.request().postDataJSON().approval_id, pending(gateTwo).approval_id);
        assert(response.ok());
      } else {
        await approve(gateTwo);
      }
      assert((await waitForRun(gateTwo.id, "completed")).completed_at);
      await check(first, width, "both gates resolve with canonical completion duration", (ui) => hasStatus(ui, "completed") && hasDuration(ui));
      await second.close();
      await first.close();

      const rejected = await createRun(delayed, "review");
      const rejectPage = await openRun(context, rejected.id);
      await waitForFrame(rejectPage, "approval_required", pending(rejected).approval_id);
      await rejectPage.getByRole("button", { name: "Reject", exact: true }).click();
      const failed = await waitForRun(rejected.id, "failed");
      assert.equal(failed.final_output, "Rejected by reviewer");
      assert(failed.completed_at);
      await check(rejectPage, width, "local Reject shows Failed, final output and duration", (ui) =>
        hasStatus(ui, "failed") && ui.finalOutput && hasDuration(ui) && ui.buttons.length === 0);
      await screenshot(rejectPage, width, "local-reject", true);
    } finally {
      await context.close();
    }
  }
  assert.equal(failures.length, 0, `${failures.length} approval reconciliation checks failed`);
  testPassed = true;
} finally {
  const errors = [];
  const cleanup = async (action) => {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  };
  await cleanup(() => browser?.close());
  for (const id of runs) {
    await cleanup(async () => {
      if (liveStatuses.includes((await request(runPath(id))).status)) await request(runPath(id), "DELETE");
    });
  }
  for (const id of workflows) await cleanup(() => request(`/api/workflows/${id}`, "DELETE"));
  if (errors.length > 0) {
    if (testPassed) throw new AggregateError(errors, "Fixture cleanup failed");
    console.error("Fixture cleanup failed:", errors);
  }
}
