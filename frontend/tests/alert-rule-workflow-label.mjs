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

const initialRules = await fetch(alertsUrl);
assert.equal(initialRules.status, 200, "list alert rules");
assert.deepEqual(await initialRules.json(), [], "use a disposable API with no existing alert rules");

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const ruleIds = [];
const workflowIds = [];

async function createRule(workflowId) {
  const response = await fetch(alertsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      metric: "failure_rate",
      operator: "gt",
      threshold: 0.5,
      window_minutes: 60,
      workflow_id: workflowId,
      enabled: true,
    }),
  });
  assert.equal(response.status, 201, "create alert rule");
  ruleIds.push((await response.json()).id);
}

async function removeFixture(url, id) {
  const response = await fetch(`${url.href}/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204, `delete fixture ${id}`);
}

try {
  await createRule(null);
  const expected = ["All workflows"];
  for (const name of ["Support triage", "Billing digest"]) {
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
    await createRule(id);
    expected.push(name);
  }

  for (const [width, height] of [[1440, 900], [390, 844]]) {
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
      await rows.nth(2).waitFor();
      try {
        await section.getByText(expected[1], { exact: true }).waitFor({ timeout: 5000 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
      }
      if (screenshotDir) {
        await section.screenshot({ path: join(screenshotDir, `alert-rule-workflow-label-${width}.png`), animations: "disabled" });
      }
      const texts = await rows.evaluateAll((nodes) => nodes.map((node) => node.innerText.replace(/\s+/g, " ").trim()));
      let pass = texts.length === expected.length;
      for (const scope of expected) {
        const matches = texts.filter((text) => text.includes(scope)).length;
        console.log(`${width}px row labelled "${scope}": ${matches} (expected 1)`);
        pass &&= matches === 1;
      }
      pass &&= new Set(texts).size === texts.length;
      console.log(`${width}px distinct row texts: ${new Set(texts).size}/${texts.length}`);
      console.log(`${width}px: ${pass ? "PASS" : "FAIL"}`);
      if (!pass) process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    const results = [
      ...await Promise.allSettled(ruleIds.map((id) => removeFixture(alertsUrl, id))),
      ...await Promise.allSettled(workflowIds.map((id) => removeFixture(workflowsUrl, id))),
    ];
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), "fixture cleanup failed");
  } finally {
    await browser.close();
  }
}
