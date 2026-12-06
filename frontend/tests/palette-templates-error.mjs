// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/palette-templates-error.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

const workflowsPath = "/api/workflows";
const templatesUrl = `${api}/api/templates`;
const graph = {
  nodes: [
    { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
    { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
};

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

if (evidence) await mkdir(evidence, { recursive: true });

const failures = [];
let workflowPath;
let browser;

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const workflow = await request(workflowsPath, "POST", {
    name: "Intake triage workflow",
    graph_json: graph,
  });
  workflowPath = `${workflowsPath}/${workflow.id}`;

  for (const viewport of viewports) {
    const page = await browser.newPage({
      viewport,
      hasTouch: viewport.width === 390,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(15_000);
    try {
      let releaseFirstAttempt;
      const firstAttemptGate = new Promise((resolve) => {
        releaseFirstAttempt = resolve;
      });
      let requestCount = 0;
      await page.route(templatesUrl, async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        if (++requestCount === 1) await firstAttemptGate;
        await route.fulfill({
          status: 503,
          headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
          json: { detail: "Templates temporarily unavailable" },
        });
      });

      await page.goto(frontend);
      await page.getByRole("link", { name: new RegExp(workflow.name) }).first().waitFor();
      await page.keyboard.press("Control+k");

      const palette = page.getByRole("dialog", { name: "Aegis command center" });
      const input = palette.getByPlaceholder("Search navigation, workflows, templates…");
      await input.waitFor();

      const errorText = palette.getByText("Templates could not be loaded.", { exact: true });
      const retry = palette.getByRole("button", { name: "Retry", exact: true });
      const emptyText = palette.getByText("No matches. Try a different search.", { exact: true });
      const templateOption = palette.getByRole("option", { name: /Use template: Research Agent/ });

      let failedAttempts = 0;
      const allFailed = page.waitForResponse(
        (response) =>
          response.url() === templatesUrl &&
          response.status() === 503 &&
          ++failedAttempts === 3,
      );

      let pendingNoMatches = false;
      try {
        await Promise.all([
          page.waitForRequest((req) => req.url() === templatesUrl && req.method() === "GET"),
          input.fill("Research Agent"),
        ]);
        await page.evaluate(() => new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ));
        pendingNoMatches = await emptyText.isVisible();
      } finally {
        releaseFirstAttempt();
      }

      await allFailed;

      let settledError = true;
      try {
        await Promise.all([
          errorText.waitFor({ state: "visible", timeout: 3_000 }),
          retry.waitFor({ state: "visible", timeout: 3_000 }),
        ]);
      } catch {
        settledError = false;
      }

      if (evidence) {
        await page.screenshot({
          path: join(evidence, `palette-templates-failure-${viewport.width}.png`),
          animations: "disabled",
        });
      }

      const hasError = await errorText.isVisible();
      const hasRetry = await retry.isVisible();
      const hasEmpty = await emptyText.isVisible();
      if (!settledError || !hasError || !hasRetry || hasEmpty || pendingNoMatches) {
        const result = `${viewport.width}px FAIL — after ${failedAttempts} HTTP 503s: pendingNoMatches=${pendingNoMatches}, error=${hasError}, retry=${hasRetry}, noMatches=${hasEmpty}`;
        console.log(result);
        failures.push(result);
        continue;
      }

      // Commands and workflow results remain usable while templates are unavailable.
      await input.fill(workflow.name);
      await palette.getByRole("option", { name: new RegExp(workflow.name) }).waitFor();
      assert(await errorText.isVisible(), "Template error should stay visible alongside workflow results");

      await input.fill("Settings");
      await palette.getByRole("option", { name: /^Settings/ }).waitFor();
      assert(await errorText.isVisible(), "Template error should stay visible alongside command results");

      await input.fill("Research Agent");
      assert.equal(await emptyText.count(), 0, "No matches must not render while templates failed");

      // Hold the Retry response to verify the error + Retry stay visible while refetching.
      await page.unroute(templatesUrl);
      let releaseRetry;
      const retryGate = new Promise((resolve) => {
        releaseRetry = resolve;
      });
      await page.route(templatesUrl, async (route) => {
        if (route.request().method() === "GET") await retryGate;
        await route.continue();
      });

      let recovered;
      try {
        await Promise.all([
          page.waitForRequest(
            (req) => req.url() === templatesUrl && req.method() === "GET",
          ),
          retry.click(),
        ]);
        await page.evaluate(() => new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ));
        assert(await errorText.isVisible(), "Template error should remain visible during Retry");
        assert(await retry.isVisible(), "Retry button should remain visible during Retry");
        assert.equal(await emptyText.count(), 0, "No matches must not flash during Retry");
        recovered = page.waitForResponse(
          (response) => response.url() === templatesUrl && response.ok(),
        );
      } finally {
        releaseRetry();
      }

      await recovered;
      await templateOption.waitFor();
      assert.equal(await errorText.count(), 0);
      assert.equal(await retry.count(), 0);

      if (evidence) {
        await page.screenshot({
          path: join(evidence, `palette-templates-healthy-${viewport.width}.png`),
          animations: "disabled",
        });
      }

      // Healthy empty state still appears for genuine zero-match queries.
      await input.fill("zzzz-no-such-match");
      await emptyText.waitFor();

      console.log(
        `${viewport.width}px PASS — after ${failedAttempts} HTTP 503s, scoped template error + Retry rendered without "No matches", commands/workflows stayed usable, and Retry loaded "Use template: Research Agent"`,
      );
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflowPath) await request(workflowPath, "DELETE");
  }
}

assert.equal(failures.length, 0, failures.join("\n"));
