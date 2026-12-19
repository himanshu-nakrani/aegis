// Run against the production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/trace-search-next-page-focus.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR, BASELINE_ORIGIN.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const baseline = process.env.BASELINE_ORIGIN;
const model = `pager-focus-${randomUUID()}`;
const now = Date.now();
const total = 110;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function checkViewport(browser, origin, prefix, viewport) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10000);
  let releasePageTwo;
  const pageTwoGate = new Promise((resolve) => { releasePageTwo = resolve; });
  try {
    const offsets = [];
    const searchOffset = (request) => {
      const url = new URL(request.url());
      if (request.method() === "GET" && url.pathname === "/api/observability/spans" &&
          url.searchParams.get("model") === model) return Number(url.searchParams.get("offset") ?? 0);
    };
    page.on("request", (request) => {
      const offset = searchOffset(request);
      if (offset !== undefined) offsets.push(offset);
    });
    await page.route("**/api/observability/spans?*", async (route) => {
      if (searchOffset(route.request()) !== 50) return route.continue();
      const response = await route.fetch();
      await pageTwoGate;
      await route.fulfill({ response });
    });
    const shot = async (state) => {
      if (!screenshots) return;
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(screenshots, `${prefix}-${state}-${viewport.width}.png`), animations: "disabled" });
    };

    await page.clock.setFixedTime(now);
    await page.goto(`${origin}/observability?view=traces`, { waitUntil: "load" });
    await page.getByText("Live updates", { exact: true }).waitFor();
    const panel = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Trace search", exact: true }),
    });
    const next = panel.getByRole("button", { name: "Next page" });
    const previous = panel.getByRole("button", { name: "Previous page" });
    const range = (text) => panel.getByText(text, { exact: true });
    const hasFocus = (locator) => locator.evaluate((button) => button === document.activeElement);

    await panel.getByLabel("Model", { exact: true }).fill(model);
    await panel.getByRole("button", { name: "Search", exact: true }).click();
    await range("1–50 of 110").waitFor();
    assert(await previous.isDisabled());
    await next.scrollIntoViewIfNeeded();
    await shot("page-one");
    await next.focus();
    assert(await hasFocus(next), "Next page must start focused");
    await page.keyboard.press("Enter");

    await range("Loading page…").waitFor();
    assert(await next.isDisabled());
    assert(await previous.isDisabled());
    const pendingFocus = await hasFocus(next);
    await page.keyboard.press("Enter");
    await range("Loading page…").waitFor();

    const realResponse = page.waitForResponse((response) => searchOffset(response.request()) === 50);
    releasePageTwo();
    assert.equal((await realResponse).status(), 200);
    await range("51–100 of 110").waitFor();
    assert(await next.isEnabled());
    const settledFocus = await hasFocus(next);
    await shot("page-two");

    await page.keyboard.press("Enter");
    const expectedOffsets = prefix === "baseline" ? [0, 50] : [0, 50, 100];
    if (settledFocus) {
      await range("101–110 of 110").waitFor();
      assert(await next.isDisabled());
      assert(await hasFocus(next), "Next page must retain focus when it reaches the last page");
      await page.keyboard.press("Enter");
      assert(await range("101–110 of 110").isVisible());
    } else {
      assert(await range("51–100 of 110").isVisible());
    }
    const forwardOffsets = [...offsets];
    if (settledFocus) {
      await page.keyboard.press("Shift+Tab");
      assert(await hasFocus(previous), "Shift+Tab must move to Previous at the last page");
      await page.keyboard.press("Enter");
      await range("51–100 of 110").waitFor();
      await previous.and(page.locator(':not([aria-disabled="true"])')).waitFor();
      await page.keyboard.press("Enter");
      await range("1–50 of 110").waitFor();
      assert(await previous.isDisabled());
      assert(await hasFocus(previous), "Previous page must retain focus when it reaches the first page");
      await page.keyboard.press("Enter");
      assert(await range("1–50 of 110").isVisible());
    }
    console.log(`${prefix} ${viewport.width}x${viewport.height}: Next focused pending=${pendingFocus}, settled=${settledFocus}; Enter requested offsets [${forwardOffsets.join(", ")}]${settledFocus ? "; both page bounds retained focus" : ""}`);
    return { pendingFocus, settledFocus, offsets: forwardOffsets, expectedOffsets };
  } finally {
    releasePageTwo();
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowId;
const results = [];
try {
  const response = await fetch(`${api}/v1/ingest/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workflow_name: model,
      resourceSpans: [{
        scopeSpans: [{
          spans: Array.from({ length: total }, (_, index) => {
            const start = BigInt(now - (total - index) * 1000) * 1_000_000n;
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
  assert.equal(fixture.llm_calls, total);
  for (const viewport of viewports) {
    if (baseline) {
      const { pendingFocus, settledFocus, offsets, expectedOffsets } = await checkViewport(browser, baseline, "baseline", viewport);
      assert.deepEqual({ pendingFocus, settledFocus, offsets }, { pendingFocus: false, settledFocus: false, offsets: expectedOffsets });
    }
    results.push(await checkViewport(browser, frontend, "target", viewport));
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
assert.deepEqual(results.map(({ pendingFocus, settledFocus }) => [pendingFocus, settledFocus]), [[true, true], [true, true]],
  "Next page must retain keyboard focus during and after the page-two request");
for (const { offsets, expectedOffsets } of results) {
  assert.deepEqual(offsets, expectedOffsets, "Enter must not advance while fetching and must advance after settlement");
}
