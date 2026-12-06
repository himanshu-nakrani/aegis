// Run against a production frontend and disposable local API with no alert rules:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-rule-names.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alertsUrl = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000");
const workflowsUrl = new URL("/api/workflows", alertsUrl);
const screenshotDir = process.env.SCREENSHOT_DIR;
const thresholds = [0.2, 0.5];
const conditions = thresholds.map((threshold) => `failure_rate > ${threshold} · 60m`);

async function logAccessibilityTree(page, width) {
  const session = await page.context().newCDPSession(page);
  const { root } = await session.send("DOM.getDocument");
  const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#settings-alerts" });
  const { nodes } = await session.send("Accessibility.queryAXTree", { nodeId });
  console.log(`${width}px Chromium accessibility tree excerpt:`);
  for (const { role, name, properties } of nodes) {
    if (role?.value !== "switch" && !(role?.value === "button" && name?.value.startsWith("Delete rule "))) continue;
    const checked = properties?.find((property) => property.name === "checked")?.value.value;
    console.log(`  ${role.value} ${JSON.stringify(name?.value)}${checked === "true" ? " [checked]" : ""}`);
  }
  await session.detach();
}

const initialRules = await fetch(alertsUrl);
assert.equal(initialRules.status, 200, "list alert rules");
assert.deepEqual(await initialRules.json(), [], "use a disposable API with no existing alert rules");

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const ruleIds = [];
const workflowIds = [];
const scopedNames = [];

async function createRule(threshold, workflowId = null) {
  const response = await fetch(alertsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      metric: "failure_rate",
      operator: "gt",
      threshold,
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
  for (const threshold of thresholds) await createRule(threshold);
  const runId = randomUUID().slice(0, 8);
  for (const label of ["Alpha", "Beta"]) {
    const name = `Alert fixture ${label} ${runId}`;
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
    await createRule(thresholds[1], id);
    scopedNames.push(`${conditions[1]} · workflow ${name}`);
  }

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    try {
      await page.goto(`${frontend}/settings`);
      const section = page.locator("#settings-alerts");
      for (const condition of conditions) {
        await section.getByText(condition, { exact: true }).first().waitFor();
      }
      try {
        await section.getByRole("switch", { name: scopedNames[0], exact: true }).waitFor({ timeout: 5000 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
      }
      if (screenshotDir) {
        await section.screenshot({ path: join(screenshotDir, `alert-rule-names-${width}.png`), animations: "disabled" });
      }
      await logAccessibilityTree(page, width);

      let namesMatch = true;
      for (const name of [...conditions, ...scopedNames]) {
        const switches = await section.getByRole("switch", { name, exact: true, checked: true }).count();
        const deletes = await section.getByRole("button", { name: `Delete rule ${name}`, exact: true }).count();
        console.log(`${width}px ${name}: ${switches} checked switch, ${deletes} delete button (expected 1 each)`);
        namesMatch &&= switches === 1 && deletes === 1;
      }
      if (!namesMatch) {
        console.error(`${width}px: FAIL (missing or ambiguous control names)`);
        process.exitCode = 1;
        continue;
      }

      const [first, second] = conditions;
      const ruleUrl = `${alertsUrl.href}/${ruleIds[0]}`;
      const toggle = async (checked) => {
        const [response] = await Promise.all([
          page.waitForResponse((candidate) =>
            candidate.url() === ruleUrl && candidate.request().method() === "PATCH"),
          section.getByRole("switch", { name: first, exact: true, checked: !checked }).click(),
        ]);
        assert.equal(response.status(), 200, "update the named alert rule");
        assert.equal((await response.json()).enabled, checked);
        await section.getByRole("switch", { name: first, exact: true, checked }).waitFor();
        assert.equal(await section.getByRole("switch", { name: second, exact: true, checked: true }).count(), 1);
      };
      await toggle(false);
      await toggle(true);
      console.log(`${width}px: PASS (distinct names; switch name stable when turned off and back on)`);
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
