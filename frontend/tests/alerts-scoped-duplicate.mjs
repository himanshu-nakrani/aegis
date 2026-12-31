// Run against a production frontend and disposable local API with no alert rules:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alerts-scoped-duplicate.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alertsUrl = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000");
const workflowsUrl = new URL("/api/workflows", alertsUrl);
const screenshotDir = process.env.SCREENSHOT_DIR;
const condition = { metric: "failure_rate", operator: "gt", threshold: 0.5, window_minutes: 60 };
const conditionLabel = "failure_rate > 0.5 · 60m";
const duplicateTitle = "An identical rule already exists in the list below";
const isCreate = (request) => request.url() === alertsUrl.href && request.method() === "POST";

async function createFixture(url, body, status) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status, `create fixture at ${url.pathname}`);
  return response.json();
}

async function removeFixture(url, id) {
  const response = await fetch(`${url.href}/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204, `delete fixture ${id}`);
}

const initialRules = await fetch(alertsUrl);
assert.equal(initialRules.status, 200, "list alert rules");
assert.deepEqual(await initialRules.json(), [], "use a disposable API with no existing alert rules");
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflow;
let scopedRule;
try {
  workflow = await createFixture(workflowsUrl, {
    name: `Scoped alert fixture ${randomUUID()}`,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  }, 200);
  scopedRule = await createFixture(alertsUrl, { ...condition, workflow_id: workflow.id }, 201);
  assert.equal(scopedRule.workflow_id, workflow.id, "the existing rule is workflow-scoped");

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    const posts = [];
    page.on("request", (request) => {
      if (isCreate(request)) posts.push(request);
    });

    try {
      await page.goto(`${frontend}/settings`);
      const section = page.locator("#settings-alerts");
      const form = section.locator("form");
      const add = form.getByRole("button", { name: "Add rule", exact: true });
      const rows = section.getByText(conditionLabel, { exact: true });
      const scopedSwitch = section.getByRole("switch", {
        name: `${conditionLabel} · workflow ${workflow.name}`,
        exact: true,
      });
      await scopedSwitch.waitFor();
      assert.equal(await rows.count(), 1, "only the scoped rule should be listed");
      await section.getByText("Create alert rule", { exact: true }).click();

      if (screenshotDir) {
        await section.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshotDir, `scoped-only-${width}.png`), animations: "disabled" });
      }
      const enabled = await add.isEnabled();
      const title = await add.getAttribute("title");
      assert(enabled && title === null,
        `scoped-only: Add rule ${enabled ? "enabled" : "disabled"}; title: ${title ?? "(none)"}`);

      const [response] = await Promise.all([
        page.waitForResponse((candidate) => isCreate(candidate.request())),
        add.click(),
      ]);
      assert.equal(response.request().postDataJSON().workflow_id, null, "submit a global rule");
      assert.equal(response.status(), 201, "create the global rule via the API");
      assert.equal((await response.json()).workflow_id, null, "the backend returned a global rule");
      await scopedSwitch.waitFor();
      await section.getByRole("switch", { name: conditionLabel, exact: true }).waitFor();
      assert.equal(await rows.count(), 2, "both the scoped and global rules should be listed");
      console.log(`PASS ${width}px scoped-only: Add rule enabled, no duplicate notice; POST /api/alerts HTTP 201 (workflow_id: null); both rules listed`);

      assert.equal(await add.getAttribute("title"), duplicateTitle, "actual global duplicate title");
      assert(await add.isDisabled(), "actual global duplicate disables Add rule");
      if (screenshotDir) {
        await section.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshotDir, `global-duplicate-${width}.png`), animations: "disabled" });
      }
      const unexpectedPost = page.waitForRequest(isCreate, { timeout: 500 }).catch((error) => {
        if (error.name !== "TimeoutError") throw error;
        return null;
      });
      await form.getByLabel("Threshold", { exact: true }).press("Enter");
      await form.dispatchEvent("submit");
      assert.equal(await unexpectedPost, null, "no POST when submitting an actual global duplicate");
      assert.equal(posts.length, 1, "only the original global creation should POST");
      console.log(`PASS ${width}px global duplicate: Add rule disabled, duplicate notice present; Enter and forced submit sent no POST`);
    } catch (error) {
      console.error(`FAIL ${width}px ${error.message}`);
      process.exitCode = 1;
    } finally {
      try {
        const results = await Promise.allSettled(posts.map(async (request) => {
          const response = await request.response();
          if (response?.status() === 201) {
            const { id } = await response.json();
            await removeFixture(alertsUrl, id);
          }
        }));
        const failures = results.filter((result) => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), "alert cleanup failed");
      } finally {
        await page.close();
      }
    }
  }
} finally {
  try {
    if (scopedRule) await removeFixture(alertsUrl, scopedRule.id);
  } finally {
    try {
      if (workflow) await removeFixture(workflowsUrl, workflow.id);
    } finally {
      await browser.close();
    }
  }
}
