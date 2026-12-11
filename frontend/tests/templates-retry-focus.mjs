// Run against a production frontend and an unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/templates-retry-focus.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, EVIDENCE_DIR.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const templatesUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/templates`;
const evidence = process.env.EVIDENCE_DIR;
const builds = [["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const isTemplatesGet = request => request.url() === templatesUrl && request.method() === "GET";
const outageDetail = "Templates temporarily unavailable";

function unavailable(route, origin) {
  return route.fulfill({
    status: 503,
    headers: { "access-control-allow-origin": origin },
    json: { detail: outageDetail },
  });
}

async function screenshot(page, name) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled" });
}

async function expectTemplateList(page, response) {
  assert.equal(response.status(), 200, "the real Templates endpoint should return 200");
  const templates = await response.json();
  assert(templates.length > 0, "the API should have built-in templates");
  await page.getByRole("heading", { name: templates[0].name, exact: true }).first().waitFor();
  await page.getByRole("button", { name: "Use template", exact: true }).first().waitFor();
}

async function checkRetry(browser, build, origin, viewport) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  const label = `${build} ${viewport.width}px`;
  const path = `${origin}/templates`;
  const templateResponse = response => isTemplatesGet(response.request());
  const requests = { initial: 0, failedRetry: 0, recovery: 0 };
  let phase = "initial";
  let releaseRetry;
  const hold = new Promise(resolve => { releaseRetry = resolve; });

  try {
    const healthy = page.waitForResponse(templateResponse);
    await page.goto(path);
    await expectTemplateList(page, await healthy);
    await screenshot(page, `${build}-healthy-${viewport.width}`);

    await page.route(templatesUrl, async route => {
      if (!isTemplatesGet(route.request())) return route.continue();
      requests[phase]++;
      if (phase === "recovery") return route.continue();
      if (phase === "failedRetry") await hold;
      return unavailable(route, origin);
    });
    await page.reload();
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true });
    const failure = page.getByRole("heading", { name: "API request failed", exact: true });
    await retry.waitFor();
    assert.equal(requests.initial, 3, "the request and its automatic retries should fail");
    const button = await retry.elementHandle();
    const focus = () => button.evaluate(el => ({
      sameButton: el.isConnected && document.activeElement === el,
      tag: document.activeElement.tagName,
    }));
    await retry.focus();
    assert((await focus()).sameButton);

    phase = "failedRetry";
    const started = page.waitForRequest(isTemplatesGet);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(page.locator(".skeleton").first()).waitFor();
    const heldFocus = await focus();
    const cardVisible = await failure.isVisible();
    const labelVisible = await retrying.isVisible();
    const blocked = await button.getAttribute("aria-disabled") === "true";
    const announced = await page.getByRole("status").filter({ hasText: /^Retrying…$/ }).count() === 1;
    await screenshot(page, `${build}-held-${viewport.width}`);

    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    assert.equal(requests.failedRetry, 1, "activation during a held request must not start another request");
    releaseRetry();
    await retry.waitFor();
    assert.equal(requests.failedRetry, 3, "the manual retry and its automatic attempts should return 503");
    const failedFocus = await focus();
    const retryEnabled = await retry.isEnabled();
    const progressCleared = await page.getByRole("status").filter({ hasText: /^Retrying…$/ }).count() === 0;

    phase = "recovery";
    if (!failedFocus.sameButton) await retry.focus();
    const recovered = page.waitForResponse(templateResponse);
    await page.keyboard.press("Enter");
    await expectTemplateList(page, await recovered);
    assert(!(await failure.isVisible()), "the error card should disappear on recovery");
    assert.equal(requests.recovery, 1);
    console.log(`${label}: held focus=${heldFocus.tag} (same Retry=${heldFocus.sameButton}), card=${cardVisible}, label=${labelVisible}, blocked=${blocked}, live status=${announced}; after 503 focus=${failedFocus.tag} (same Retry=${failedFocus.sameButton}); real HTTP 200 rendered templates`);

    assert(heldFocus.sameButton && cardVisible && labelVisible && blocked && announced,
      "a held retry must preserve the focused Retry button and error card, block activation, and announce progress");
    assert(failedFocus.sameButton && retryEnabled && progressCleared,
      "a failed retry must re-enable the same focused button and clear progress");
    console.log(`PASS ${label}: manual retry`);
  } finally {
    releaseRetry();
    await page.close();
  }
}

async function checkErrorTransitions(browser, origin, viewport, scenario) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let shouldHold = false;
  let heldRequests = 0;
  try {
    await page.route(templatesUrl, async route => {
      if (!isTemplatesGet(route.request())) return route.continue();
      if (shouldHold) {
        heldRequests++;
        await held;
        return route.continue();
      }
      return unavailable(route, origin);
    });
    await page.goto(`${origin}/templates`);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const skeleton = page.locator(".skeleton").first();
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true, includeHidden: true });
    const detail = page.getByText(outageDetail, { exact: true });
    await retry.waitFor();
    await detail.waitFor();
    shouldHold = true;

    if (scenario === "cached revisit") {
      await page.getByRole("link", { name: "Workflows", exact: true }).last().click();
      await page.waitForURL(`${origin}/`);
      const started = page.waitForRequest(isTemplatesGet);
      await page.goBack();
      await started;
      await skeleton.or(retrying).first().waitFor();
      assert(await skeleton.isVisible(), "revisiting after a cached failure should show skeletons, not an error card");
      assert(!(await retrying.isVisible()));
    } else if (scenario === "automatic refetch") {
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Aegis command center" });
      const input = palette.getByPlaceholder("Search navigation, workflows, templates…");
      const started = page.waitForRequest(isTemplatesGet);
      await input.fill("Research Agent");
      await started;
      await page.keyboard.press("Escape");
      await skeleton.or(retrying).first().waitFor();
      assert(await retrying.isVisible());
      assert(await detail.isVisible(), "a shared-query refetch should retain the original error detail");
    } else {
      await page.context().setOffline(true);
      await page.waitForFunction(() => !navigator.onLine);
      const button = await retry.elementHandle();
      await retry.focus();
      const activate = async () => {
        await page.keyboard.press("Enter");
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      await activate();
      await activate();
      assert.equal(heldRequests, 0, "the retry should be paused until the browser reconnects");
      assert(await detail.isVisible(), "a second Enter during a paused retry should not erase the error detail");
      assert(await retrying.isVisible() && !(await retrying.isEnabled()));
      assert(await button.evaluate(el => document.activeElement === el), "a paused retry should retain focus");
      const recovered = page.waitForResponse(response => isTemplatesGet(response.request()));
      await page.context().setOffline(false);
      release();
      await expectTemplateList(page, await recovered);
      assert.equal(heldRequests, 1, "only the paused retry should resume on reconnect");
    }
  } finally {
    release();
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [build, origin] of builds) {
    for (const viewport of viewports) {
      try {
        await checkRetry(browser, build, origin, viewport);
      } catch (error) {
        console.error(`FAIL ${build} ${viewport.width}px: ${error}`);
        process.exitCode = 1;
      }
      for (const scenario of ["cached revisit", "automatic refetch", "offline retry"]) {
        const label = `${build} ${viewport.width}px: ${scenario}`;
        try {
          await checkErrorTransitions(browser, origin, viewport, scenario);
          console.log(`PASS ${label}`);
        } catch (error) {
          console.error(`FAIL ${label}: ${error}`);
          process.exitCode = 1;
        }
      }
    }
  }
} finally {
  await browser.close();
}
