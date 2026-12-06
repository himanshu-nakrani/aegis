// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/trace-filter-validation.mjs
// Set FRONTEND_ORIGIN / API_ORIGIN to target other servers and SCREENSHOT_DIR to capture evidence.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = new URL("/api/observability/spans", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const matchesSearch = (url) => url.origin === api.origin && url.pathname === api.pathname;
const correction = "enter a whole number of 0 or more.";
const minLatencyCorrection = `Min latency: ${correction}`;

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const results = [];
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10000);

    try {
      const requests = [];
      const statuses = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (matchesSearch(url)) requests.push(url.searchParams);
      });
      page.on("response", (response) => {
        if (matchesSearch(new URL(response.url()))) statuses.push(response.status());
      });

      const panel = page.locator("section").filter({
        has: page.getByRole("heading", { name: "Trace search", exact: true }),
      });
      const field = (name) => panel.getByRole("spinbutton", { name, exact: true });
      const minLatency = field("Min latency ms");
      const search = panel.getByRole("button", { name: "Search", exact: true });
      const error = panel.getByText("Trace search failed.", { exact: true });
      const retry = panel.getByRole("button", { name: "Retry", exact: true });
      const alert = panel.getByRole("alert").filter({ hasText: correction });
      const hits = panel.getByText(/^\d+ hits$/);
      const controls = panel.getByRole("spinbutton").or(search);
      const controlPositions = () => controls.evaluateAll((inputs) => inputs.map((input) => {
        const { x, y, width, height } = input.getBoundingClientRect();
        return { x, y, width, height };
      }));
      const screenshot = async (name) => {
        if (!screenshotDir) return;
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(screenshotDir, `${name}-${width}.png`), animations: "disabled" });
      };
      const searchAtZero = async () => {
        const [response] = await Promise.all([
          page.waitForResponse((response) => {
            const url = new URL(response.url());
            return matchesSearch(url) && url.searchParams.get("min_latency_ms") === "0";
          }),
          search.click(),
        ]);
        assert.equal(response.status(), 200);
        const payload = await response.json();
        await hits.waitFor();
        assert.equal(await hits.textContent(), `${payload.total} hits`);
        return payload;
      };

      await page.goto(`${frontend}/observability?view=traces`, { waitUntil: "load" });
      await minLatency.waitFor();
      await page.getByText("Live updates", { exact: true }).waitFor();
      await screenshot("trace-filter-idle");

      await minLatency.fill("0");
      await searchAtZero();
      const beforeInvalid = requests.length;
      const beforeInvalidResponses = statuses.length;
      const originalPositions = await controlPositions();
      await minLatency.fill("-1");
      await search.click();
      await alert.or(error).first().waitFor();
      const invalid = {
        alert: await alert.isVisible(),
        described: await minLatency.evaluate((input, text) => {
          const id = input.getAttribute("aria-describedby");
          return input.getAttribute("aria-invalid") === "true" &&
            !!id && document.getElementById(id)?.textContent === text;
        }, minLatencyCorrection),
        requests: requests.length - beforeInvalid,
        statuses: statuses.slice(beforeInvalidResponses),
        requestError: await error.isVisible(),
        retry: await retry.isVisible(),
      };

      assert.deepEqual(await controlPositions(), originalPositions, "validation should not move the controls");
      await screenshot("trace-filter-validation");

      await minLatency.fill("0");
      assert.equal(await alert.count(), 0, "editing clears the correction");
      const payload = await searchAtZero();
      const validParams = requests.at(-1);
      for (const param of ["max_latency_ms", "min_tokens", "max_tokens"]) {
        assert(!validParams.has(param), `blank ${param} should be omitted`);
      }

      const pass = invalid.alert && invalid.described && invalid.requests === 0 &&
        !invalid.requestError && !invalid.retry;
      results.push({ width, invalid, validStatus: 200, pass });
      if (!pass) continue;

      const before = requests.length;
      await field("Max latency ms").fill("1.5");
      await field("Min tokens").fill("-2");
      await field("Max tokens").fill("2.5");
      await field("Max tokens").press("Enter");
      await alert.first().waitFor();
      assert.equal(await alert.count(), 3, "each invalid field gets its own correction");
      assert.equal(requests.length, before, "invalid draft must not run or invalidate the applied search");
      assert.equal(await hits.textContent(), `${payload.total} hits`, "last results stay applied");

      await panel.getByRole("button", { name: "Clear", exact: true }).click();
      assert.equal(await alert.count(), 0);
      for (const name of ["Min latency ms", "Max latency ms", "Min tokens", "Max tokens"]) {
        assert.equal(await field(name).inputValue(), "", `Clear resets ${name}`);
      }

      await minLatency.press("-");
      assert(await minLatency.evaluate((input) => input.validity.badInput), "incomplete number is not a blank field");
      await search.click();
      await alert.waitFor();
      assert.equal(requests.length, before);

      await minLatency.fill("");
      await field("Max tokens").fill(String(Number.MAX_SAFE_INTEGER + 1));
      await search.click();
      await panel.getByRole("alert").filter({ hasText: "Max tokens: use a smaller whole number." }).waitFor();
      assert.equal(requests.length, before, "an unsafe integer must not send a request");
      console.log(`${width}px: fractional, negative, incomplete and unsafe inputs rejected; Enter and Clear passed`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ frontend, results }));
assert(results.every(({ pass }) => pass), "invalid trace filters reached search or lacked inline correction");
