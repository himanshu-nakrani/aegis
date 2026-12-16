// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompt-delete-long-name.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = new URL("/api/prompts", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const name = `ShipmentExceptionReviewerInternationalMarketplaceDecember2026${randomUUID().slice(0, 8)}`;
const title = `Delete prompt "${name}"?`;

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let promptUrl;
try {
  const created = await fetch(promptsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, template: "Review the shipment exception." }),
  });
  assert.equal(created.status, 201, "create the prompt fixture");
  const { id } = await created.json();
  promptUrl = `${promptsUrl.href}/${id}`;

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    try {
      await page.goto(`${frontend}/prompts`);
      await page.getByRole("complementary", { name: "Registry" })
        .getByRole("button", { name: new RegExp(`^${name} `) }).click();
      await page.locator("#prompt-editor").getByRole("button", { name: "Delete", exact: true }).click();

      const dialog = page.getByRole("dialog", { name: title, exact: true });
      const heading = dialog.getByRole("heading", { name: title, exact: true });
      await heading.waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (screenshotDir) {
        await page.mouse.move(0, 0);
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }

      const { scrollWidth, clientWidth, textFits } = await heading.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const dialogBounds = element.closest('[role="dialog"]').getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(element);
        const lines = [...text.getClientRects()];
        return {
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          textFits: lines.length > 0 && lines.every((line) =>
            line.left >= Math.max(0, bounds.left, dialogBounds.left) - 1 &&
            line.right <= Math.min(innerWidth, bounds.right, dialogBounds.right) + 1 &&
            line.top >= Math.max(0, dialogBounds.top) &&
            line.bottom <= Math.min(innerHeight, dialogBounds.bottom)
          ),
        };
      });
      const dimensions = `scrollWidth=${scrollWidth}, clientWidth=${clientWidth}`;
      assert(scrollWidth <= clientWidth && textFits, `full prompt name is clipped (${dimensions})`);
      assert(await dialog.getByRole("button", { name: "Cancel", exact: true }).isVisible());
      assert(await dialog.getByRole("button", { name: "Delete prompt", exact: true }).isVisible());
      console.log(`PASS ${width}px: full prompt name visible (${dimensions})`);
    } catch (error) {
      console.error(`FAIL ${width}px: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    if (promptUrl) assert.equal((await fetch(promptUrl, { method: "DELETE" })).status, 204);
  } finally {
    await browser.close();
  }
}
