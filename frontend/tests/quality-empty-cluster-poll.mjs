// With the production frontend and a disposable local API with no runs:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/quality-empty-cluster-poll.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const trustPath = "/api/observability/trust";
const clustersPath = "/api/observability/errors";
const workflowName = "[external] Quality polling regression";
const signature = "Upstream service unavailable";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const pollWindow = 65_000;
const quietPeriod = 1_000;

async function request(path, options) {
  const response = await fetch(api + path, options);
  assert(response.ok, `${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function measure(browser, viewport, runId) {
  const state = runId ? "populated" : "empty";
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  try {
    const requests = { [clustersPath]: [], [trustPath]: [] };
    page.on("request", (request) => {
      if (request.method() === "GET") requests[new URL(request.url()).pathname]?.push(request);
    });
    await page.goto(`${frontend}/observability?view=trust`);
    const ready = page.getByRole("status").filter({ hasText: /^Live updates$/ });
    const clusterTitle = page.getByRole("heading", { name: "Failure clusters", exact: true });
    if (runId) {
      await clusterTitle.waitFor();
      await page.locator(`a[href="/runs/${runId}"]`).getByTitle(signature, { exact: true }).waitFor();
      await page.getByText("By rail type · last 1 runs", { exact: true }).waitFor();
    } else {
      await page.getByText("Run a workflow to start building trust metrics", { exact: true }).waitFor();
      assert.equal(await clusterTitle.count(), 0);
    }
    await ready.waitFor();
    assert.equal(await page.getByRole("button", { name: "Quality", exact: true }).getAttribute("aria-pressed"), "true");

    const polling = delay(pollWindow);
    if (screenshots) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(screenshots, `${state}-${viewport.width}.png`), animations: "disabled", fullPage: true });
    }
    await polling;
    const observed = Object.values(requests).flat();
    for (const request of observed) {
      const response = await request.response();
      assert.equal(response?.status(), 200, request.url());
      assert.equal(await response.finished(), null, request.url());
    }
    await delay(quietPeriod);
    assert.equal(Object.values(requests).flat().length, observed.length, "Requests continued during the quiet period");
    const clusters = requests[clustersPath].length;
    const trust = requests[trustPath].length;
    console.log(`${viewport.width}px ${state}: ${clusters} cluster GETs, ${trust} trust GETs`);
    assert.equal(trust, 2, "Trust metrics should still load and poll once");
    return clusters;
  } finally {
    await page.close();
  }
}

async function measureBoth(browser, runId) {
  const results = await Promise.allSettled(viewports.map((viewport) => measure(browser, viewport, runId)));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

const trust = await request(trustPath);
assert(trust.runs_scanned === 0 && trust.guardrail_events.total === 0, "Use a disposable API with an empty Quality dashboard");
assert(!(await request("/api/workflows")).some(({ name }) => name === workflowName), "The fixture workflow must not already exist");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowId;
try {
  const empty = await measureBoth(browser);
  const run = await request("/v1/ingest/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workflow_name: workflowName, status: "failed", output: signature }),
  });
  workflowId = run.workflow_id;
  const populated = await measureBoth(browser, run.run_id);
  assert.deepEqual(populated, [2, 2], "Populated Quality should load and poll failure clusters once at both widths");
  assert.deepEqual(empty, [0, 0], "Empty Quality should not request failure clusters at either width");
  console.log("PASS: empty Quality skips cluster requests; populated Quality renders clusters and keeps polling");
} finally {
  try {
    await browser.close();
  } finally {
    if (workflowId) await request(`/api/workflows/${workflowId}`, { method: "DELETE" });
  }
}
