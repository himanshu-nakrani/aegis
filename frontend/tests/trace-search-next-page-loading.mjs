// Run against the production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/trace-search-next-page-loading.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR, BASELINE_ORIGIN (for side-by-side evidence).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const baseline = process.env.BASELINE_ORIGIN;
const model = `paging-${randomBytes(4).toString("hex")}`;
const now = Date.now();
const pageOneRange = "1–50 of 51";
const pageTwoRange = "51–51 of 51";
const loadingLabel = "Loading page…";
let workflowId;

async function ingestFixtures() {
  const response = await fetch(`${api}/v1/ingest/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workflow_name: model,
      resourceSpans: [{
        scopeSpans: [{
          spans: Array.from({ length: 51 }, (_, index) => {
            const start = BigInt(now - (51 - index) * 1000) * 1_000_000n;
            return {
              traceId: randomBytes(16).toString("hex"),
              spanId: randomBytes(8).toString("hex"),
              name: `chat-${index + 1}`,
              startTimeUnixNano: String(start),
              endTimeUnixNano: String(start + 120_000_000n),
              attributes: [
                { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                { key: "gen_ai.request.model", value: { stringValue: model } },
              ],
            };
          }),
        }],
      }],
    }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const fixture = await response.json();
  workflowId = fixture.workflow_id;
  assert.equal(fixture.llm_calls, 51);
  assert.equal(fixture.run_ids.length, 51);
  return fixture.run_ids.map((id) => `/runs/${id}`);
}

async function checkViewport(browser, origin, prefix, viewport, runs) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10000);
  let releasePageTwo;
  const pageTwoGate = new Promise((resolve) => { releasePageTwo = resolve; });
  try {
    const isPageTwo = (url) => url.origin === new URL(api).origin &&
      url.pathname === "/api/observability/spans" &&
      url.searchParams.get("model") === model && url.searchParams.get("offset") === "50";
    await page.route(isPageTwo, async (route) => {
      const response = await route.fetch();
      await pageTwoGate;
      await route.fulfill({ response });
    });
    await page.clock.setFixedTime(now);
    const panel = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Trace search", exact: true }),
    });
    const next = panel.getByRole("button", { name: "Next page" });
    const prev = panel.getByRole("button", { name: "Previous page" });
    const footer = next.locator("xpath=../..");
    const label = footer.locator(":scope > span");
    const traceLinks = panel.getByRole("link", { name: "Open trace", exact: true });
    const visibleRuns = () => traceLinks.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const shot = async (state) => {
      if (!screenshots) return;
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(screenshots, `${prefix}-${state}-${viewport.width}.png`), animations: "disabled" });
    };

    await page.goto(`${origin}/observability?view=traces`, { waitUntil: "load" });
    await page.getByText("Live updates", { exact: true }).waitFor();
    await panel.getByLabel("Model", { exact: true }).fill(model);
    await panel.getByRole("button", { name: "Search", exact: true }).click();
    await footer.getByText(pageOneRange, { exact: true }).waitFor();
    const firstPage = await visibleRuns();
    assert.equal(firstPage.length, 50);
    assert.deepEqual(new Set(firstPage), new Set(runs.slice(1)));
    await footer.scrollIntoViewIfNeeded();
    await shot("page-one");

    await Promise.all([
      page.waitForRequest((request) => isPageTwo(new URL(request.url()))),
      next.click(),
    ]);
    await footer.locator('button[aria-label="Previous page"]:is(:disabled, [aria-disabled="true"])').waitFor();
    assert(await next.isDisabled());
    assert.deepEqual(await visibleRuns(), firstPage);
    const pending = await label.textContent();
    const ariaLive = await label.getAttribute("aria-live");
    await shot("loading");

    releasePageTwo();
    await footer.getByText(pageTwoRange, { exact: true }).waitFor();
    await panel.locator(`a[href="${runs[0]}"]`).waitFor();
    assert.deepEqual(await visibleRuns(), [runs[0]]);
    assert(await prev.isEnabled());
    assert(await next.isDisabled());
    await shot("page-two");

    console.log(`${prefix} ${viewport.width}px: pending ${JSON.stringify(pending)} (aria-live=${JSON.stringify(ariaLive)}) over 50 page-one rows; settled ${pageTwoRange} over the page-two row`);
    return { pending, ariaLive };
  } finally {
    releasePageTwo();
    await page.close();
  }
}

if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const results = [];
try {
  const runs = await ingestFixtures();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    if (baseline) await checkViewport(browser, baseline, "main", viewport, runs);
    results.push(await checkViewport(browser, frontend, "target", viewport, runs));
  }
} finally {
  try {
    if (workflowId) {
      const response = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
      assert.equal(response.status, 204, await response.text());
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(results.map(({ pending }) => pending), [loadingLabel, loadingLabel], "The footer must show loading while page-one rows are retained");
assert.deepEqual(results.map(({ ariaLive }) => ariaLive), ["polite", "polite"], "The footer must announce the loading state politely");
