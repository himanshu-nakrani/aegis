// Run with the frontend and a local API serving an initial sample rate other than 12.5%:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/ops-sample-rate-validation.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const opsUrl = new URL("/api/meta/ops-config", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const errorText = "Enter a percentage from 0 to 100";
const helpText = "Sampled runs add a judge-model call and token cost.";

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    const apiRequests = [];
    const opsRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).origin === opsUrl.origin) apiRequests.push(request.method());
      if (request.url() === opsUrl.href) opsRequests.push(request.method());
    });

    try {
      const section = page.locator("#settings-ops");
      const form = section.locator("form");
      const field = form.getByRole("spinbutton", { name: "Online evaluation sample rate (%)" });
      const save = form.getByRole("button", { name: "Save", exact: true });
      const error = form.getByRole("alert").filter({ hasText: errorText });
      const config = page.waitForResponse((response) =>
        response.url() === opsUrl.href && response.request().method() === "GET");
      await page.goto(`${frontend}/settings`);
      assert.equal((await config).status(), 200, "load operational config from the API");
      await field.waitFor();
      await page.waitForLoadState("networkidle");
      const initial = await field.inputValue();
      assert.notEqual(Number(initial), 12.5, "start with a sample rate other than 12.5%");
      assert(await save.isDisabled(), "the unchanged initial sample rate cannot be saved");
      assert.notEqual(await field.getAttribute("aria-invalid"), "true", "initial field is not invalid");
      assert(await error.isHidden(), "initial field shows no error");
      const initialApiCount = apiRequests.length;
      const initialOpsReads = opsRequests.filter((method) => method === "GET").length;
      if (screenshotDir) {
        await section.evaluate((element) => element.scrollIntoView({ block: "center" }));
      }

      for (const value of ["101", "-1", ""]) {
        const before = opsRequests.length;
        await field.fill(value);
        if (screenshotDir && value === "101") {
          await field.blur();
          await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
        }

        const disabled = await save.isDisabled();
        if (disabled) await save.click({ force: true });
        // Exercise the submit guard independently of native validation and disabled Save.
        await form.dispatchEvent("submit", { cancelable: true });
        await page.waitForLoadState("networkidle");
        const writes = opsRequests.slice(before).filter((method) => method !== "GET").length;
        const shown = await error.isVisible();
        const invalid = await field.getAttribute("aria-invalid") === "true";
        const descriptions = (await field.getAttribute("aria-describedby") ?? "").split(/\s+/);
        const linked = shown && descriptions.includes(await error.getAttribute("id"));
        const helpLinked = descriptions.includes(await form.getByText(helpText).getAttribute("id"));
        const passed = disabled && writes === 0 && shown && invalid && linked && helpLinked;
        console.log(`${passed ? "PASS" : "FAIL"} ${width}px ${value || "(blank)"}: Save disabled=${disabled}; writes=${writes}; error visible=${shown}, aria-invalid=${invalid}, error linked=${linked}, help linked=${helpLinked}`);
        if (!passed) process.exitCode = 1;

        await field.fill("12.5");
        assert(await save.isEnabled(), "a valid decimal enables Save");
        assert.notEqual(await field.getAttribute("aria-invalid"), "true", "a valid edit clears aria-invalid");
        assert(await error.isHidden(), "a valid edit clears the error");
        assert.equal(await field.getAttribute("aria-describedby"), await form.getByText(helpText).getAttribute("id"));
      }
      await field.fill(initial);
      assert(await save.isDisabled(), "reverting to the saved rate disables Save");
      await page.waitForLoadState("networkidle");
      console.log(`PASS ${width}px 12.5 enables Save and clears feedback; reverting disables Save`);
      console.log(`REQUESTS ${width}px: Settings load ${initialApiCount} API requests (${initialOpsReads} ops-config GET); edits and blocked submits ${apiRequests.length - initialApiCount} API requests`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
