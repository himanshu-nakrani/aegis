// With a production frontend and a disposable local API running:
// Install playwright-core separately and link it into frontend/node_modules.
// CHROME_BIN="$(command -v google-chrome)" node tests/credentials-cancel-icon.mjs
// FRONTEND_ORIGIN and API_ORIGIN default to localhost:3000 and localhost:8000.
// Set SCREENSHOT_PREFIX to capture the closed and open states.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const failures = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const { width } = viewport;
    const page = await browser.newPage({ viewport, hasTouch: width === 390, reducedMotion: "reduce" });
    page.setDefaultTimeout(10000);
    try {
      const [response] = await Promise.all([
        page.waitForResponse((result) =>
          result.url() === `${api}/api/credentials` && result.request().method() === "GET"
        ),
        page.goto(`${frontend}/credentials`),
      ]);
      assert.equal(response.status(), 200, "credentials API response status");
      await page.getByRole("heading", { name: /^Saved credentials · \d+$/ }).waitFor();

      const add = page.getByRole("button", { name: "Add credential", exact: true });
      const cancel = page.getByRole("button", { name: "Cancel", exact: true });
      const form = page.getByRole("heading", { name: "New credential", exact: true });
      const shot = async (state) => {
        if (!screenshotPrefix) return;
        await page.screenshot({
          path: `${screenshotPrefix}-${state}-${width}.png`,
          animations: "disabled",
        });
      };

      await add.locator("svg.lucide-plus").waitFor();
      await shot("closed");
      await add.click();
      await form.waitFor();
      await shot("open");
      const cancelIcons = await cancel.locator("svg").count();
      await cancel.click();
      await form.waitFor({ state: "hidden" });
      await add.locator("svg.lucide-plus").waitFor();

      const result = `${width}px: Add credential has Plus before and after Cancel; Cancel has ${cancelIcons} icon(s)`;
      if (cancelIcons === 0) {
        console.log(`PASS — ${result}`);
      } else {
        console.error(`FAIL — ${result}`);
        failures.push(result);
      }
    } catch (error) {
      const result = `${width}px: ${error.message}`;
      console.error(`FAIL — ${result}`);
      failures.push(result);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
assert.equal(failures.length, 0, failures.join("\n"));
