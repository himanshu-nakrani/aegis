// Run with a local frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompt-delete-retry-focus.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, errors } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/prompts`;
const failureDetail = "Prompt delete unavailable. Try again.";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;

async function run(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const fixtures = [];
  const createPrompt = async (name) => {
    const response = await fetch(promptsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, template: "Summarize the escalation: {{input}}" }),
    });
    assert.equal(response.status, 201, "create prompt fixture");
    const prompt = await response.json();
    fixtures.push(prompt);
    return prompt;
  };
  const shot = async (state) => {
    if (screenshotPrefix) {
      await page.screenshot({
        path: `${screenshotPrefix}-${state}-${width}.png`,
        animations: "disabled",
      });
    }
  };
  const isFocused = (locator) => locator.evaluate((element) => element === document.activeElement);
  const focused = (locator) => locator.and(page.locator(":focus"));

  try {
    if (screenshotPrefix) {
      await page.goto(`${frontend}/prompts`);
      await page.getByRole("heading", { name: "Create your first prompt" }).waitFor();
      await shot("untouched");
    }

    const suffix = randomUUID().slice(0, 8);
    await createPrompt(`Release notes ${suffix}`);
    const prompt = await createPrompt(`Escalation summary ${suffix}`);
    const url = `${promptsUrl}/${prompt.id}`;
    const isDelete = (request) => request.url() === url && request.method() === "DELETE";
    let deleteRequests = 0;
    page.on("request", (request) => {
      if (isDelete(request)) deleteRequests++;
    });
    const waitForDelete = () => page.waitForResponse((response) => isDelete(response.request()));

    await page.goto(`${frontend}/prompts`);
    const registry = page.getByRole("complementary", { name: "Registry" });
    const row = registry.getByRole("button", { name: new RegExp(`^${prompt.name}`) });
    await row.click();
    const editor = page.getByRole("region", { name: `Prompt editor: ${prompt.name}` });
    const opener = editor.getByRole("button", { name: "Delete", exact: true });
    const dialog = page.getByRole("dialog", { name: `Delete prompt "${prompt.name}"?` });
    const confirm = dialog.getByRole("button", { name: "Delete prompt", exact: true });

    await opener.press("Enter");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await focused(opener).waitFor();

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

    await page.keyboard.press("Enter");
    await confirm.focus();
    const outcome = {};
    const firstResponse = waitForDelete();
    void firstResponse.catch(() => {});
    try {
      await Promise.all([page.waitForRequest(isDelete), page.keyboard.press("Enter")]);
      const pending = dialog.getByRole("button", { name: "Deleting…", exact: true });
      await pending.waitFor();
      const duplicate = page.waitForRequest(isDelete, { timeout: 500 }).then(
        () => true,
        (error) => {
          if (error instanceof errors.TimeoutError) return false;
          throw error;
        },
      );
      await page.keyboard.press("Enter");
      outcome.duplicateWhilePending = await duplicate;
      outcome.pendingFocus = await isFocused(pending);
    } finally {
      releaseFailure();
    }
    assert.equal((await firstResponse).status(), 503, "first DELETE returns the injected failure");

    await confirm.waitFor();
    const failureToasts = page.locator('[data-sonner-toast][data-type="error"]').filter({
      has: page.getByText(failureDetail, { exact: true }),
    });
    await failureToasts.first().waitFor();
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ));
    outcome.errorToasts = await failureToasts.count();
    outcome.retryFocus = await isFocused(confirm);
    outcome.deleteRequests = deleteRequests;
    await shot("error");
    assert.deepEqual(outcome, {
      pendingFocus: true,
      duplicateWhilePending: false,
      errorToasts: 1,
      retryFocus: true,
      deleteRequests: 1,
    });
    assert.equal((await fetch(url)).status, 200, "failed DELETE preserves the prompt");

    await page.unroute(url);
    const retryResponse = waitForDelete();
    await page.keyboard.press("Enter");
    assert.equal((await retryResponse).status(), 204, "focused Enter retries against the real API");
    await dialog.waitFor({ state: "hidden" });
    await row.waitFor({ state: "detached" });
    await focused(registry.getByRole("button", { name: "New prompt", exact: true })).waitFor();
    assert.equal((await fetch(url)).status, 404, "real retry deletes the prompt");
    assert.equal(deleteRequests, 2, "one failed DELETE and one real retry");
    console.log(`PASS ${width}×${height}: Cancel restores Delete; 503 gives one toast, retains focus and blocks duplicate Enter; retry 204 restores New prompt`);
  } finally {
    try {
      await page.close();
    } finally {
      await Promise.all(fixtures.map(async ({ id }) => {
        const response = await fetch(`${promptsUrl}/${id}`, { method: "DELETE" });
        assert([204, 404].includes(response.status), `delete prompt fixture: ${response.status}`);
      }));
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
