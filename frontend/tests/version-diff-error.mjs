// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// npx playwright-core install chromium
// node tests/version-diff-error.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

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

function graph(label) {
  return {
    nodes: [
      { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label } },
      { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
    ],
    edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
  };
}

const workflows = "/api/workflows";
const failures = [];
let path;
let browser;

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const workflow = await request(workflows, "POST", {
    name: "Intake review",
    graph_json: graph("Intake start"),
  });
  path = `${workflows}/${workflow.id}`;
  const current = await request(`${path}/versions`, "POST", { graph_json: graph("Review start") });
  assert.equal(current.version_number, 2);
  const versions = await request(`${path}/versions`, "GET");
  const v1 = versions.find((version) => version.version_number === 1);
  assert(v1, "Expected the initial snapshot");
  const selectedUrl = `${api}${path}/versions/${v1.id}`;
  const currentUrl = `${api}${path}/versions/${current.id}`;

  for (const viewport of viewports) {
    const page = await browser.newPage({
      viewport,
      hasTouch: viewport.width === 390,
      reducedMotion: "reduce",
    });
    try {
      await page.route(selectedUrl, (route) =>
        route.request().method() === "GET"
          ? route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
              json: { detail: "Snapshot temporarily unavailable" },
            })
          : route.continue(),
      );
      await page.goto(`${frontend}/workflows/${workflow.id}`);
      const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
      const hide = page.getByRole("button", { name: "Hide workflow tools", exact: true });
      await show.or(hide).waitFor();
      if (await show.isVisible()) await show.click();
      await page.getByRole("tab", { name: "Versions", exact: true }).click();

      let failedAttempts = 0;
      await Promise.all([
        page.waitForResponse((response) => response.url() === currentUrl && response.ok()),
        page.waitForResponse((response) =>
          response.url() === selectedUrl && response.status() === 503 && ++failedAttempts === 3,
        ),
        page.getByTitle("Compare with current version", { exact: true }).click(),
      ]);
      const heading = page.getByText("Version diff", { exact: true });
      await heading.scrollIntoViewIfNeeded();
      const diff = heading.locator("../..");
      await diff.getByText("Loading…", { exact: true }).waitFor({ state: "hidden" });
      const error = diff.getByText("Couldn't load version diff", { exact: true });
      const retry = diff.getByRole("button", { name: "Retry", exact: true });
      const changed = diff.getByText("trigger → config changed", { exact: true });
      if (evidence) {
        await page.screenshot({ path: `${evidence}/version-diff-failure-${viewport.width}.png`, animations: "disabled" });
      }

      if (!(await error.isVisible()) || !(await retry.isVisible())) {
        const result = `${viewport.width}px FAIL — after ${failedAttempts} HTTP 503s: "${(await diff.innerText()).trim()}", no error with Retry`;
        console.log(result);
        failures.push(result);
        continue;
      }
      assert.equal(await changed.count(), 0, "Don't render a healthy diff for the failed pair");

      await page.unroute(selectedUrl);
      let releaseRetry;
      const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
      await page.route(selectedUrl, async (route) => {
        if (route.request().method() === "GET") await retryGate;
        await route.continue();
      });
      let recovered;
      try {
        await Promise.all([
          page.waitForRequest((request) => request.url() === selectedUrl && request.method() === "GET"),
          retry.click(),
        ]);
        // Let React render the pending query while the selected snapshot request is held.
        await page.evaluate(() => new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ));
        assert(await error.isVisible(), "The comparison error should remain visible during Retry");
        assert(await retry.isVisible(), "The Retry button should remain visible during Retry");
        recovered = page.waitForResponse((response) => response.url() === selectedUrl && response.ok());
      } finally {
        releaseRetry();
      }
      await recovered;
      await changed.waitFor();
      assert.equal(await error.count(), 0);
      assert.equal(await retry.count(), 0);
      console.log(`${viewport.width}px PASS — after ${failedAttempts} HTTP 503s, error and Retry stayed visible during retry; Retry rendered "${await changed.innerText()}"`);
      if (evidence) {
        await page.screenshot({ path: `${evidence}/version-diff-healthy-${viewport.width}.png`, animations: "disabled" });
      }
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (path) await request(path, "DELETE");
  }
}

assert.equal(failures.length, 0, failures.join("\n"));
