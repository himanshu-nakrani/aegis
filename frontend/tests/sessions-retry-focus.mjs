// Run against a frontend and a fresh, disposable local API database.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/sessions-retry-focus.mjs
// Optional: FRONTEND_ORIGIN and SCREENSHOT_PREFIX.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const origin = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const sessionsPath = "/api/runs/sessions";
const isSessionsGet = request =>
  request.method() === "GET" && new URL(request.url()).pathname === sessionsPath;

async function checkRetry(browser, viewport) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, hasTouch: width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  const requests = { initial: 0, failedRetry: 0, recovery: 0 };
  let releaseRetry;
  const hold = new Promise(resolve => { releaseRetry = resolve; });
  let releasePoll;
  const pollHold = new Promise(resolve => { releasePoll = resolve; });
  let phase = "initial";

  try {
    await page.clock.install();
    await page.route(url => url.pathname === sessionsPath, async route => {
      if (!isSessionsGet(route.request())) return route.continue();
      const current = phase;
      requests[current]++;
      if (current === "recovery") {
        await pollHold;
        return route.continue();
      }
      if (current === "failedRetry") await hold;
      return route.fulfill({
        status: 503,
        headers: { "access-control-allow-origin": new URL(origin).origin },
        json: { detail: "Sessions temporarily unavailable" },
      });
    });
    await page.goto(`${origin}/observability?view=sessions`);

    const errorRow = page.getByText("Couldn't load sessions.", { exact: true });
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true });
    const retryAnnouncement = page.getByRole("status").filter({ hasText: "Retry in progress" });
    const loading = page.getByLabel("Loading sessions…", { exact: true });
    const empty = page.getByText("No sessions yet", { exact: true });
    await errorRow.waitFor();
    assert.equal(await empty.isVisible(), false, "an outage must not look like an empty list");
    const button = await retry.elementHandle();
    const isFocused = () => button.evaluate(el => document.activeElement === el);
    for (let i = 0; i < 40 && !(await isFocused()); i++) {
      await page.keyboard.press("Tab");
    }
    assert(await isFocused(), "Tab should reach the Retry button");

    phase = "failedRetry";
    const started = page.waitForRequest(isSessionsGet);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(loading).waitFor();
    if (screenshotPrefix) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${screenshotPrefix}-${width}.png`, animations: "disabled" });
    }
    const held = await button.evaluate(el => ({
      mounted: el.isConnected,
      focused: document.activeElement === el,
      activeTag: document.activeElement.tagName,
      disabled: el.disabled,
      ariaDisabled: el.getAttribute("aria-disabled"),
    }));
    console.log(`${width}px held retry: ${JSON.stringify(held)}`);
    assert(held.mounted && held.focused, `${width}px: expected the same Retry to keep focus, got ${held.activeTag}`);
    assert.equal(held.disabled, false, "Retry must remain natively focusable");
    assert.equal(held.ariaDisabled, "true");
    await retryAnnouncement.waitFor({ state: "attached" });
    assert(await errorRow.isVisible());
    assert.equal(await loading.isVisible(), false);
    assert.equal(await empty.isVisible(), false);

    await page.keyboard.press("Enter");
    await retrying.click({ force: true });
    releaseRetry();
    await page.getByRole("status").filter({ hasText: "Retry failed. Try again." }).waitFor({ state: "attached" });
    assert.equal(requests.failedRetry, 3, "only the manual attempt and its two automatic retries should run");
    assert(await isFocused(), "a failed retry must preserve focus on the same Retry button");
    assert(await retry.isEnabled(), "a failed retry must be available again");

    phase = "recovery";
    const pollStarted = page.waitForRequest(isSessionsGet);
    await page.clock.fastForward(60_001);
    await pollStarted;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await button.evaluate(el => ({
      label: el.textContent,
      ariaDisabled: el.getAttribute("aria-disabled"),
    })), { label: "Retry", ariaDisabled: null }, "a background poll must keep Retry idle");
    assert.equal(await retryAnnouncement.count(), 0, "a background poll must not announce a manual retry");
    assert(await isFocused(), "background polling must not move focus");
    console.log(`PASS ${width}px: background poll kept Retry focused and enabled without announcing a manual retry`);

    const recovered = page.waitForResponse(response => isSessionsGet(response.request()));
    await page.keyboard.press("Enter");
    await retrying.waitFor();
    assert.equal(await retrying.getAttribute("aria-disabled"), "true");
    assert(await isFocused(), "manually joining the poll must preserve focus");
    releasePoll();
    const response = await recovered;
    assert.equal(response.status(), 200, "recovery must come from the real backend");
    assert.deepEqual((await response.json()).sessions, [], "run against a fresh disposable database");
    await empty.waitFor();
    assert.equal(await errorRow.isVisible(), false, "the error must disappear after recovery");
    assert.equal(requests.recovery, 1);
    console.log(`PASS ${width}px: Retry stayed focused, ignored repeat activation, recovered from HTTP 503, and rendered the empty state after real HTTP 200`);
  } finally {
    releaseRetry();
    releasePoll();
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkRetry(browser, viewport);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
