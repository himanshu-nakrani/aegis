// With the production frontend and a disposable, unauthenticated API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/eval-run-refresh.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const screenshots = process.env.SCREENSHOT_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    signal: AbortSignal.timeout(5_000),
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${response.ok ? "" : await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function waitForRun(id) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === "completed") return;
    assert(["pending", "queued", "running"].includes(status), `Run ${id}: ${status}`);
    await delay(100);
  }
  assert.fail(`Run ${id} did not complete`);
}

async function runViaApi(workflowId, input_text) {
  const { id } = await request("/api/runs", "POST", { workflow_id: workflowId, input_text });
  await waitForRun(id);
  return id;
}

const node = (id, x, data) => ({ id, type: "baseNode", position: { x, y: 100 }, data });
const graph = {
  nodes: [
    node("start", 100, { nodeType: "trigger", triggerType: "manual", label: "Start" }),
    node("eval", 400, { nodeType: "evaluation", evalType: "substring", evalExpected: "alpha", label: "Check alpha" }),
    node("end", 700, { nodeType: "end", label: "End" }),
  ],
  edges: [["start", "eval"], ["eval", "end"]].map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
};

async function checkRefresh(browser, viewport) {
  let workflow;
  let page;
  try {
    workflow = await request("/api/workflows", "POST", { name: "Evaluation refresh", graph_json: graph });
    await runViaApi(workflow.id, "alpha one");
    await runViaApi(workflow.id, "alpha two");
    const workflowPath = `/api/workflows/${workflow.id}`;
    page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
    page.setDefaultTimeout(5_000);
    const tab = name => page.getByRole("tab", { name, exact: true });
    const panel = name => page.getByRole("tabpanel", { name, exact: true });
    const count = panel("Compare").getByText("Runs", { exact: true }).locator("..").locator("p").last();
    const qualityCount = panel("Quality").getByText(/^\d+ eval runs$/);
    const showTools = async () => {
      const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
      const hide = page.getByRole("button", { name: "Hide workflow tools", exact: true });
      await show.or(hide).waitFor();
      if (await show.isVisible()) await show.click();
    };
    const waitForCount = (locator, expected, timeout) =>
      locator.filter({ hasText: new RegExp(`^${expected}$`) }).waitFor({ timeout });
    const verifyBackend = async (id, expected) => {
      const [history, quality] = await Promise.all([
        request(`${workflowPath}/eval-history`),
        request(`${workflowPath}/quality`),
      ]);
      assert.equal(history.length, expected, "Backend eval history count");
      assert(history.some(run => run.run_id === id), "New run appears in backend eval history");
      assert.equal(quality.eval_run_count, expected, "Backend quality count");
    };
    const checkPanel = async (name, locator, expected, phase) => {
      await tab(name).click();
      let refreshed = true;
      try {
        await waitForCount(locator, expected, 2_000);
      } catch {
        refreshed = false;
      }
      const after = await locator.textContent();
      if (screenshots) {
        await page.mouse.move(viewport.width - 1, 0);
        await page.screenshot({ path: join(screenshots, `${phase}-${name.toLowerCase()}-${viewport.width}.png`), animations: "disabled" });
      }
      console.log(`${refreshed ? "PASS" : "FAIL"} ${viewport.width}px ${phase} ${name}: ${after} (expected ${expected})`);
      if (!refreshed) process.exitCode = 1;
    };

    await page.goto(`${frontend}/workflows/${workflow.id}`);
    await showTools();
    const qualityLoadStarted = performance.now();
    await tab("Quality").click();
    await waitForCount(qualityCount, "2 eval runs");
    await tab("Compare").click();
    await waitForCount(count, "2");

    const apiRunId = await runViaApi(workflow.id, "no match");
    await verifyBackend(apiRunId, 3);
    await tab("Versions").click();
    await checkPanel("Compare", count, "3", "api");
    const picker = panel("Compare").getByRole("combobox", { name: "Compare", exact: true });
    await picker.click();
    const options = await page.getByRole("option").allTextContents();
    const newRunListed = options.length === 3 && options.some(label => label.endsWith("1.00"));
    console.log(`${newRunListed ? "PASS" : "FAIL"} ${viewport.width}px API run picker: ${options.length} options; new score listed=${newRunListed}`);
    if (!newRunListed) process.exitCode = 1;
    await page.keyboard.press("Escape");
    assert(performance.now() - qualityLoadStarted < 30_000, "Quality cache must still be fresh on main");
    await checkPanel("Quality", qualityCount, "3 eval runs", "api");

    await page.getByRole("button", { name: "Run workflow", exact: true }).click();
    await page.getByRole("textbox", { name: "Input", exact: true }).fill("alpha four");
    const [runResponse] = await Promise.all([
      page.waitForResponse(response => response.url() === `${api}/api/runs` && response.request().method() === "POST"),
      page.getByRole("dialog").getByRole("button", { name: "Run", exact: true }).click(),
    ]);
    assert(runResponse.ok(), `Canvas run returned HTTP ${runResponse.status()}`);
    const canvasRun = await runResponse.json();
    await page.getByText("Workflow completed", { exact: true }).waitFor();
    await verifyBackend(canvasRun.id, 4);
    await page.getByRole("button", { name: "Compose", exact: true }).click();
    await showTools();
    assert(performance.now() - qualityLoadStarted < 30_000, "Quality cache must still be fresh on main");
    await checkPanel("Quality", qualityCount, "4 eval runs", "canvas");
    await checkPanel("Compare", count, "4", "canvas");

    const historyUrl = `${api}${workflowPath}/eval-history`;
    const unavailable = route => route.fulfill({
      status: 503,
      headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
      json: { detail: "Eval history temporarily unavailable" },
    });
    const comparePanel = panel("Compare");
    const retry = comparePanel.getByRole("button", { name: "Retry", exact: true });
    await page.route(historyUrl, unavailable);
    await tab("Versions").click();
    await tab("Compare").click();
    const refreshError = comparePanel.getByText("Couldn't refresh eval history", { exact: true });
    await refreshError.waitFor();
    await waitForCount(count, "4");
    await page.unroute(historyUrl, unavailable);
    await retry.click();
    await refreshError.waitFor({ state: "hidden" });
    console.log(`PASS ${viewport.width}px background Retry: kept 4 cached runs and recovered after 503`);

    await picker.click();
    await page.getByRole("option", { name: /1\.00$/ }).click();
    await picker.filter({ hasText: /1\.00$/ }).waitFor();
    // Simulate the bounded history window dropping the selected run.
    const omitSelected = async route => {
      const response = await route.fetch();
      const history = await response.json();
      await route.fulfill({ response, json: history.filter(run => run.run_id !== apiRunId) });
    };
    await page.route(historyUrl, omitSelected);
    await tab("Versions").click();
    await tab("Compare").click();
    await waitForCount(count, "3");
    await picker.filter({ hasText: /5\.00$/ }).waitFor();
    const [comparisonResponse] = await Promise.all([
      page.waitForResponse(response =>
        new URL(response.url()).pathname === `${workflowPath}/compare-runs` && response.ok()),
      comparePanel.getByRole("button", { name: "Compare", exact: true }).click(),
    ]);
    const pair = new URL(comparisonResponse.url()).searchParams;
    assert.notEqual(pair.get("run_b"), apiRunId);
    assert.notEqual(pair.get("run_a"), pair.get("run_b"));
    await page.unroute(historyUrl, omitSelected);
    console.log(`PASS ${viewport.width}px selection: replaced dropped run with an available distinct run`);

    await page.route(historyUrl, unavailable);
    await page.reload();
    await showTools();
    await tab("Compare").click();
    await comparePanel.getByText("Couldn't load eval history", { exact: true }).waitFor();
    await page.unroute(historyUrl, unavailable);
    await retry.click();
    await waitForCount(count, "4");
    console.log(`PASS ${viewport.width}px Retry: recovered eval history after 503`);
  } finally {
    try {
      await page?.close();
    } finally {
      if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
    }
  }
}

let browser;
try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkRefresh(browser, viewport);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser?.close();
}
