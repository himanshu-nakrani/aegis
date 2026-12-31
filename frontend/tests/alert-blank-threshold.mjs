// Run against a production frontend and disposable local API with no alert rules:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-blank-threshold.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alertsUrl = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;

async function listRules() {
  const response = await fetch(alertsUrl);
  assert.equal(response.status, 200, "list alert rules");
  return response.json();
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height, label, metric] of [
    [1440, 900, "Failure rate", "failure_rate"],
    [390, 844, "Cost (USD)", "cost_usd"],
  ]) {
    assert.deepEqual(await listRules(), [], "use an API with an empty alert-rule list");
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    const posts = [];
    const isCreate = (request) => request.url() === alertsUrl.href && request.method() === "POST";
    page.on("request", (request) => {
      if (isCreate(request)) posts.push(request.postDataJSON());
    });
    const section = page.locator("#settings-alerts");
    const threshold = section.getByRole("textbox", { name: "Threshold" });
    const add = section.getByRole("button", { name: "Add rule" });
    const row = section.getByText(`${metric} > 0 · 60m`, { exact: true });

    async function openForm() {
      await section.getByText("Create alert rule", { exact: true }).click();
      if (metric !== "failure_rate") {
        await section.getByRole("combobox", { name: "Alert metric" }).click();
        await page.getByRole("option", { name: label, exact: true }).click();
      }
    }

    async function createZero() {
      const [response] = await Promise.all([
        page.waitForResponse((candidate) => isCreate(candidate.request())),
        add.click(),
      ]);
      assert.equal(response.status(), 201);
      const rule = await response.json();
      assert.deepEqual([posts.at(-1).threshold, rule.threshold, rule.metric, rule.operator,
        rule.window_minutes, rule.enabled], [0, 0, metric, "gt", 60, true]);
      await row.waitFor();
      return rule.id;
    }

    async function removeRule(id) {
      const [response] = await Promise.all([
        page.waitForResponse((candidate) =>
          candidate.url() === `${alertsUrl.href}/${id}` &&
          candidate.request().method() === "DELETE"),
        section.getByRole("button", { name: `Delete rule ${metric} > 0 · 60m`, exact: true }).click(),
      ]);
      assert.equal(response.status(), 204, "remove the test's alert rule");
      await row.waitFor({ state: "hidden" });
    }

    await page.goto(`${frontend}/settings`);
    await section.getByText("No alert rules yet", { exact: true }).waitFor();
    await openForm();

    for (const [name, input] of [["blank", ""], ["whitespace", "   "]]) {
      await threshold.fill(input);
      if (screenshotDir && !input) {
        await threshold.blur();
        await section.screenshot({ path: `${screenshotDir}/blank-${width}.png` });
      }
      const before = posts.length;
      if (await add.isEnabled()) {
        const id = await createZero();
        await page.reload();
        await row.waitFor();
        if (screenshotDir && !input) {
          await section.screenshot({ path: `${screenshotDir}/persisted-${width}.png` });
        }
        await openForm();
        await removeRule(id);
        assert.equal(posts.length, before + 1);
        console.error(`${width}px ${label} — ${name}: FAIL (POST threshold: 0, HTTP 201, enabled rule persisted after reload)`);
        process.exitCode = 1;
      } else {
        // Bypass the disabled button to exercise the same guard in onSubmit.
        await section.locator("form").dispatchEvent("submit");
        await page.getByText("Threshold must be a number", { exact: true }).waitFor();
        assert.equal(posts.length, before, `${width}px: ${name} must not POST`);
        assert.deepEqual(await listRules(), []);
        console.log(`${width}px ${label} — ${name}: PASS (disabled; submit guard sent no POST)`);
        await page.reload();
        await section.getByText("No alert rules yet", { exact: true }).waitFor();
        await openForm();
      }
    }

    await threshold.fill("0");
    const id = await createZero();
    try {
      await page.reload();
      await row.waitFor();
      await openForm();
      await threshold.fill("0");
      assert(await add.isDisabled(), `${width}px: an identical explicit zero must be disabled`);
      assert.match(await add.getAttribute("title"), /identical rule already exists/);
      console.log(`${width}px ${label} — explicit zero: PASS (HTTP 201, persisted); duplicate: PASS (disabled)`);
    } finally {
      await removeRule(id);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
