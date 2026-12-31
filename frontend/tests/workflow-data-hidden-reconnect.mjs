// Run against the frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/workflow-data-hidden-reconnect.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SHOTS_DIR. Reuse FIXTURE_SUFFIX across screenshot runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const fixtureSuffix = process.env.FIXTURE_SUFFIX ?? randomUUID().slice(0, 8);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const endpoints = ["knowledge", "memory"];
const none = { knowledge: 0, memory: 0 };
const both = { knowledge: 1, memory: 1 };
const draft = "Customers can request a refund within 30 days.";

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

function observeReads(page, workflowPath) {
  const paths = new Map(endpoints.map((name) => [`${workflowPath}/${name}`, name]));
  const reads = new Map();
  page.on("request", (req) => {
    const endpoint = paths.get(new URL(req.url()).pathname);
    if (req.method() === "GET" && endpoint) reads.set(req, { endpoint });
  });
  page.on("response", (response) => {
    const read = reads.get(response.request());
    if (read) read.status = response.status();
  });
  page.on("requestfinished", (req) => {
    const read = reads.get(req);
    if (read) read.finished = true;
  });
  page.on("requestfailed", (req) => {
    const read = reads.get(req);
    if (read) {
      read.finished = true;
      read.error = req.failure()?.errorText ?? "network error";
    }
  });

  return async () => {
    const deadline = Date.now() + 10_000;
    do {
      const size = reads.size;
      const settled = [...reads.values()].every((read) => read.finished);
      await delay(1_000);
      if (settled && reads.size === size) {
        const counts = { ...none };
        for (const { endpoint, error, status } of reads.values()) {
          assert.equal(error, undefined, `${endpoint} GET failed`);
          assert.equal(status, 200, `${endpoint} GET status`);
          counts[endpoint]++;
        }
        reads.clear();
        return counts;
      }
    } while (Date.now() < deadline);
    assert.fail("Data GETs did not settle");
  };
}

async function reconnect(page, readCounts) {
  const context = page.context();
  await page.clock.fastForward(31_000);
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  return readCounts();
}

async function screenshot(page, viewport, state) {
  if (!shots) return;
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, `${state}-${viewport.width}.png`), animations: "disabled" });
}

async function checkAtViewport(browser, viewport) {
  let workflow;
  let page;
  try {
    workflow = await request("/api/workflows", "POST", {
      name: `Data reconnect ${fixtureSuffix}`,
      graph_json: {
        nodes: [
          { id: "trigger", type: "baseNode", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
          { id: "end", type: "baseNode", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
    page.setDefaultTimeout(15_000);
    const readCounts = observeReads(page, `/api/workflows/${workflow.id}`);
    await page.clock.install();
    await page.goto(`${frontend}/workflows/${workflow.id}`);
    if (viewport.width === 390) await page.getByRole("button", { name: "Show workflow tools", exact: true }).click();
    const nodes = page.getByRole("tab", { name: "Nodes", exact: true });
    const selectedNodes = page.getByRole("tab", { name: "Nodes", exact: true, selected: true });
    const data = page.getByRole("tab", { name: "Data", exact: true });
    const panel = page.getByRole("tabpanel", { name: "Data", exact: true });
    const content = panel.getByRole("textbox", { name: "Content", exact: true });
    const waitForData = () => Promise.all([
      panel.getByText("No knowledge documents", { exact: true }).waitFor(),
      panel.getByText("No persisted memory", { exact: true }).waitFor(),
    ]);

    await selectedNodes.waitFor();
    const unvisited = await reconnect(page, readCounts);
    await data.click();
    await waitForData();
    const firstOpen = await readCounts();
    await panel.getByText("Add documents", { exact: true }).click();
    await content.fill(draft);

    await nodes.click();
    await selectedNodes.waitFor();
    await panel.waitFor({ state: "hidden" });
    const hidden = await reconnect(page, readCounts);
    await selectedNodes.waitFor();
    await panel.waitFor({ state: "hidden" });
    await screenshot(page, viewport, "nodes");

    await data.click();
    await waitForData();
    await content.waitFor();
    assert.equal(await content.inputValue(), draft, "Draft text was lost when switching tabs");
    const reentry = await readCounts();
    await screenshot(page, viewport, "data");
    console.log(JSON.stringify({ unvisited, firstOpen, hidden, reentry }));
    assert.deepEqual(unvisited, none, "Data GETs before visiting Data");
    assert.deepEqual(firstOpen, both, "First open should fetch both Data endpoints");
    assert.deepEqual(hidden, none, "Data GETs on reconnect while Nodes is active");
    assert.deepEqual(reentry, both, "Reopening Data should refresh both stale queries");
  } finally {
    try {
      if (page) await page.close();
    } finally {
      if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
    }
  }
}

if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    const label = `${viewport.width}x${viewport.height}`;
    try {
      await checkAtViewport(browser, viewport);
      console.log(`PASS ${label}`);
    } catch (error) {
      console.error(`FAIL ${label}: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
