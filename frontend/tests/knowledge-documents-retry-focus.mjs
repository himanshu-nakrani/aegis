// With the frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-documents-retry-focus.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const libraries = "/api/knowledge";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", body) {
  const response = await fetch(new URL(path, api), {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  const heading = page.getByRole("heading", { name: "Stored documents" });
  const section = heading.locator("../..");
  const error = section.getByText("Couldn't load documents", { exact: true });
  const retry = section.getByRole("button", { name: "Retry", exact: true });
  const retrying = section.getByRole("button", { name: "Retrying…", exact: true });
  const empty = section.getByText("No documents yet", { exact: true });
  const loading = section.getByText("Loading documents…", { exact: true });
  const status = section.getByRole("status");
  const title = "Returns policy";
  const documentRow = section.getByText(title, { exact: true });
  const name = `Returns handbook ${randomUUID().slice(0, 8)}`;
  const saveSettings = async (description) => {
    const settings = page.getByText("Library settings", { exact: true });
    const field = page.getByLabel("Description", { exact: true });
    if (!(await field.isVisible())) await settings.click();
    await field.fill(description);
    await page.getByRole("button", { name: "Save settings", exact: true }).click();
  };
  let library;

  try {
    library = await request(libraries, "POST", { name });
    const documents = `${libraries}/${library.id}/documents`;
    const documentsUrl = new URL(documents, api).href;
    const isDocumentsGet = (request) => request.method() === "GET" && request.url() === documentsUrl;
    await request(documents, "POST", { title, text: "Customers can return unused items within 30 days." });
    const sources = await request(documents);
    assert.equal(sources.length, 1, "the real library must contain one stored source");

    let gate;
    let phase = "fail";
    let attempts = 0;
    await page.route(documentsUrl, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      attempts++;
      if (gate) {
        gate.markRequested();
        await gate.held;
      }
      if (phase === "fail") {
        return route.fulfill({
          status: 503,
          headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
          json: { detail: "Documents temporarily unavailable" },
        });
      }
      return route.continue();
    });

    async function whileDocumentsHeld(trigger, check) {
      let release;
      let markRequested;
      const held = new Promise((resolve) => { release = resolve; });
      const requested = new Promise((resolve) => { markRequested = resolve; });
      gate = { held, markRequested };
      try {
        await Promise.all([page.waitForRequest(isDocumentsGet), trigger()]);
        await requested;
        await check();
      } finally {
        gate = undefined;
        release();
      }
    }

    await page.goto(`${frontend}/knowledge`);
    await page.getByRole("navigation", { name: "Knowledge libraries" })
      .getByRole("button", { name }).click();
    await retry.waitFor();
    assert.equal(attempts, 3, "initial load should make three attempts");
    assert.equal(await empty.count(), 0, "a failed lookup is not an empty library");
    assert.doesNotMatch((await status.allTextContents()).join(" "), /Retry failed/);

    phase = "pass";
    await retry.focus();
    const originalRetry = await retry.elementHandle();
    let pending;
    await whileDocumentsHeld(() => page.keyboard.press("Enter"), async () => {
      // Waiting for the actual GET and then for either UI transition lets the same
      // test capture the broken state on main without expecting it to pass.
      await retrying.or(loading).waitFor();
      if (evidence) {
        await section.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(evidence, `pending-${viewport.width}.png`), animations: "disabled" });
      }
      pending = {
        count: await retry.or(retrying).count(),
        originalFocused: await originalRetry.evaluate((button) => button === document.activeElement),
        focusTag: await page.evaluate(() => document.activeElement.tagName),
        error: await error.isVisible(),
        loading: await loading.isVisible(),
        empty: await empty.isVisible(),
        disabled: await originalRetry.getAttribute("aria-disabled"),
        announcement: (await status.allTextContents()).join(" "),
      };
      await page.keyboard.press("Enter");
      assert.equal(attempts, 4, "a second Enter while the GET is held must not send another request");
    });
    await documentRow.waitFor();
    assert.equal(attempts, 4, "recovery must use the single held Retry request");
    if (evidence) {
      await section.screenshot({ path: join(evidence, `loaded-${viewport.width}.png`), animations: "disabled" });
    }
    assert.equal(await error.count(), 0, "a successful Retry clears the error");
    assert.equal(pending.count, 1, `expected one Retry during the held GET, found ${pending.count}; focus=${pending.focusTag}, loading=${pending.loading}; real document loaded after release`);
    assert(pending.originalFocused, "the same Retry control must keep focus during the request");
    assert(pending.error && !pending.loading && !pending.empty, "only the error remains visible while retrying");
    assert.equal(pending.disabled, "true", "Retrying… must be aria-disabled, not natively disabled");
    assert.equal(pending.announcement, "Retry in progress");

    phase = "fail";
    await page.reload();
    await page.getByRole("navigation", { name: "Knowledge libraries" })
      .getByRole("button", { name }).click();
    await retry.waitFor();
    await whileDocumentsHeld(() => saveSettings("Background failure without clicking Retry"), async () => {
      await retrying.waitFor();
    });
    await retry.waitFor();
    assert(await error.isVisible(), "a background refetch failure keeps the documents error visible");
    assert.doesNotMatch((await status.allTextContents()).join(" "), /Retry failed/,
      "a background refetch failure must not announce that the user retried");
    console.log(`${viewport.width}px PASS — settings-triggered refetch failure did not announce Retry failed`);

    await retry.focus();
    await page.keyboard.press("Enter");
    await status.filter({ hasText: /^Retry failed\. Try again\.$/ }).waitFor({ state: "attached" });
    assert(await error.isVisible(), "a repeated failure keeps the error visible");
    assert(await retry.isEnabled(), "another Retry is available after a repeated failure");
    assert(await retry.evaluate((button) => button === document.activeElement), "Retry retains focus after failure");
    assert.equal(await empty.count(), 0, "a repeated failure is not empty");

    await request(`${documents}/${sources[0].source_document_id}`, "DELETE");
    phase = "pass";
    await page.keyboard.press("Enter");
    await empty.waitFor();
    assert.equal(await error.count(), 0, "only a successful empty lookup shows the empty state");
    console.log(`${viewport.width}px PASS — Retry retained focus, gated duplicate Enter, recovered the real document, announced a repeated failure, and showed empty after a successful empty lookup`);

    await Promise.all([
      page.waitForResponse((response) => isDocumentsGet(response.request()) && response.ok()),
      whileDocumentsHeld(() => saveSettings("Keep the known empty result"), async () => {
        assert(await empty.isVisible(), "a settings-triggered refetch must keep the last known empty result visible");
        assert.equal(await loading.count(), 0, "a background refetch is not an initial load");
      }),
    ]);
    await empty.waitFor();
    console.log(`${viewport.width}px PASS — cached empty state stayed visible during settings-triggered refetch`);
  } finally {
    try {
      await page.close();
    } finally {
      if (library) await request(`${libraries}/${library.id}`, "DELETE");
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
