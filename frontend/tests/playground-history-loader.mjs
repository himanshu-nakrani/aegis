// Run against a production frontend and a fresh, disposable, unauthenticated local API without model credentials.
// The test creates one saved run with no model call; there is no run DELETE endpoint.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/playground-history-loader.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_PREFIX (e.g. /tmp/playground-history-after).
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const historyUrl = `${api}/api/playground/runs?limit=20`;
const template = "Summarize the December invoice exception for operations.";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const failures = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });

const isHistory = (request) => request.url() === historyUrl && request.method() === "GET";

function check(condition, label, message) {
  if (!condition) failures.push(`${label}: ${message}`);
}

async function openHistory(viewport, callback, { failFirst = false, saved } = {}) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  let attempts = 0;
  let release;
  let held;
  function holdHistory() {
    held = new Promise((resolve) => { release = resolve; });
  }
  holdHistory();
  try {
    if (saved) await page.clock.setFixedTime(new Date(Date.parse(saved.created_at) + 60_000));
    await page.route(historyUrl, async (route) => {
      if (!isHistory(route.request())) return route.continue();
      attempts++;
      if (failFirst && attempts === 1) {
        return route.fulfill({
          status: 403,
          headers: { "access-control-allow-origin": frontend },
          json: { detail: "History unavailable" },
        });
      }
      await held;
      return route.continue();
    });
    const requested = page.waitForRequest(isHistory);
    await page.goto(`${frontend}/playground`);
    await requested;
    const recent = page.getByRole("region", { name: "Recent runs" });
    await recent.getByRole("heading", { name: "Recent runs" }).waitFor();
    await callback({
      page,
      recent,
      loader: recent.getByText("Loading recent runs…", { exact: true }),
      empty: recent.getByText("No runs yet.", { exact: true }),
      attempts: () => attempts,
      holdHistory,
      async getHistory() {
        const response = page.waitForResponse((response) => isHistory(response.request()));
        release();
        const result = await response;
        assert.equal(result.status(), 200, "GET history reaches the real API");
        return result.json();
      },
    });
  } finally {
    release();
    await page.close();
  }
}

async function screenshot(page, recent, viewport, suffix = "") {
  if (!screenshotPrefix) return;
  await page.evaluate(() => document.fonts.ready);
  await recent.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${screenshotPrefix}${suffix}-${viewport.width}.png`, animations: "disabled" });
}

async function checkHistory(viewport, saved) {
  await openHistory(viewport, async ({ page, recent, loader, empty, getHistory }) => {
    const label = `${viewport.width}px ${saved ? "saved" : "empty"} history`;
    const row = recent.getByRole("button").filter({ hasText: template });
    await loader.or(empty).waitFor();
    const loading = await loader.isVisible();
    const prematureEmpty = await empty.isVisible();
    assert.equal(await row.isVisible(), false);
    if (saved) await screenshot(page, recent, viewport);
    const runs = await getHistory();
    if (saved) {
      assert(runs.some(({ id }) => id === saved.id), "Fixture returned by the real API");
      await row.waitFor();
      assert.equal(await empty.isVisible(), false);
      assert.equal(await row.getAttribute("aria-pressed"), "false");
      await screenshot(page, recent, viewport, "-loaded");
      await row.click();
      await page.getByRole("region", { name: "Outputs" })
        .getByText(template, { exact: true }).waitFor({ state: "attached" });
      assert.equal(await row.getAttribute("aria-pressed"), "true");
    } else {
      assert.deepEqual(runs, [], "Real API returned empty history");
      await empty.waitFor();
    }
    assert.equal(await loader.isVisible(), false);
    console.log(`${label}: pending loader=${loading}, premature empty=${prematureEmpty}; HTTP 200 → ${saved ? "selected saved row" : "empty message"}`);
    check(loading && !prematureEmpty, label, "expected only the loader while history was pending");
  }, { saved });
}

async function checkRetry(viewport, saved) {
  await openHistory(viewport, async ({ page, recent, loader, empty, attempts, getHistory }) => {
    const label = `${viewport.width}px history Retry`;
    const error = recent.getByText("Couldn't load recent runs", { exact: true });
    const retry = recent.getByRole("button", { name: "Retry", exact: true });
    await error.waitFor();
    assert.equal(await loader.isVisible(), false);
    assert.equal(await empty.isVisible(), false);
    const button = await retry.elementHandle();
    const retrying = recent.getByRole("button", { name: "Retrying…", exact: true });
    const requested = page.waitForRequest(isHistory);
    await retry.press("Enter");
    await requested;
    await retrying.or(empty).or(loader).waitFor();
    const errorVisible = await error.isVisible();
    const focused = await button.evaluate((element) => document.activeElement === element);
    const emptyVisible = await empty.isVisible();
    const loading = await loader.isVisible();
    const runs = await getHistory();
    assert(runs.some(({ id }) => id === saved.id));
    await recent.getByRole("button").filter({ hasText: template }).waitFor();
    assert.equal(await error.isVisible(), false);
    assert.equal(attempts(), 2);
    console.log(`${label}: pending error=${errorVisible}, focused Retry=${focused}, empty=${emptyVisible}, loader=${loading}; HTTP 200 → saved row`);
    check(errorVisible && focused && !emptyVisible && !loading, label, "expected the error and focused Retry to remain while retrying");
  }, { failFirst: true });
}

async function checkEmptyRefresh() {
  let saved;
  await openHistory(viewports[0], async ({ page, recent, loader, empty, holdHistory, getHistory }) => {
    assert.deepEqual(await getHistory(), [], "Start the refresh scenario with real empty history");
    await empty.waitFor();
    holdHistory();
    const refreshed = page.waitForRequest(isHistory);
    const created = page.waitForResponse((response) =>
      response.url() === `${api}/api/playground/run` && response.request().method() === "POST");
    await page.getByLabel("Template", { exact: true }).fill(template);
    await page.getByRole("button", { name: "Run", exact: true }).click();
    const result = await created;
    assert.equal(result.status(), 200, "Save comparison through the real API");
    saved = await result.json();
    assert(saved.id, "The API persisted the comparison despite the per-model error");
    await refreshed;

    const row = recent.getByRole("button").filter({ hasText: template });
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const emptyVisible = await empty.isVisible();
      const loading = await loader.isVisible();
      assert.equal(await row.isVisible(), false);
      console.log(`${viewport.width}px history refresh: pending cached empty=${emptyVisible}, loader=${loading}`);
      check(emptyVisible && !loading, `${viewport.width}px history refresh`, "expected the cached empty state to stay visible");
    }

    const runs = await getHistory();
    assert(runs.some(({ id }) => id === saved.id), "Refresh returned the newly saved comparison");
    await row.waitFor();
    assert.equal(await empty.isVisible(), false);
    console.log("History refresh: HTTP 200 → saved row");
  });
  return saved;
}

try {
  const initial = await fetch(historyUrl);
  assert(initial.ok, `Initial history: HTTP ${initial.status}`);
  assert.deepEqual(await initial.json(), [], "Start with a fresh disposable API database");
  for (const viewport of viewports) await checkHistory(viewport);

  const saved = await checkEmptyRefresh();
  for (const viewport of viewports) {
    await checkHistory(viewport, saved);
    await checkRetry(viewport, saved);
  }
} finally {
  await browser.close();
}

assert.deepEqual(failures, []);
console.log("PASS: Playground history loading, empty state, background refresh, and Retry at 1440px and 390px");
