// Run against a production frontend and a disposable, unauthenticated local API without model credentials.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/playground-pending-history-pick.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_PREFIX (parent directory must exist).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const fixtureId = randomUUID();
const savedTemplate = `Summarize last week's customer feedback. [${fixtureId}]`;
const isRun = (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/playground/run";

async function checkViewport(browser, viewport, fixture) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  const submittedTemplate = `Draft three ${viewport.width === 1440 ? "interview" : "onboarding"} questions. [${fixtureId}]`;
  const normalTemplate = `Write a short update for the release notes. [${fixtureId}/${viewport.width}]`;
  let releaseResponse;
  const hold = new Promise((resolve) => { releaseResponse = resolve; });
  try {
    await page.clock.setFixedTime(new Date(Date.parse(fixture.created_at) + 30_000));
    await page.goto(`${frontend}/playground`);
    const history = page.getByRole("region", { name: "Recent runs" });
    const outputs = page.getByRole("region", { name: "Outputs" });
    const picked = history.getByRole("button").filter({ hasText: savedTemplate });
    const added = history.getByRole("button").filter({ hasText: submittedTemplate });
    const run = page.getByRole("button", { name: "Run", exact: true });
    const template = page.getByLabel("Template", { exact: true });
    const rendered = outputs.locator("pre").first();
    await picked.waitFor();
    if (screenshotPrefix) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${screenshotPrefix}-initial-${viewport.width}.png`, animations: "disabled" });
    }
    await page.getByLabel("Provider").click();
    await page.getByRole("option", { name: "OpenAI", exact: true }).click();
    await page.route((url) => url.pathname === "/api/playground/run", async (route) => {
      if (!isRun(route.request())) return route.continue();
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    });

    await template.fill(submittedTemplate);
    assert.equal(await added.count(), 0, "The new comparison is not yet in Recent runs");
    const delivered = page.waitForResponse((response) => isRun(response.request()));
    await run.click();
    await page.getByRole("button", { name: "Running…" }).waitFor();
    await picked.click();
    await outputs.getByText("Rendered template", { exact: true }).click();
    assert.equal(await picked.getAttribute("aria-pressed"), "true", "History pick is pressed before release");
    assert.equal(await rendered.innerText(), savedTemplate, "Outputs shows the pick before release");

    releaseResponse();
    const response = await delivered;
    assert.equal(response.status(), 200);
    const saved = await response.json();
    assert(saved.id, "The real API persisted the new comparison");
    assert.equal(saved.rendered_template, submittedTemplate);
    await added.waitFor();

    const pressed = await picked.getAttribute("aria-pressed");
    const visibleTemplate = await rendered.innerText();
    console.log(`${viewport.width}×${viewport.height}: POST 200; Recent runs refreshed; older row pressed=${pressed}; Outputs: ${visibleTemplate}`);
    if (screenshotPrefix) {
      await page.evaluate(() => document.fonts.ready);
      await outputs.evaluate((section) => section.scrollIntoView({ block: "start", behavior: "instant" }));
      await page.screenshot({ path: `${screenshotPrefix}-${viewport.width}.png`, animations: "disabled" });
      if (viewport.width === 1440) {
        await picked.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${screenshotPrefix}-history-${viewport.width}.png`, animations: "disabled" });
      }
    }

    await template.fill(normalTemplate);
    const normal = page.waitForResponse((response) => isRun(response.request()));
    await run.click();
    assert.equal((await normal).status(), 200);
    await outputs.getByText("Rendered template", { exact: true }).click();
    assert.equal(await rendered.innerText(), normalTemplate, "A run without an intervening history pick shows its result");
    assert.equal(await history.getByRole("button", { pressed: true }).count(), 0);
    console.log(`${viewport.width}×${viewport.height}: normal Run → new output and no pressed history row`);

    assert.deepEqual({ pressed, visibleTemplate }, { pressed: "true", visibleTemplate: savedTemplate },
      "A pending result must not replace the explicit history pick");
  } finally {
    releaseResponse();
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const response = await fetch(`${api}/api/playground/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ template: savedTemplate, models: [{ provider: "openai", model: "gpt-4o-mini" }] }),
  });
  assert.equal(response.status, 200, "Seed the existing comparison through the real API");
  const fixture = await response.json();
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport, fixture);
    } catch (error) {
      console.error(`FAIL ${viewport.width}×${viewport.height}: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
