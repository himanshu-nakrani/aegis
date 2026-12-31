// Run against a production frontend and an unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/home-retry-focus.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, EVIDENCE_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const workflowsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/workflows`;
const evidence = process.env.EVIDENCE_DIR;
const builds = [["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const isWorkflowsGet = request => request.url() === workflowsUrl && request.method() === "GET";
const outageDetail = "Workflows temporarily unavailable";

async function screenshot(page, name) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled" });
}

async function checkRetry(browser, build, origin, viewport, workflow, fixedTime) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  const label = `${build} ${viewport.width}px`;
  const requests = { initial: 0, failedRetry: 0, recovery: 0 };
  let phase = "initial";
  let releaseRetry;
  const hold = new Promise(resolve => { releaseRetry = resolve; });

  try {
    await page.clock.setFixedTime(fixedTime);
    await page.route(workflowsUrl, async route => {
      if (!isWorkflowsGet(route.request())) return route.continue();
      requests[phase]++;
      if (phase === "recovery") return route.continue();
      if (phase === "failedRetry") await hold;
      return route.fulfill({
        status: 503,
        headers: { "access-control-allow-origin": new URL(origin).origin },
        json: { detail: outageDetail },
      });
    });
    await page.goto(origin);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true });
    const skeleton = page.getByRole("status", { name: "Loading workspace overview…" });
    const failure = page.getByRole("heading", { name: "API request failed", exact: true });
    const detail = page.getByText(outageDetail, { exact: true });
    await retry.waitFor();
    await detail.waitFor();
    assert.equal(requests.initial, 2, "the initial fetch and its automatic retry should fail");
    const button = await retry.elementHandle();
    const buttonState = () => button.evaluate(el => ({
      focused: el.isConnected && document.activeElement === el,
      tag: document.activeElement.tagName,
      busy: el.getAttribute("aria-busy"),
    }));
    await retry.focus();
    assert((await buttonState()).focused, "Retry should be focused before Enter");

    phase = "failedRetry";
    const started = page.waitForRequest(isWorkflowsGet);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(skeleton).waitFor();
    const held = await buttonState();
    const detailVisible = await detail.isVisible();
    const skeletonVisible = await skeleton.isVisible();
    await screenshot(page, `${build}-held-${viewport.width}`);

    releaseRetry();
    await retry.waitFor();
    assert.equal(requests.failedRetry, 2, "the manual retry and its automatic attempt should fail");
    const failed = await buttonState();
    const retryEnabled = await retry.isEnabled();

    phase = "recovery";
    if (!failed.focused) await retry.focus();
    const recovered = page.waitForResponse(response => isWorkflowsGet(response.request()));
    await page.keyboard.press("Enter");
    const response = await recovered;
    assert.equal(response.status(), 200, "recovery should come from the real backend");
    assert((await response.json()).some(item => item.id === workflow.id), "the API should return the test workflow");
    const library = page.getByRole("region", { name: "Workflow library" });
    await library.getByRole("link", { name: new RegExp(workflow.name) }).waitFor();
    assert(!(await failure.isVisible()), "the error card should disappear when the workflow list loads");
    assert.equal(requests.recovery, 1);
    if (evidence) {
      await page.waitForLoadState("networkidle");
      await screenshot(page, `${build}-loaded-${viewport.width}`);
    }

    console.log(`${label}: held focus=${held.tag} (same Retry=${held.focused}, aria-busy=${held.busy}), error detail=${detailVisible}, skeleton=${skeletonVisible}; after HTTP 503 focus=${failed.tag} (same Retry=${failed.focused}); real HTTP 200 rendered the workflow list`);
    assert(held.focused && held.busy === "true" && detailVisible && !skeletonVisible,
      "a held retry must keep the same Retry focused and busy, with the error detail visible");
    assert(failed.focused && failed.busy === null && retryEnabled,
      "a failed retry must clear busy and re-enable the same focused Retry");
    console.log(`PASS ${label}: Home Retry`);
  } finally {
    releaseRetry();
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflow;
try {
  const created = await fetch(workflowsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `Home Retry ${randomUUID().slice(0, 8)}`,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    }),
  });
  assert(created.ok, `creating a workflow failed: HTTP ${created.status}`);
  workflow = await created.json();
  const fixedTime = Date.now();
  for (const [build, origin] of builds) {
    for (const viewport of viewports) {
      try {
        await checkRetry(browser, build, origin, viewport, workflow, fixedTime);
      } catch (error) {
        console.error(`FAIL ${build} ${viewport.width}px: ${error}`);
        process.exitCode = 1;
      }
    }
  }
} finally {
  try {
    if (workflow) {
      const removed = await fetch(`${workflowsUrl}/${workflow.id}`, { method: "DELETE" });
      assert.equal(removed.status, 204, "could not delete the test workflow");
    }
  } finally {
    await browser.close();
  }
}
