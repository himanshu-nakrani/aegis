// Run against a frontend and disposable local API with playwright-core installed:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-minimum-score.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = new URL("/api/knowledge", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const errorMessage = "Enter a number greater than or equal to 0.";

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10000);
    let libraryUrl;
    try {
      const name = `Minimum score ${randomUUID().slice(0, 8)}`;
      const created = await fetch(libraries, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, settings: { min_score: 0.5 } }),
      });
      assert.equal(created.status, 201, "create library");
      libraryUrl = new URL(`${libraries.pathname}/${(await created.json()).id}`, libraries);
      const isSave = (request) =>
        request.method() === "PATCH" && new URL(request.url()).pathname === libraryUrl.pathname;
      const saves = [];
      page.on("request", (request) => {
        if (isSave(request)) saves.push(request.postDataJSON().settings.min_score);
      });

      await page.goto(`${frontend}/knowledge`);
      await page.getByRole("navigation", { name: "Knowledge libraries" })
        .getByRole("button", { name: new RegExp(`^${name}`) }).click();
      await page.getByRole("heading", { name, exact: true }).waitFor();
      await page.getByText("Library settings", { exact: true }).click();
      await page.getByText("Advanced retrieval settings", { exact: true }).click();
      const score = page.getByRole("spinbutton", { name: "Minimum score", exact: true });
      const save = page.getByRole("button", { name: "Save settings", exact: true });
      const inlineError = page.getByText(errorMessage, { exact: true });
      const serverError = page.getByText("min_score must be >= 0", { exact: true });
      assert.equal(await score.inputValue(), "0.5");

      async function checkRejected(input, expectedServerError) {
        const disabled = await save.isDisabled();
        const describedBy = await score.getAttribute("aria-describedby");
        const invalid = await score.getAttribute("aria-invalid");
        const errorVisible = await inlineError.isVisible();
        const errorId = errorVisible ? await inlineError.getAttribute("id") : null;
        let status = null;
        if (disabled) {
          await save.evaluate((button) => button.click());
        } else {
          const [response] = await Promise.all([
            page.waitForResponse((response) => isSave(response.request())),
            save.click(),
          ]);
          status = response.status();
          if (expectedServerError && status === 400) await serverError.waitFor();
        }
        if (screenshotDir && expectedServerError) {
          await score.evaluate((input) => {
            input.blur();
            window.scrollBy(0, input.getBoundingClientRect().top - 190);
          });
          await page.screenshot({
            path: join(screenshotDir, `${process.env.SCREENSHOT_PREFIX ?? "minimum-score"}-${width}.png`),
            animations: "disabled",
          });
        }

        const rejected = {
          disabled,
          fieldError: errorVisible && invalid === "true" && !!errorId && describedBy === errorId,
          saves: saves.splice(0),
          status,
        };
        try {
          assert.deepEqual(rejected, { disabled: true, fieldError: true, saves: [], status: null });
          console.log(`PASS ${width}×${height}: ${input} disables Save, shows the associated inline error, and sends no PATCH`);
        } catch {
          console.error(`FAIL ${width}×${height}: ${input} should disable Save and show an associated inline error without a PATCH; got ${JSON.stringify(rejected)}`);
          process.exitCode = 1;
        }
      }

      await score.fill("-0.1");
      await checkRejected("-0.1", true);

      await score.fill("");
      await score.press("-");
      assert(await score.evaluate((input) => input.validity.badInput), "a lone minus is incomplete input");
      await checkRejected("a lone minus", false);

      for (const [input, stored] of [["", null], ["0", 0], ["0.1", 0.1]]) {
        await score.fill(input);
        if (input === "") assert.equal(await score.getAttribute("placeholder"), "No filter");
        assert.equal(await score.inputValue(), input);
        assert(await save.isEnabled(), `Save enabled for ${JSON.stringify(input)}`);
        assert.equal(await score.getAttribute("aria-invalid"), null);
        assert(!(await inlineError.isVisible()), "no field error for valid score");
        const [response] = await Promise.all([
          page.waitForResponse((response) => isSave(response.request())),
          save.click(),
        ]);
        assert.equal(response.status(), 200);
        assert.equal(saves.at(-1), stored, "submitted score");
        assert.equal((await response.json()).settings.min_score, stored, "stored score");
        await save.waitFor();
      }
      console.log(`PASS ${width}×${height}: blank (No filter), 0, and 0.1 save with PATCH 200`);
    } finally {
      try {
        await page.close();
      } finally {
        if (libraryUrl) {
          const deleted = await fetch(libraryUrl, { method: "DELETE" });
          assert.equal(deleted.status, 204, "delete library");
        }
      }
    }
  }
} finally {
  await browser.close();
}
