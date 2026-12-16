// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/observability-summary-gating.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://127.0.0.1:8000";
const screenshotDir = process.env.SCREENSHOT_DIR;
const views = [
  ["trust", "Quality"],
  ["sessions", "Sessions"],
  ["cost", "Cost & usage"],
  ["review", "Review"],
  ["traces", "Traces"],
];

async function post(path, body) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

async function createWorkflow(width, slow = false) {
  const nodes = [
    { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
    ...(slow ? [{ id: "delay", data: { nodeType: "delay", delaySeconds: 8, label: "Delay" } }] : []),
    { id: "end", data: { nodeType: "end", label: "End" } },
  ];
  return post("/api/workflows", {
    name: `Summary benchmark ${width}px ${randomUUID().slice(0, 8)}`,
    graph_json: {
      nodes,
      edges: nodes.slice(1).map(({ id }, i) => ({ id: `edge-${i}`, source: nodes[i].id, target: id })),
    },
  });
}

async function startRun(workflowId) {
  const { id } = await post("/api/runs", { workflow_id: workflowId, input_text: "Summary benchmark" });
  return id;
}

async function deleteWorkflow(id) {
  const response = await fetch(`${api}/api/workflows/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204, "Delete the benchmark workflow and runs");
}

const isSummary = request => request.method() === "GET" && new URL(request.url()).pathname === "/api/observability/summary";

// Observe a copy of the actual browser stream, without replacing any response.
function observeRunEvents() {
  window.runEvents = new Set();
  const originalFetch = window.fetch;
  window.fetch = async (...args) => {
    const response = await originalFetch(...args);
    if (new URL(response.url).pathname === "/api/observability/stream" && response.ok) {
      const reader = response.clone().body.pipeThrough(new TextDecoderStream()).getReader();
      void (async () => {
        let pending = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (pending + value).split("\n");
          pending = lines.pop();
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const event = JSON.parse(line.slice(6));
            if (event.type === "run_started" || event.type === "run_completed") {
              window.runEvents.add(`${event.type}:${event.run_id}`);
            }
          }
        }
      })().catch(() => {}); // The browser aborts the stream when the page closes.
    }
    return response;
  };
}

const waitForRunEvent = (page, type, id) => page.waitForFunction(key => window.runEvents.has(key), `${type}:${id}`);
const runStatus = (page, id, status) => page.locator(`a[href="/runs/${id}"]`).getByText(status, { exact: true });

async function checkDirectViews(browser, viewport) {
  const counts = {};
  for (const [view, label] of views) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    let workflowId;
    try {
      const requests = [];
      const responses = [];
      page.on("request", request => { if (isSummary(request)) requests.push(request); });
      page.on("response", response => { if (isSummary(response.request())) responses.push(response); });
      if (view === "traces") await page.addInitScript(observeRunEvents);
      await page.goto(`${frontend}/observability?view=${view}`);
      const tab = page.getByRole("button", { name: label, exact: true });
      const live = page.getByRole("status").filter({ hasText: /^Live updates$/ });
      await live.waitFor();
      assert.equal(await tab.getAttribute("aria-pressed"), "true", `Open ${label} directly`);
      counts[label] = requests.length;
      if (view !== "traces") continue;

      ({ id: workflowId } = await createWorkflow(viewport.width));
      const runId = await startRun(workflowId);
      await waitForRunEvent(page, "run_completed", runId);
      // Encompass the 500 ms terminal-event debounce before switching views.
      await delay(1_000);
      assert.equal(await tab.getAttribute("aria-pressed"), "true", "Stay on Traces through completion");
      const beforeSwitch = requests.length;
      counts["Traces after completion"] = beforeSwitch - counts.Traces;

      await page.getByRole("button", { name: "Runs", exact: true }).click();
      await runStatus(page, runId, "completed").waitFor();
      await live.waitFor();
      counts["Switch to Runs"] = requests.length - beforeSwitch;
      console.log(`${viewport.width}px ${JSON.stringify(counts)}; completed run visible: ${runId}`);
      assert.equal(responses.length, requests.length, "Every summary GET should receive a response");
      assert(responses.every(response => response.status() === 200), "Summary GETs should succeed");
      if (counts["Switch to Runs"] > 0) {
        const { recent_runs } = await responses[beforeSwitch].json();
        assert(recent_runs.some(run => run.run_id === runId && run.status === "completed"), "Runs fetch returned the completed run");
      }
      if (screenshotDir) {
        await page.mouse.move(0, 0);
        await page.screenshot({ path: join(screenshotDir, `observability-runs-${viewport.width}.png`), animations: "disabled", fullPage: true });
      }
      assert.deepEqual(counts, Object.fromEntries([
        ...views.map(([, name]) => [name, 0]), ["Traces after completion", 0], ["Switch to Runs", 1],
      ]));
    } finally {
      try {
        await page.close();
      } finally {
        if (workflowId) await deleteWorkflow(workflowId);
      }
    }
  }
}

async function checkWarmCache(browser, viewport) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  const workflowIds = [];
  let laterRunId;
  try {
    const { id: workflowId } = await createWorkflow(viewport.width);
    workflowIds.push(workflowId);
    const { id: slowWorkflowId } = await createWorkflow(viewport.width, true);
    workflowIds.push(slowWorkflowId);
    let requests = 0;
    page.on("request", request => { if (isSummary(request)) requests++; });
    await page.addInitScript(observeRunEvents);
    const [initialResponse] = await Promise.all([
      page.waitForResponse(response => isSummary(response.request())),
      page.goto(`${frontend}/observability?view=triage`),
    ]);
    assert(initialResponse.ok());
    const initialTotal = (await initialResponse.json()).run_count;
    await page.getByRole("status").filter({ hasText: /^Live updates$/ }).waitFor();
    const initialRequests = requests;

    await page.getByRole("button", { name: "Traces", exact: true }).click();
    const completedId = await startRun(workflowId);
    await waitForRunEvent(page, "run_started", completedId);
    await waitForRunEvent(page, "run_completed", completedId);
    // Send a nonterminal event after the terminal invalidation debounce.
    await delay(1_000);
    laterRunId = await startRun(slowWorkflowId);
    await waitForRunEvent(page, "run_started", laterRunId);
    const beforeSwitch = requests;

    const [returnResponse] = await Promise.all([
      page.waitForResponse(response => isSummary(response.request()), { timeout: 2_000 }).catch(error => {
        if (error.name !== "TimeoutError") throw error;
        return null;
      }),
      page.getByRole("button", { name: "Runs", exact: true }).click(),
    ]);
    await runStatus(page, completedId, "completed").waitFor();
    await runStatus(page, laterRunId, "running").waitFor();
    const freshTotal = returnResponse ? (await returnResponse.json()).run_count : null;
    const total = page.getByText("Total runs", { exact: true }).locator("..").locator("dd").first();
    if (freshTotal !== null) await total.and(page.getByText(freshTotal.toLocaleString(), { exact: true })).waitFor();
    const displayedTotal = await total.textContent();
    const counts = [initialRequests, beforeSwitch - initialRequests, requests - beforeSwitch];
    console.log(`${viewport.width}px warm cache: initial/Traces/return GETs=${counts.join("/")}; displayed=${displayedTotal}, fetched=${freshTotal}, expected=${initialTotal + 1}`);
    assert.deepEqual(counts, [1, 0, 1]);
    assert(returnResponse, "Timed out waiting for the summary GET response after switching to Runs");
    assert(returnResponse.ok());
    assert.equal(freshTotal, initialTotal + 1);
    assert.equal(displayedTotal, freshTotal.toLocaleString());
  } finally {
    try {
      if (laterRunId) await waitForRunEvent(page, "run_completed", laterRunId);
    } finally {
      await page.close();
      for (const id of workflowIds) await deleteWorkflow(id);
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    for (const check of [checkDirectViews, checkWarmCache]) {
      try {
        await check(browser, viewport);
      } catch (error) {
        console.error(`FAIL ${viewport.width}px ${check.name}:`, error);
        process.exitCode = 1;
      }
    }
  }
} finally {
  await browser.close();
}
