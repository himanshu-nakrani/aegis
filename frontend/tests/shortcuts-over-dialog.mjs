// Run with a local frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/shortcuts-over-dialog.mjs
// FRONTEND_ORIGIN and API_ORIGIN default to localhost:3000 and localhost:8000.
// Set SCREENSHOT_PREFIX to capture the untouched and dialog states.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const credentialsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/credentials`;
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;

async function run(browser, viewport) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, hasTouch: width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  const confirm = page.getByRole("dialog", { name: "Delete credential?" });
  const cancel = confirm.getByRole("button", { name: "Cancel", exact: true });
  const shot = async (state) => {
    if (!screenshotPrefix) return;
    await page.screenshot({ path: `${screenshotPrefix}-${state}-${width}.png`, animations: "disabled" });
  };
  const settle = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  const assertConfirmKeepsFocus = async () => {
    assert.equal(await shortcuts.count(), 0, "Keyboard shortcuts opened over the delete confirmation");
    assert.equal(await confirm.isVisible(), true, "delete confirmation should remain visible");
    assert.equal(await cancel.evaluate((button) => button === document.activeElement), true,
      "Cancel should keep focus");
  };
  let credential;
  try {
    await page.goto(`${frontend}/credentials`);
    await page.getByRole("heading", { name: /^Saved credentials · \d+$/ }).waitFor();
    await page.getByRole("heading", { name: "MCP Servers" }).waitFor();
    await page.keyboard.press("?");
    await shortcuts.waitFor();
    await shot("untouched");
    await page.keyboard.press("Escape");
    await shortcuts.waitFor({ state: "detached" });
    console.log(`PASS — ${width}px: ? still opens Keyboard shortcuts with no dialog open`);

    const name = `Shortcut test ${randomUUID().slice(0, 8)}`;
    const response = await fetch(credentialsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type: "openai", config: { api_key: "test-key" } }),
    });
    assert.equal(response.status, 200, "create credential fixture");
    credential = await response.json();

    await page.reload();
    await page.getByRole("button", { name: `Delete credential ${name}`, exact: true }).click();
    await cancel.and(page.locator(":focus")).waitFor();
    await page.keyboard.press("?");
    await settle();
    await shot("dialog");
    await assertConfirmKeepsFocus();

    await page.locator("body").dispatchEvent("keydown", { key: "?", bubbles: true, cancelable: true });
    await settle();
    await assertConfirmKeepsFocus();
    console.log(`PASS — ${width}px: ? is blocked and Cancel keeps focus, even when the event targets the body`);
  } finally {
    try {
      if (credential) {
        const response = await fetch(`${credentialsUrl}/${credential.id}`, { method: "DELETE" });
        assert.equal(response.status, 200, "delete credential fixture");
      }
    } finally {
      await page.close();
    }
  }
}

const failures = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    try {
      await run(browser, viewport);
    } catch (error) {
      const result = `${viewport.width}px: ${error.message}`;
      console.error(`FAIL — ${result}`);
      failures.push(result);
    }
  }
} finally {
  await browser.close();
}
assert.equal(failures.length, 0, failures.join("\n"));
