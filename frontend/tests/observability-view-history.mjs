// With the production frontend and a local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/observability-view-history.mjs
// Optional: FRONTEND_ORIGIN and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const screenshotDir = process.env.SCREENSHOT_DIR;
const workflowsUrl = new URL("/", frontend).href;
const viewUrl = view => new URL(`/observability?view=${view}&source=history-test`, frontend).href;

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
try {
  for (const viewport of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    const heading = name => page.getByRole("heading", { name, exact: true });
    const strip = page.getByRole("group", { name: "Observability view" });
    const tab = (name, pressed) => strip.getByRole("button", { name, exact: true, pressed });
    const live = page.getByRole("status").filter({ hasText: /^Live updates$/ });
    const screenshot = async name => {
      if (!screenshotDir) return;
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: join(screenshotDir, `${name}-${viewport.width}.png`),
        animations: "disabled",
      });
    };
    try {
      await page.goto(workflowsUrl);
      await heading("Workflows").waitFor();
      await page.goto(viewUrl("traces"));
      await heading("Trace search").waitFor();
      await live.waitFor();
      if (viewport.width === 390) {
        const bounds = await strip.boundingBox();
        const selected = await tab("Traces", true).boundingBox();
        assert(selected.x >= bounds.x - 1 &&
          selected.x + selected.width <= bounds.x + bounds.width + 1,
        "Deep link reveals the selected Traces tab inside the phone tab strip");
      }
      await screenshot("direct-traces");

      const [queue] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === "/api/annotation/queue"),
        tab("Review", false).click(),
      ]);
      assert(queue.ok(), `Review queue API returned ${queue.status()}`);
      await heading("Review queue").waitFor();
      assert.equal(page.url(), viewUrl("review"), "Switching views preserves unrelated query parameters");

      const entries = await page.evaluate(() => window.history.length);
      await tab("Review", true).click();
      assert.equal(await page.evaluate(() => window.history.length), entries,
        "Clicking the current Review tab should not add a history entry");

      await page.goBack();
      const afterBack = page.url();
      if (afterBack === workflowsUrl) await heading("Workflows").waitFor();
      if (afterBack === viewUrl("traces")) {
        await heading("Trace search").waitFor();
        await tab("Traces", true).waitFor();
        await live.waitFor();
      }
      await screenshot("after-back");
      assert.equal(afterBack, viewUrl("traces"), "Back from Review should return to Traces");
      await page.goBack();
      assert.equal(page.url(), workflowsUrl, "Back from Traces should return to Workflows");
      await heading("Workflows").waitFor();

      await page.goForward();
      assert.equal(page.url(), viewUrl("traces"));
      await heading("Trace search").waitFor();
      await tab("Traces", true).waitFor();
      await page.goForward();
      assert.equal(page.url(), viewUrl("review"));
      await heading("Review queue").waitFor();
      await tab("Review", true).waitFor();
      console.log(`PASS ${viewport.width}px: Back Review → Traces → Workflows; Forward → Traces → Review; re-click adds no entry`);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
