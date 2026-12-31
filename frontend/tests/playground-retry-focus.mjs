// With the frontend and an empty disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/playground-retry-focus.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const promptsUrl = new URL("/api/prompts", api).href;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(url, method = "GET", body) {
  const response = await fetch(url, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${url}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  const section = page.getByRole("region", { name: "Prompt", exact: true });
  const error = section.getByText("Couldn't load saved prompts", { exact: true });
  const retry = section.getByRole("button", { name: "Retry", exact: true });
  const status = section.getByRole("status");
  const source = section.getByRole("combobox", { name: "Prompt source" });
  const name = `Playground Retry ${randomUUID().slice(0, 8)}`;
  const savedOption = page.getByRole("option", { name: `${name} (v1)` });
  const isPromptsGet = (request) => request.method() === "GET" && request.url() === promptsUrl;
  let prompt;
  let gate;
  let fail = false;
  let attempts = 0;

  async function screenshot(state) {
    if (!evidence) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(evidence, `${state}-${viewport.width}.png`), animations: "disabled" });
  }

  async function openPlayground() {
    await Promise.all([
      fail ? retry.waitFor() : page.waitForResponse((response) => isPromptsGet(response.request()) && response.ok()),
      page.goto(`${frontend}/playground`),
    ]);
  }

  try {
    assert.deepEqual(await request(promptsUrl), [], "use an empty disposable local prompt registry");
    await page.route(promptsUrl, async (route) => {
      if (!isPromptsGet(route.request())) return route.continue();
      attempts++;
      if (gate) await gate;
      if (!fail) return route.continue();
      return route.fulfill({
        status: 503,
        headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
        json: { detail: "Saved prompts temporarily unavailable" },
      });
    });

    await openPlayground();
    await source.waitFor();
    await page.getByText("Loading recent runs…", { exact: true }).waitFor({ state: "hidden" });
    await screenshot("healthy");
    await source.click();
    assert.deepEqual(await page.getByRole("option").allTextContents(), ["Inline template"]);
    await page.keyboard.press("Escape");
    assert.equal(await error.count(), 0, "a successful empty lookup does not show the error");

    prompt = await request(promptsUrl, "POST", { name, template: "Hello, {{name}}!" });
    fail = true;
    await openPlayground();
    assert(await error.isVisible());
    assert.doesNotMatch((await status.allTextContents()).join(" "), /Retry failed/);
    await retry.focus();
    const originalRetry = await retry.elementHandle();

    let release;
    gate = new Promise((resolve) => { release = resolve; });
    let attemptsWhileHeld;
    try {
      await Promise.all([page.waitForRequest(isPromptsGet), page.keyboard.press("Enter")]);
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
      assert(await error.isVisible());
      assert.equal(await originalRetry.getAttribute("aria-disabled"), "true");
      assert.equal(await status.textContent(), "Retry in progress");
      attemptsWhileHeld = attempts;
      await page.keyboard.press("Enter");
      assert.equal(attempts, attemptsWhileHeld, "a second Enter must not send another request");
    } finally {
      gate = undefined;
      release();
    }

    await status.filter({ hasText: /^Retry failed\. Try again\.$/ }).waitFor({ state: "attached" });
    assert(await error.isVisible());
    assert(await retry.isEnabled());
    assert(await originalRetry.evaluate((button) => button === document.activeElement), "Retry must retain focus after failure");
    assert.equal(attempts, attemptsWhileHeld + 2, "only the two automatic retries may follow the held failed request");

    fail = false;
    await page.keyboard.press("Enter");
    await error.waitFor({ state: "hidden" });
    await source.click();
    await savedOption.waitFor();
    console.log(`${viewport.width}px PASS — empty list stayed clear, Retry kept focus and blocked duplicate Enter, failure was announced, and recovery loaded the real saved prompt`);
  } finally {
    try {
      await page.close();
    } finally {
      if (prompt) await request(`${promptsUrl}/${prompt.id}`, "DELETE");
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
