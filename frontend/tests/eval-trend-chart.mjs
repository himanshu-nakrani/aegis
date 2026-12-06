// Start the production frontend and a disposable, unauthenticated local API.
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/eval-trend-chart.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const screenshots = process.env.SCREENSHOT_DIR;

async function request(path, method = "GET", payload, signal) {
  const response = await fetch(api + path, {
    method,
    signal,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${response.ok ? "" : await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function completedRun(workflowId, input_text) {
  const { id } = await request("/api/runs", "POST", { workflow_id: workflowId, input_text });
  const timeout = 15_000;
  const deadline = performance.now() + timeout;
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const { status } = await request(`/api/runs/${id}`, "GET", undefined, signal);
    assert(performance.now() < deadline, `Run ${id}: exceeded ${timeout}ms deadline`);
    if (status === "completed") return id;
    assert(["pending", "running"].includes(status), `Run ${id}: ${status}`);
    await delay(100, undefined, { signal });
  }
}

async function checkChart(browser, workflowId, scores, width) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 1000 },
    hasTouch: width === 390,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(15_000);
  try {
    await page.goto(`${frontend}/workflows/${workflowId}`);
    if (width === 390) await page.getByRole("button", { name: "Show workflow tools", exact: true }).click();
    await page.getByRole("tab", { name: "Quality", exact: true }).click();

    const panel = page.getByRole("tabpanel", { name: "Quality", exact: true });
    const card = panel.locator(".surface-card").filter({ has: page.getByRole("heading", { name: "Evaluation", exact: true }) });
    const footer = card.getByText("Recent eval runs (aggregate / 5)", { exact: true });
    await footer.waitFor();
    if (screenshots) {
      await page.mouse.move(width - 1, 0);
      await card.screenshot({ path: join(screenshots, `card-${width}.png`), animations: "disabled" });
      await page.screenshot({ path: join(screenshots, `context-${width}.png`), animations: "disabled" });
    }

    const { plotHeight, bars } = await footer.evaluate(label => {
      const plot = label.parentElement.previousElementSibling;
      const { height, bottom } = plot.getBoundingClientRect();
      return {
        plotHeight: height,
        bars: [...plot.children].map(wrapper => {
          const bar = wrapper.firstElementChild.getBoundingClientRect();
          return { height: bar.height, bottomGap: bottom - bar.bottom, wrapperHeight: wrapper.getBoundingClientRect().height };
        }),
      };
    });
    const dimensions = `plot=${plotHeight}px; wrappers=[${bars.map(bar => bar.wrapperHeight)}]; bars=[${bars.map(bar => bar.height)}]`;
    assert(plotHeight > 0, `Plot has no height: ${dimensions}`);
    assert.equal(bars.length, scores.length, `One bar per evaluated run: ${dimensions}`);
    assert(bars.every(bar => bar.height > 0), `Expected visible bars: ${dimensions}`);
    for (const [index, bar] of bars.entries()) {
      const expected = plotHeight * Math.max(0.08, scores[index] / 5);
      assert(Math.abs(bar.height - expected) < 1, `Bar ${index}: expected ${expected}px, got ${bar.height}px`);
      assert(Math.abs(bar.bottomGap) < 1, `Bar ${index} must align to the bottom of the chart`);
    }
    console.log(`PASS ${width}px: ${dimensions}; scores=[${scores}]`);
  } finally {
    await page.close();
  }
}

const node = (id, x, data) => ({ id, type: "baseNode", position: { x, y: 100 }, data });
let workflow;
let browser;
try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  workflow = await request("/api/workflows", "POST", {
    name: "Evaluation trend",
    graph_json: {
      nodes: [
        node("start", 100, { nodeType: "trigger", triggerType: "manual", label: "Start" }),
        node("evalalpha", 400, { nodeType: "evaluation", evalType: "substring", evalExpected: "alpha", label: "Check alpha" }),
        node("evalbeta", 700, { nodeType: "evaluation", evalType: "substring", evalExpected: "beta", label: "Check beta" }),
        node("end", 1000, { nodeType: "end", label: "End" }),
      ],
      edges: [["start", "evalalpha"], ["evalalpha", "evalbeta"], ["evalbeta", "end"]]
        .map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
    },
  });
  const runIds = [];
  for (const input of ["alpha", "neither", "alpha beta", "beta", "neither", "alpha beta"]) {
    // SQLite stores run creation timestamps with second precision.
    if (runIds.length) await delay(1_000);
    runIds.push(await completedRun(workflow.id, input));
  }
  const { eval_trend: points } = await request(`/api/workflows/${workflow.id}/quality`);
  assert.deepEqual(points.map(point => point.run_id), runIds);
  const scores = points.map(point => point.aggregate);
  assert.deepEqual(scores, [3, 1, 5, 3, 1, 5]);

  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const width of [1440, 390]) {
    try {
      await checkChart(browser, workflow.id, scores, width);
    } catch (error) {
      console.error(`FAIL ${width}px:`, error.message);
      process.exitCode = 1;
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
  }
}
