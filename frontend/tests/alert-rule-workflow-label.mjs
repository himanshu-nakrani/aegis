// Run against a production frontend and disposable local API with no alert rules:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-rule-workflow-label.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alertsUrl = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000");
const workflowsUrl = new URL("/api/workflows", alertsUrl);
const screenshotDir = process.env.SCREENSHOT_DIR;
const condition = "failure_rate > 0.5 · 60m";
const viewports = [[1440, 900], [390, 844]];

const initialRules = await fetch(alertsUrl);
assert.equal(initialRules.status, 200, "list alert rules");
assert.deepEqual(await initialRules.json(), [], "use a disposable API with no existing alert rules");

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const ruleIds = [];
const workflowIds = [];

async function createRule(workflowId, enabled = true) {
  const response = await fetch(alertsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      metric: "failure_rate",
      operator: "gt",
      threshold: 0.5,
      window_minutes: 60,
      workflow_id: workflowId,
      enabled,
    }),
  });
  assert.equal(response.status, 201, "create alert rule");
  ruleIds.push((await response.json()).id);
}

async function createWorkflow(name) {
  const response = await fetch(workflowsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    }),
  });
  assert.equal(response.status, 200, "create fixture workflow");
  const { id } = await response.json();
  workflowIds.push(id);
  return id;
}

async function removeFixture(url, id) {
  const response = await fetch(`${url.href}/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204, `delete fixture ${id}`);
}

// Each expected row: the scope label it must show and whether the rule is disabled.
async function checkRows(phase, expected, screenshotName) {
  for (const [width, height] of viewports) {
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 2,
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    try {
      await page.goto(`${frontend}/settings`);
      const section = page.locator("#settings-alerts");
      const rows = section.locator("div.group", { hasText: condition });
      await rows.nth(expected.length - 1).waitFor();
      try {
        await section.getByText(expected.at(-1).scope, { exact: true }).waitFor({ timeout: 5000 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
      }
      if (screenshotDir && screenshotName) {
        await section.screenshot({ path: join(screenshotDir, `${screenshotName}-${width}.png`), animations: "disabled" });
      }

      let pass = (await rows.count()) === expected.length;
      for (const { scope, disabled } of expected) {
        const row = rows.filter({ has: page.getByText(scope, { exact: true }) });
        const label = row.getByText(scope, { exact: true });
        const labels = await section.getByText(scope, { exact: true }).count();
        const matchingRows = await row.count();
        let detail = `${labels} label, in ${matchingRows} rule row (expected 1 each)`;
        let ok = labels === 1 && matchingRows === 1;
        if (ok) {
          const checked = await row.getByRole("switch").getAttribute("aria-checked");
          detail += `, switch ${checked === "true" ? "on" : "off"} (expected ${disabled ? "off" : "on"})`;
          ok = checked === String(!disabled);
        }
        if (ok && disabled) {
          const decoration = await label.evaluate((node) => getComputedStyle(node).textDecorationLine);
          detail += `, label text-decoration ${decoration} (expected none)`;
          ok = decoration === "none";
        }
        console.log(`${width}px ${phase} "${scope}": ${detail}`);
        pass &&= ok;
      }
      console.log(`${width}px ${phase}: ${pass ? "PASS" : "FAIL"}`);
      if (!pass) process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
}

let testError;
try {
  await createRule(null);
  const expected = [{ scope: "All workflows" }];
  for (const name of ["Support triage", "Billing digest"]) {
    await createRule(await createWorkflow(name));
    expected.push({ scope: name });
  }
  await checkRows("distinct names", expected, "alert-rule-workflow-label");

  // A second "Billing digest" makes both labels fall back to `name (id)`;
  // its rule is disabled, which strikes through the condition but not the label.
  const twinId = await createWorkflow("Billing digest");
  await createRule(twinId, false);
  const [firstBillingId] = workflowIds.slice(-2);
  await checkRows("shared name + disabled", [
    { scope: "All workflows" },
    { scope: "Support triage" },
    { scope: `Billing digest (${firstBillingId})` },
    { scope: `Billing digest (${twinId})`, disabled: true },
  ]);
} catch (error) {
  testError = error;
  throw error;
} finally {
  try {
    const results = [
      ...await Promise.allSettled(ruleIds.map((id) => removeFixture(alertsUrl, id))),
      ...await Promise.allSettled(workflowIds.map((id) => removeFixture(workflowsUrl, id))),
    ];
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
      const cleanupError = new AggregateError(failures.map((failure) => failure.reason), "fixture cleanup failed");
      if (testError) console.error(cleanupError);
      else throw cleanupError;
    }
  } finally {
    await browser.close();
  }
}
