// With the frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/ops-config-retry-focus.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const evidence = process.env.EVIDENCE_DIR;
const path = "/api/meta/ops-config";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const isOpsGet = (request) => request.method() === "GET" && new URL(request.url()).pathname === path;

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  const section = page.locator("#settings-ops");
  const sampleRate = section.getByRole("spinbutton", { name: "Online evaluation sample rate (%)" });
  const error = section.getByText("Couldn't load operational config", { exact: true });
  const retry = section.getByRole("button", { name: "Retry", exact: true });
  const loading = section.getByLabel("Loading operational config…");
  const status = section.getByRole("status");
  let attempts = 0;

  async function screenshot(state) {
    if (!evidence) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(evidence, `${state}-${viewport.width}.png`), animations: "disabled" });
  }

  function reject(route) {
    return route.fulfill({
      status: 403,
      headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
      json: { detail: "Operational config temporarily unavailable" },
    });
  }

  try {
    if (evidence) {
      await page.goto(`${frontend}/settings`);
      await sampleRate.waitFor();
      await page.getByRole("button", { name: "Light", exact: true }).waitFor();
      await screenshot("settings-healthy");
    }

    let failInitial;
    const initial = new Promise((resolve) => { failInitial = resolve; });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let received;
    const upstream = new Promise((resolve) => { received = resolve; });
    let failRetry = false;
    await page.route((url) => url.pathname === path, async (route) => {
      if (!isOpsGet(route.request())) return route.continue();
      attempts++;
      if (attempts === 1) await initial;
      if (attempts === 1 || failRetry) return reject(route);
      const response = await route.fetch({ timeout: 15_000 }).catch((error) => {
        received(error.message);
        return undefined;
      });
      if (!response) return route.abort();
      received(response.status());
      await held;
      return route.fulfill({ response });
    });

    try {
      await page.goto(`${frontend}/settings`);
      await loading.waitFor();
      assert.equal(await error.count(), 0, "first load must show only the skeleton");
      failInitial();
      await retry.waitFor();
      await retry.focus();
      await screenshot("focused");
      const originalRetry = await retry.elementHandle();

      await Promise.all([page.waitForRequest(isOpsGet), page.keyboard.press("Enter")]);
      assert.equal(await upstream, 200, "the held retry must receive a real backend 200");
      await page.waitForFunction(
        (button) => !button.isConnected || button.textContent === "Retrying…",
        originalRetry,
      );
      await screenshot("pending");
      const focus = await originalRetry.evaluate((button) => ({
        connected: button.isConnected,
        focused: button === document.activeElement,
        activeTag: document.activeElement.tagName,
      }));
      assert(focus.connected && focus.focused, `the same Retry button must stay mounted and focused during the held GET (connected=${focus.connected}, active=${focus.activeTag})`);
      assert.equal(await loading.count(), 0, "the retry must not show a skeleton");
      assert(await error.isVisible());
      assert.equal(await originalRetry.getAttribute("aria-disabled"), "true");
      assert.equal(await status.textContent(), "Retry in progress");
      await page.keyboard.press("Enter");
      assert.equal(attempts, 2, "another Enter while pending must not start a request");
    } finally {
      failInitial();
      release();
    }

    await sampleRate.waitFor();
    assert.equal(await error.count(), 0);
    assert.equal(await loading.count(), 0);
    assert.equal(attempts, 2, "only the initial request and one retry may reach the endpoint");

    failRetry = true;
    await page.reload();
    await retry.waitFor();
    await retry.focus();
    const originalRetry = await retry.elementHandle();
    await page.keyboard.press("Enter");
    await status.filter({ hasText: /^Retry failed\. Try again\.$/ }).waitFor({ state: "attached" });
    assert(await originalRetry.evaluate((button) => button === document.activeElement), "an unsuccessful retry must keep the button focused");
    assert(await retry.isEnabled(), "another retry must be available after failure");
    console.log(`${viewport.width}x${viewport.height} PASS — initial skeleton, focused pending Retry, no duplicate GET, real 200 recovery, and focused failed Retry`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}x${viewport.height} FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
