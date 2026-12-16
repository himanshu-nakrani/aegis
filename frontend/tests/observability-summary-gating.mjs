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
const summaryUrl = `${api}/api/observability/summary`;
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

// Observe a copy of the actual browser stream, without replacing any response.
function observeCompletedRuns() {
  window.completedRunIds = new Set();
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
            if (event.type === "run_completed") window.completedRunIds.add(event.run_id);
          }
        }
      })().catch(() => {}); // The browser aborts the stream when the page closes.
    }
    return response;
  };
}

async function checkWidth(browser, viewport) {
  const counts = {};
  for (const [view, label] of views) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    let workflowId;
    try {
      const requests = [];
      const responses = [];
      const isSummary = request => request.method() === "GET" && request.url() === summaryUrl;
      page.on("request", request => { if (isSummary(request)) requests.push(request); });
      page.on("response", response => { if (isSummary(response.request())) responses.push(response); });
      if (view === "traces") await page.addInitScript(observeCompletedRuns);
      await page.goto(`${frontend}/observability?view=${view}`);
      const tab = page.getByRole("button", { name: label, exact: true });
      const live = page.getByRole("status").filter({ hasText: /^Live updates$/ });
      await live.waitFor();
      assert.equal(await tab.getAttribute("aria-pressed"), "true", `Open ${label} directly`);
      counts[label] = requests.length;
      if (view !== "traces") continue;

      ({ id: workflowId } = await post("/api/workflows", {
        name: `Summary benchmark ${viewport.width}px ${randomUUID().slice(0, 8)}`,
        graph_json: {
          nodes: [
            { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
            { id: "end", data: { nodeType: "end", label: "End" } },
          ],
          edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
        },
      }));
      const { id: runId } = await post("/api/runs", { workflow_id: workflowId, input_text: "Summary benchmark" });
      await page.waitForFunction(id => window.completedRunIds.has(id), runId);
      // Encompass the 500 ms terminal-event debounce before switching views.
      await delay(1_000);
      assert.equal(await tab.getAttribute("aria-pressed"), "true", "Stay on Traces through completion");
      const beforeSwitch = requests.length;
      counts["Traces after completion"] = beforeSwitch - counts.Traces;

      await page.getByRole("button", { name: "Runs", exact: true }).click();
      await page.locator(`a[href="/runs/${runId}"]`).getByText("completed", { exact: true }).waitFor();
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
        if (workflowId) {
          const response = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
          assert.equal(response.status, 204, "Delete the benchmark workflow and run");
        }
      }
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    try {
      await checkWidth(browser, viewport);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px:`, error);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
