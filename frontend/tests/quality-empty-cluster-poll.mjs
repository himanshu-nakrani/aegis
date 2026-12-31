// With the production frontend and a disposable local API with no runs:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/quality-empty-cluster-poll.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://127.0.0.1:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const trustPath = "/api/observability/trust";
const clustersPath = "/api/observability/errors";
const workflowName = "[external] Quality polling regression";
const signature = "Upstream service unavailable";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const pollWindow = 65_000;
const quietPeriod = 1_000;
const emptyMessage = "Run a workflow to start building trust metrics";

async function request(path, options) {
  const response = await fetch(api + path, options);
  assert(response.ok, `${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

function observeRequests(page) {
  const requests = { [clustersPath]: [], [trustPath]: [] };
  page.on("request", (request) => {
    if (request.method() === "GET") requests[new URL(request.url()).pathname]?.push(request);
  });
  return requests;
}

async function completeRequests(requests) {
  const observed = Object.values(requests).flat();
  for (const request of observed) {
    const response = await request.response();
    assert.equal(response?.status(), 200, request.url());
    assert.equal(await response.finished(), null, request.url());
  }
  await delay(quietPeriod);
  assert.equal(Object.values(requests).flat().length, observed.length, "Requests continued during the quiet period");
}

function newPage(browser, viewport) {
  return browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
}

function failedRun(page, runId) {
  return page.locator(`a[href="/runs/${runId}"]`).getByTitle(signature, { exact: true });
}

async function screenshot(page, state, width) {
  if (!screenshots) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(screenshots, `${state}-${width}.png`), animations: "disabled", fullPage: true });
}

async function measure(browser, viewport, runId) {
  const state = runId ? "populated" : "empty";
  const page = await newPage(browser, viewport);
  page.setDefaultTimeout(15_000);
  try {
    const requests = observeRequests(page);
    await page.goto(`${frontend}/observability?view=trust`);
    const ready = page.getByRole("status").filter({ hasText: /^Live updates$/ });
    const clusterTitle = page.getByRole("heading", { name: "Failure clusters", exact: true });
    if (runId) {
      await clusterTitle.waitFor();
      await failedRun(page, runId).waitFor();
      await page.getByText("By rail type · last 1 runs", { exact: true }).waitFor();
    } else {
      await page.getByText(emptyMessage, { exact: true }).waitFor();
      assert.equal(await clusterTitle.count(), 0);
    }
    await ready.waitFor();
    assert.equal(await page.getByRole("button", { name: "Quality", exact: true }).getAttribute("aria-pressed"), "true");

    const polling = delay(pollWindow);
    await screenshot(page, state, viewport.width);
    await polling;
    await completeRequests(requests);
    const clusters = requests[clustersPath].length;
    const trust = requests[trustPath].length;
    console.log(`${viewport.width}px ${state}: ${clusters} cluster GETs, ${trust} trust GETs`);
    assert.equal(trust, 2, "Trust metrics should still load and poll once");
    return clusters;
  } finally {
    await page.close();
  }
}

async function collect(promises) {
  const results = await Promise.allSettled(promises);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function measureStaleReturn(browser, run) {
  const pages = [];
  try {
    await collect(viewports.map(async (viewport) => {
      const page = await newPage(browser, viewport);
      pages.push({ page, width: viewport.width });
      page.setDefaultTimeout(15_000);
      await page.clock.install();
      await page.goto(`${frontend}/observability?view=trust`);
      await failedRun(page, run.run_id).waitFor();
      await page.getByRole("button", { name: "Sessions", exact: true }).click();
      await failedRun(page, run.run_id).waitFor({ state: "detached" });
    }));

    await request(`/api/workflows/${run.workflow_id}`, { method: "DELETE" });
    workflowId = undefined;
    assert.equal((await request(trustPath)).runs_scanned, 0);
    return await collect(pages.map(async ({ page, width }) => {
      await page.clock.fastForward(31_000);
      const requests = observeRequests(page);
      await page.getByRole("button", { name: "Quality", exact: true }).click();
      await page.getByText(emptyMessage, { exact: true }).waitFor();
      await page.getByRole("status").filter({ hasText: /^Live updates$/ }).waitFor();
      await completeRequests(requests);
      await screenshot(page, "stale-return", width);
      const clusters = requests[clustersPath].length;
      const trust = requests[trustPath].length;
      console.log(`${width}px stale return to empty: ${clusters} cluster GETs, ${trust} trust GETs`);
      assert.equal(trust, 1, "Stale trust metrics should refresh on return");
      return clusters;
    }));
  } finally {
    await Promise.all(pages.map(({ page }) => page.close()));
  }
}

const trust = await request(trustPath);
assert(trust.runs_scanned === 0 && trust.guardrail_events.total === 0, "Use a disposable API with an empty Quality dashboard");
assert(!(await request("/api/workflows")).some(({ name }) => name === workflowName), "The fixture workflow must not already exist");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowId;
try {
  const empty = await collect(viewports.map((viewport) => measure(browser, viewport)));
  const run = await request("/v1/ingest/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workflow_name: workflowName, status: "failed", output: signature }),
  });
  workflowId = run.workflow_id;
  const populated = await collect(viewports.map((viewport) => measure(browser, viewport, run.run_id)));
  const staleReturn = await measureStaleReturn(browser, run);
  assert.deepEqual(populated, [2, 2], "Populated Quality should load and poll failure clusters once at both widths");
  assert.deepEqual(staleReturn, [0, 0], "Returning to Quality with stale populated trust data should not request clusters if now empty");
  assert.deepEqual(empty, [0, 0], "Empty Quality should not request failure clusters at either width");
  console.log("PASS: empty Quality skips cluster requests; populated Quality renders clusters and keeps polling");
} finally {
  try {
    await browser.close();
  } finally {
    if (workflowId) await request(`/api/workflows/${workflowId}`, { method: "DELETE" });
  }
}
