// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-integer-windows.mjs
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alertsUrl = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const isCreate = (request) => request.url() === alertsUrl.href && request.method() === "POST";

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    const posts = [];
    const created = [];
    let expectedPosts = 0;
    page.on("request", (request) => {
      if (isCreate(request)) posts.push(request.postDataJSON());
    });
    page.on("response", (response) => {
      if (isCreate(response.request()) && response.status() === 201) created.push(response);
    });

    try {
      const section = page.locator("#settings-alerts");
      const form = section.locator("form");
      const threshold = section.getByLabel("Threshold", { exact: true });
      const window = section.getByLabel("Window minutes", { exact: true });
      const baseline = section.getByLabel("Baseline window minutes", { exact: true });
      const add = section.getByRole("button", { name: "Add rule", exact: true });
      const mode = section.getByRole("combobox", { name: "Comparison mode" });
      const advanced = section.getByText("Advanced options", { exact: true });
      const collapsedError = section.getByRole("alert").filter({
        hasText: "Check the baseline window in Advanced options.",
      });

      async function expectFractionBlocked(field, fieldName, value, message, screenshot = false) {
        await field.fill(value);
        const before = posts.length;
        const disabled = await add.isDisabled();
        let status;
        if (disabled) {
          // Click without Playwright waiting for the disabled button to become enabled.
          await add.click({ force: true });
          // Also exercise the guard independently of the disabled button.
          await form.dispatchEvent("submit");
        } else {
          expectedPosts++;
          const [response] = await Promise.all([
            page.waitForResponse((candidate) => isCreate(candidate.request())),
            add.click(),
          ]);
          status = response.status();
          if (status === 422) {
            const { detail: [error] } = await response.json();
            assert.deepEqual([error.type, error.loc], ["int_from_float", ["body", fieldName]]);
            if (screenshotDir && screenshot) {
              await page.getByText(`body.${fieldName}: ${error.msg}`, { exact: true }).waitFor();
            }
          }
        }

        if (screenshotDir && screenshot) {
          await form.evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
        }
        const error = field.locator("..").getByRole("alert").filter({ hasText: message });
        const shown = await error.isVisible();
        const errorId = shown && await error.getAttribute("id");
        const linked = errorId && errorId === (await field.getAttribute("aria-describedby"));
        const blocked = disabled && posts.length === before && linked &&
          (await field.getAttribute("aria-invalid")) === "true";
        const result = status ? `POST HTTP ${status}` : `${posts.length - before} POSTs`;
        console[blocked ? "log" : "error"](
          `${blocked ? "PASS" : "FAIL"} ${width}px ${fieldName}=${value}: ${result}; inline error ${shown ? "shown" : "missing"}`,
        );
        if (!blocked) process.exitCode = 1;
      }

      await page.goto(`${frontend}/settings`);
      await section.getByText("Create alert rule", { exact: true }).click();
      await threshold.fill("0.61");
      await expectFractionBlocked(window, "window_minutes", "10.5",
        "Enter a whole number from 5 to 1440.", true);

      await window.fill("10");
      await advanced.click();
      await mode.click();
      await page.getByRole("option", { name: "Anomaly (vs baseline ×)" }).click();
      await expectFractionBlocked(baseline, "baseline_window_minutes", "360.5",
        "Enter a whole number from 10 to 10080.");
      if (await add.isDisabled()) {
        assert(await collapsedError.isHidden(), "the inline error is enough when Advanced options is open");
        await advanced.click();
        const explained = await baseline.isHidden() && await add.isDisabled() &&
          await collapsedError.isVisible();
        console[explained ? "log" : "error"](
          `${explained ? "PASS" : "FAIL"} ${width}px collapsed Advanced options: baseline error ${explained ? "visible" : "not shown while Add rule is disabled"}`,
        );
        if (!explained) process.exitCode = 1;
        await advanced.click();
        assert(await collapsedError.isHidden(), "hide the summary error when the inline error is visible again");
      }
      await mode.click();
      await page.getByRole("option", { name: "Absolute threshold" }).click();
      assert(await add.isEnabled(), "an inactive baseline window must not block submission");
      await mode.click();
      await page.getByRole("option", { name: "Anomaly (vs baseline ×)" }).click();

      const uniqueThreshold = randomInt(610_000_000, 620_000_000) / 1_000_000_000;
      await threshold.fill(String(uniqueThreshold));
      await baseline.fill("360");
      const [response] = await Promise.all([
        page.waitForResponse((candidate) => isCreate(candidate.request())),
        add.click(),
      ]);
      assert.equal(response.status(), 201);
      const rule = await response.json();
      assert.deepEqual(
        [rule.threshold, rule.window_minutes, rule.comparison, rule.baseline_window_minutes],
        [uniqueThreshold, 10, "baseline", 360],
      );
      await section.getByText(`failure_rate > ${uniqueThreshold}× baseline · 10m / 360m`, { exact: true }).waitFor();
      assert.equal(posts.length, expectedPosts + 1, "guarded submits must not send an alert POST");
      console.log(`PASS ${width}px integer windows with decimal threshold: HTTP 201; rule displayed`);
    } finally {
      try {
        for (const creation of created) {
          const { id } = await creation.json();
          const response = await fetch(`${alertsUrl.href}/${id}`, { method: "DELETE" });
          assert.equal(response.status, 204, "clean up a test-created alert rule");
        }
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
