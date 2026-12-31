// Run with a local frontend and disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/credential-delete-failure-retry.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, errors } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const credentialsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/credentials`;
const failureDetail = "Credential delete unavailable. Try again.";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;

async function run(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const shot = async (state) => {
    if (screenshotPrefix) {
      await page.screenshot({ path: `${screenshotPrefix}-${state}-${width}.png`, animations: "disabled" });
    }
  };
  const focused = (locator) => locator.and(page.locator(":focus"));
  let url;

  try {
    if (screenshotPrefix) {
      await page.goto(`${frontend}/credentials`);
      await page.getByText("No credentials yet", { exact: true }).waitFor();
      await page.getByText("No MCP servers", { exact: true }).waitFor();
      await shot("untouched");
    }

    const name = `Test key ${randomUUID().slice(0, 8)}`;
    const created = await fetch(credentialsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type: "openai", config: { api_key: "test-only" } }),
    });
    assert.equal(created.status, 200, "create credential fixture");
    const { id } = await created.json();
    url = `${credentialsUrl}/${id}`;
    const isDelete = (request) => request.url() === url && request.method() === "DELETE";
    let deleteRequests = 0;
    page.on("request", (request) => {
      if (isDelete(request)) deleteRequests++;
    });
    const waitForDelete = () => page.waitForResponse((response) => isDelete(response.request()));

    await page.goto(`${frontend}/credentials`);
    const row = page.getByText(name, { exact: true });
    const opener = page.getByRole("button", { name: `Delete credential ${name}`, exact: true });
    const dialog = page.getByRole("dialog", { name: "Delete credential?" });
    const confirm = dialog.getByRole("button", { name: `Delete credential '${name}'`, exact: true });
    await opener.press("Enter");
    await confirm.focus();
    await shot("before-delete");

    let releaseFailure;
    const held = new Promise((resolve) => { releaseFailure = resolve; });
    await page.route(url, async (route) => {
      if (!isDelete(route.request())) return route.continue();
      await held;
      return route.fulfill({
        status: 503,
        headers: { "Access-Control-Allow-Origin": frontend },
        json: { detail: failureDetail },
      });
    });

    const firstResponse = waitForDelete();
    void firstResponse.catch(() => {});
    let duplicateWhilePending;
    let pendingFocus;
    try {
      await Promise.all([page.waitForRequest(isDelete), page.keyboard.press("Enter")]);
      const pending = dialog.getByRole("button", { name: "Deleting credential…", exact: true });
      await pending.waitFor();
      const duplicate = page.waitForRequest(isDelete, { timeout: 500 }).then(
        () => true,
        (error) => {
          if (error instanceof errors.TimeoutError) return false;
          throw error;
        },
      );
      pendingFocus = await focused(pending).isVisible();
      await page.keyboard.press("Enter");
      duplicateWhilePending = await duplicate;
    } finally {
      releaseFailure();
    }

    assert.equal((await firstResponse).status(), 503, "first DELETE returns the injected failure");
    const errorToasts = page.locator('[data-sonner-toast][data-type="error"]').filter({
      hasText: failureDetail,
    });
    await errorToasts.first().waitFor();
    await dialog.getByRole("button", { name: "Deleting credential…", exact: true }).waitFor({ state: "hidden" });
    await shot("after-503");
    assert.equal(await errorToasts.count(), 1, "one error toast appears");
    assert(await row.isVisible(), "failed DELETE keeps the credential in the list");
    assert(await dialog.isVisible(), "the confirmation stays open after a 503");
    assert(pendingFocus, "the pending confirmation button keeps focus");
    assert(!duplicateWhilePending, "Enter while pending does not send a duplicate DELETE");
    assert(await focused(confirm).isVisible(), "the confirmation retains focus for retry");
    assert.equal(deleteRequests, 1, "only one DELETE was sent before retry");

    await page.unroute(url);
    const retryResponse = waitForDelete();
    await page.keyboard.press("Enter");
    assert.equal((await retryResponse).status(), 200, "Enter retries DELETE against the real API");
    await dialog.waitFor({ state: "hidden" });
    await row.waitFor({ state: "detached" });
    await focused(page.getByRole("button", { name: "Add credential", exact: true })).waitFor();
    assert.equal(deleteRequests, 2, "one failed DELETE and one real retry");
    await shot("after-retry");
    console.log(`PASS ${width}×${height}: 503 gives one toast and retains the credential, dialog and focus; pending Enter sends no duplicate; retry 200 closes the dialog and removes the credential`);
  } finally {
    try {
      await page.close();
    } finally {
      if (url) {
        const response = await fetch(url, { method: "DELETE" });
        assert([200, 404].includes(response.status), `delete credential fixture: ${response.status}`);
      }
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await run(browser, width, height);
    } catch (error) {
      console.error(`FAIL ${width}×${height}: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
