// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/cost-retry-focus.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, EVIDENCE_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const dashboardsUrl = `${api}/api/observability/dashboards`;
const evidence = process.env.EVIDENCE_DIR;
const builds = [["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const isDashboardsGet = request => request.url() === dashboardsUrl && request.method() === "GET";
const outage = "Cost dashboards temporarily unavailable";
const retryOutage = "Cost dashboards still unavailable";

async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}

async function screenshot(page, name) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled" });
}

async function checkRetry(browser, build, origin, viewport, workflow) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  const requests = { initial: 0, failedRetry: 0, recovery: 0 };
  let phase = "initial";
  let releaseRetry;
  const hold = new Promise(resolve => { releaseRetry = resolve; });

  try {
    await page.route(dashboardsUrl, async route => {
      if (!isDashboardsGet(route.request())) return route.continue();
      const current = phase;
      requests[current]++;
      if (current === "recovery") return route.continue();
      if (current === "failedRetry") await hold;
      return route.fulfill({
        status: 503,
        headers: { "access-control-allow-origin": new URL(origin).origin },
        json: { detail: current === "initial" ? outage : retryOutage },
      });
    });
    await page.goto(`${origin}/observability?view=cost`);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true });
    const skeleton = page.getByText("Loading cost & usage…", { exact: true });
    const failure = page.getByRole("heading", { name: "API request failed", exact: true });
    const detail = page.getByText(outage, { exact: true });
    await detail.waitFor();
    assert.equal(requests.initial, 3, "initial fetch and both automatic attempts should fail");
    const button = await retry.elementHandle();
    const buttonState = () => button.evaluate(el => ({
      connected: el.isConnected,
      focused: document.activeElement === el,
      tag: document.activeElement.tagName,
      busy: el.getAttribute("aria-busy"),
    }));
    await retry.focus();
    assert((await buttonState()).focused, "Retry should be focused before Enter");

    phase = "failedRetry";
    const started = page.waitForRequest(isDashboardsGet);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(skeleton).waitFor();
    const held = await buttonState();
    const detailVisible = await detail.isVisible();
    const skeletonVisible = await skeleton.isVisible();
    await page.getByTitle("Live updates connected.").waitFor();
    await screenshot(page, `${build}-held-${viewport.width}`);

    releaseRetry();
    await page.getByText(retryOutage, { exact: true }).waitFor();
    assert.equal(requests.failedRetry, 3, "manual retry and both automatic attempts should fail");
    const failed = await buttonState();
    const retryEnabled = await retry.isEnabled();

    phase = "recovery";
    if (!failed.focused) await retry.focus();
    const recovered = page.waitForResponse(response => isDashboardsGet(response.request()));
    await page.keyboard.press("Enter");
    const response = await recovered;
    assert.equal(response.status(), 200, "recovery should come from the real backend");
    const data = await response.json();
    assert(data.by_workflow.some(row => row.workflow_id === workflow.id), "the API should return the seeded usage");
    await page.getByRole("table", { name: "Cost by workflow" })
      .getByText(workflow.name, { exact: true }).waitFor();
    assert(!(await failure.isVisible()), "the error should disappear when the dashboard loads");
    assert.equal(requests.recovery, 1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await screenshot(page, `${build}-loaded-${viewport.width}`);

    console.log(`${build} ${viewport.width}px: held focus=${held.tag}, same Retry mounted=${held.connected}, same Retry focused=${held.focused}, aria-busy=${held.busy}, error detail=${detailVisible}, skeleton=${skeletonVisible}; after HTTP 503 focus=${failed.tag}, same Retry focused=${failed.focused}; real HTTP 200 rendered the dashboard`);
    assert(held.connected && held.focused && held.busy === "true" && detailVisible && !skeletonVisible,
      "a held retry must keep the same Retry mounted, focused and busy, with the error detail visible");
    assert(failed.focused && failed.busy === null && retryEnabled,
      "a failed retry must clear busy and re-enable the same focused Retry");
    console.log(`PASS ${build} ${viewport.width}px: Cost & usage Retry`);
  } finally {
    releaseRetry();
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflow;
try {
  workflow = await request("/api/workflows", {
    name: `Cost Retry ${randomUUID().slice(0, 8)}`,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  });
  const { id } = await request("/api/runs", { workflow_id: workflow.id, input_text: "Seed cost usage" });
  const deadline = Date.now() + 10_000;
  while (true) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === "completed") break;
    assert(["pending", "running"].includes(status) && Date.now() < deadline, `Seed run status: ${status}`);
    await delay(100);
  }

  for (const [build, origin] of builds) {
    for (const viewport of viewports) {
      try {
        await checkRetry(browser, build, origin, viewport, workflow);
      } catch (error) {
        console.error(`FAIL ${build} ${viewport.width}px: ${error}`);
        process.exitCode = 1;
      }
    }
  }
} finally {
  try {
    if (workflow) {
      const removed = await fetch(`${api}/api/workflows/${workflow.id}`, { method: "DELETE" });
      assert.equal(removed.status, 204, "could not delete the seeded workflow");
    }
  } finally {
    await browser.close();
  }
}
