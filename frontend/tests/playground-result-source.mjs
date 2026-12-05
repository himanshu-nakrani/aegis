// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/playground-result-source.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const inlineTemplate = "Summarize the customer feedback in two sentences.";
const savedTemplate = "Write a short product update for the release notes.";
const runUrl = api + "/api/playground/run";
if (screenshots) await mkdir(screenshots, { recursive: true });

async function checkWidth(browser, width, { id: promptId, name: promptName }) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 1300 : 1100 },
    reducedMotion: "reduce",
    hasTouch: width === 390,
  });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(frontend + "/playground");
    const source = page.getByLabel("Prompt source");
    const outputs = page.getByRole("region", { name: "Outputs" });
    const rendered = outputs.getByText("Rendered template", { exact: true });
    const sourceLabel = outputs.getByText(/^Ran with (inline template|saved prompt )/);
    const inlineLabel = outputs.getByText("Ran with inline template · prompt selection has changed", { exact: true });
    const savedLabel = outputs.getByText(
      `Ran with saved prompt ${promptName} (v1) · prompt selection has changed`,
      { exact: true },
    );
    const run = page.getByRole("button", { name: "Run", exact: true });

    async function select(trigger, name) {
      await trigger.click();
      await page.getByRole("option", { name, exact: true }).click();
    }

    async function result(expectedTemplate, switchSource) {
      const finished = page.waitForResponse(response =>
        response.url() === runUrl && response.request().method() === "POST"
      );
      if (switchSource) {
        // Deliver the real response only after the editor has switched sources.
        let releaseResponse;
        const hold = new Promise(resolve => { releaseResponse = resolve; });
        await page.route(runUrl, async route => {
          const response = await route.fetch();
          await hold;
          await route.fulfill({ response });
        }, { times: 1 });
        const started = page.waitForRequest(request =>
          request.url() === runUrl && request.method() === "POST"
        );
        try {
          await run.click();
          await started;
          await select(source, switchSource);
          assert.equal(await source.innerText(), switchSource);
          assert(await page.getByRole("button", { name: "Running…" }).isDisabled());
        } finally {
          releaseResponse();
        }
      } else {
        await run.click();
      }
      const response = await finished;
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).rendered_template, expectedTemplate);
      await rendered.click();
      await outputs.getByText(expectedTemplate, { exact: true }).waitFor();
    }

    async function screenshot(state) {
      if (!screenshots) return;
      // On phones, a full-height viewport keeps both Prompt and Outputs in view.
      await page.evaluate(() => window.scrollTo(0, 0));
      const history = await page.getByRole("region", { name: "Recent runs" }).boundingBox();
      const height = Math.min(page.viewportSize().height, Math.floor(history.y));
      await page.screenshot({
        path: join(screenshots, `${state}-${width}.png`),
        animations: "disabled",
        clip: { x: 0, y: 0, width, height },
      });
    }

    await page.getByLabel("Template", { exact: true }).fill(inlineTemplate);
    await select(page.getByLabel("Provider"), "OpenAI");
    await result(inlineTemplate);
    assert.equal(await sourceLabel.count(), 0);
    await screenshot("no-switch");

    await result(inlineTemplate, `${promptName} (v1)`);
    const inlineLabeled = await inlineLabel.isVisible();
    await screenshot("late-inline");

    await result(savedTemplate, "Inline template");
    const savedLabeled = await savedLabel.isVisible();

    await page.route(api + `/api/prompts/${promptId}`, route => route.fulfill({
      status: 403,
      headers: { "access-control-allow-origin": frontend },
      json: { detail: "Prompt details unavailable" },
    }));
    // Expire the prompt detail's 30-second freshness window before reselecting it.
    await page.clock.setFixedTime(new Date(Date.now() + 31_000));
    await select(source, `${promptName} (v1)`);
    await page.getByText("Couldn't load the selected prompt", { exact: true }).waitFor();
    await outputs.getByText(savedTemplate, { exact: true }).waitFor();
    const savedMislabeled = await sourceLabel.isVisible();
    console.log(
      `${width}px: real HTTP 200 for all runs; output retained after both switches; ` +
      `same-source label absent; late inline label ${inlineLabeled ? "visible" : "missing"}; ` +
      `late saved label ${savedLabeled ? "visible" : "missing"}; ` +
      `same-source label on prompt detail failure ${savedMislabeled ? "visible" : "absent"}`
    );
    assert(inlineLabeled && savedLabeled, "Late results should name the submitted prompt source");
    assert(!savedMislabeled, "Unknown version should not label a same-source result");
  } finally {
    await page.close();
  }
}

const promptName = process.env.SCREENSHOT_DIR ? "Release notes" : `Release notes ${randomUUID()}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const created = await fetch(api + "/api/prompts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: promptName, template: savedTemplate }),
  });
  assert.equal(created.status, 201);
  const prompt = await created.json();
  try {
    for (const width of [1440, 390]) {
      try {
        await checkWidth(browser, width, prompt);
      } catch (error) {
        console.error(`FAIL ${width}px: ${error}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await fetch(api + `/api/prompts/${prompt.id}`, { method: "DELETE" });
  }
} finally {
  await browser.close();
}
