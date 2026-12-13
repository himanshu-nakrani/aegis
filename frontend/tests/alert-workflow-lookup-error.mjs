// With the production frontend and a disposable local API without alert rules running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-workflow-lookup-error.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const alerts = "/api/alerts";
const workflows = "/api/workflows";
const workflowUrl = new URL(workflows, api).href;
const message = "Couldn't load workflow names";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", body) {
  const response = await fetch(new URL(path, api), {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

function createRule(workflowId, threshold) {
  return request(alerts, "POST", {
    workflow_id: workflowId,
    metric: "failure_rate",
    operator: "gt",
    threshold,
    window_minutes: 60,
    enabled: true,
  });
}

async function screenshot(page, section, phase, width) {
  if (!evidence) return;
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, `${phase}-${width}.png`), animations: "disabled" });
}

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  const section = page.locator("#settings-alerts");
  const error = section.getByText(message, { exact: true });
  const retry = section.getByRole("button", { name: "Retry", exact: true });
  const retrying = section.getByRole("button", { name: "Retrying…", exact: true });
  const scope = (label) => section.getByText(label, { exact: true });
  const scopedSwitch = (label) => section.getByRole("switch", {
    name: `failure_rate > 0.5 · 60m · workflow ${label}`,
    exact: true,
  });
  const workflowGet = (request) => request.method() === "GET" && request.url() === workflowUrl;
  let globalRule;
  let scopedRule;
  let workflow;

  try {
    globalRule = await createRule(null, 0.9);
    let workflowRequests = 0;
    page.on("request", (request) => { if (workflowGet(request)) workflowRequests++; });
    await page.goto(`${frontend}/settings`);
    await scope("All workflows").waitFor();
    assert.equal(workflowRequests, 0, "global-only rules should not initiate a workflow lookup");
    assert.equal(await error.count(), 0, "global-only rules should not show a lookup error");

    workflow = await request(workflows, "POST", {
      name: `Intake review ${randomUUID().slice(0, 8)}`,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    scopedRule = await createRule(workflow.id, 0.5);

    await page.route(workflowUrl, (route) => workflowGet(route.request())
      ? route.fulfill({
          status: 503,
          headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
          json: { detail: "Workflows temporarily unavailable" },
        })
      : route.continue());
    let failures = 0;
    await Promise.all([
      page.waitForResponse((response) =>
        workflowGet(response.request()) && response.status() === 503 && ++failures === 3),
      page.reload(),
    ]);
    await scope(workflow.id).waitFor();
    await scopedSwitch(workflow.id).waitFor();
    assert(await scopedSwitch(workflow.id).isEnabled(), "the UUID-labelled rule must remain usable");
    await error.waitFor({ timeout: 2000 }).catch((cause) => {
      if (cause.name !== "TimeoutError") throw cause;
    });
    await screenshot(page, section, "failure", viewport.width);
    assert.equal(await error.count(), 1, `after ${failures} HTTP 503s, expected one workflow lookup error (UUID fallback rendered)`);
    assert(await retry.isVisible(), "workflow lookup error should offer Retry");

    const retryFailed = error.locator("..").getByRole("status").filter({ hasText: /^Retry failed\. Try again\.$/ });
    assert.equal(await retryFailed.count(), 0, "the initial failure should not announce a failed retry");
    await retry.click();
    await retryFailed.waitFor({ state: "attached", timeout: 10_000 });
    assert(await retry.isEnabled(), "another Retry should be available after a failed retry");
    console.log(`${viewport.width}px: live region announced "${await retryFailed.textContent()}"`);

    await page.unroute(workflowUrl);
    let releaseRetry;
    const gate = new Promise((resolve) => { releaseRetry = resolve; });
    await page.route(workflowUrl, async (route) => {
      if (workflowGet(route.request())) await gate;
      await route.continue();
    });
    try {
      await retry.click();
      await retrying.waitFor();
      assert(await error.isVisible(), "the lookup error stays visible while retrying");
      assert(await scope(workflow.id).isVisible(), "the UUID fallback stays visible while retrying");
      assert(await retrying.isDisabled(), "Retry should not start a second request while fetching");
    } finally {
      releaseRetry();
    }
    await scope(workflow.name).waitFor();
    await scopedSwitch(workflow.name).waitFor();
    assert.equal(await error.count(), 0, "Retry should clear the error after a successful lookup");
    assert.equal(await retry.or(retrying).count(), 0, "Retry should disappear when the names load");
    await screenshot(page, section, "recovered", viewport.width);

    // The backend removes a workflow's rules on delete. Simulate a missing list
    // entry by omitting this workflow from the real, successful GET response instead.
    await page.unroute(workflowUrl);
    await page.route(workflowUrl, async (route) => {
      if (!workflowGet(route.request())) return route.continue();
      const response = await route.fetch();
      assert(response.ok(), "the workflow list should still load successfully");
      const rows = await response.json();
      assert(rows.some(({ id }) => id === workflow.id), "the real list should contain the fixture");
      await route.fulfill({ response, json: rows.filter(({ id }) => id !== workflow.id) });
    });
    await Promise.all([
      page.waitForResponse((response) => workflowGet(response.request()) && response.ok()),
      page.reload(),
    ]);
    await scope(workflow.id).waitFor();
    await scopedSwitch(workflow.id).waitFor();
    assert.equal(await error.count(), 0, "a missing workflow is not a failed lookup");
    console.log(`${viewport.width}px PASS — error after ${failures} HTTP 503s; UUID and error persisted during Retry; name restored in row and switch; missing entry uses UUID without error; global-only rules skip lookup`);
  } finally {
    try {
      const removals = await Promise.allSettled([globalRule, scopedRule].filter(Boolean).map(({ id }) =>
        request(`${alerts}/${id}`, "DELETE")));
      if (workflow) await request(`${workflows}/${workflow.id}`, "DELETE");
      const errors = removals.filter(({ status }) => status === "rejected").map(({ reason }) => reason);
      if (errors.length) throw new AggregateError(errors, "alert rule cleanup failed");
    } finally {
      await page.close();
    }
  }
}

assert.deepEqual(await request(alerts), [], "use a disposable API without existing alert rules");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
