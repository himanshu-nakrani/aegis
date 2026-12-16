// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/guardrails-blank-sample.mjs
// FRONTEND_ORIGIN and API_ORIGIN default to localhost:3000 and localhost:8000.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const policiesUrl = new URL("/api/guardrail-policies", api).href;
const screenshotDir = process.env.SCREENSHOT_DIR;
const draft = "This draft should not survive loading a blank sample.";
const templateName = "PII shield (strict)";

async function request(url, options) {
  const response = await fetch(url, options);
  assert(response.ok, `${options?.method ?? "GET"} ${url}: ${response.status}`);
  return response.status === 204 ? undefined : response.json();
}

async function capture(page, input, name) {
  if (!screenshotDir) return;
  await input.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), animations: "disabled" });
}

async function run(browser, width, height) {
  const suffix = randomUUID().slice(0, 8);
  const blankName = `Blank sample (${suffix})`;
  const missingName = `No sample (${suffix})`;
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  try {
    await request(policiesUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: missingName, rules_json: { guardrail_type: "rules" } }),
    });

    await page.goto(`${frontend}/guardrails`);
    const input = page.getByLabel("Input", { exact: true });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const load = (name) => page.getByRole("listitem").filter({
      has: page.getByText(name, { exact: true }),
    }).getByRole("button", { name: "Load", exact: true }).click();

    await input.fill(draft);
    await load(templateName);
    const templateToast = page.getByText(`Loaded "${templateName}" into the playground`, { exact: true });
    await templateToast.waitFor();
    assert.equal(await input.inputValue(), draft, "a built-in template should preserve Input");
    console.log(`PASS ${width}px: built-in template preserves Input`);
    if (screenshotDir) await templateToast.waitFor({ state: "hidden" });
    await capture(page, input, `template-${width}`);

    await load(missingName);
    await page.getByText(`Loaded "${missingName}"`, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), draft, "a saved policy without a sample should preserve Input");
    console.log(`PASS ${width}px: saved policy without a sample preserves Input`);

    await input.fill("");
    await button("Save policy").click();
    await page.getByLabel("Policy name").fill(blankName);
    const [saved] = await Promise.all([
      page.waitForResponse((response) =>
        response.url() === policiesUrl && response.request().method() === "POST"),
      button("Save current policy").click(),
    ]);
    assert.equal(saved.status(), 201);
    const stored = (await request(policiesUrl)).find(({ name }) => name === blankName);
    assert.equal(stored?.rules_json.sample, "", "the API should store the cleared Input as an empty string");
    console.log(`PASS ${width}px: saving blank Input persists sample: ""`);

    await input.fill(draft);
    await load(blankName);
    await page.getByText(`Loaded "${blankName}"`, { exact: true }).waitFor();
    await capture(page, input, `blank-${width}`);
    const loadedSample = await input.inputValue();
    assert.equal(loadedSample, "", `loading a saved blank sample should clear Input (got ${JSON.stringify(loadedSample)})`);
    console.log(`PASS ${width}px: loading a saved blank sample clears Input`);
  } finally {
    try {
      await page.close();
    } finally {
      const fixtures = (await request(policiesUrl)).filter(({ name }) => [blankName, missingName].includes(name));
      await Promise.all(fixtures.map(({ id }) => request(`${policiesUrl}/${id}`, { method: "DELETE" })));
    }
  }
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await run(browser, width, height);
    } catch (error) {
      console.error(`FAIL ${width}px: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
