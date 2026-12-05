// With a production frontend and a disposable local API running:
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/guardrail-preset-extras.mjs
// FRONTEND_ORIGIN and API_ORIGIN default to localhost:3000 and localhost:8000.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const policiesUrl = `${api}/api/guardrail-policies`;
const previewUrl = `${api}/api/meta/guardrail-preview`;
const extras = { scope: "tool_call", tool_rule: { max_calls: 2, blocked_tools: ["shell_exec"] } };
const extraRules = ({ scope, tool_rule }) => Object.fromEntries(
  Object.entries({ scope, tool_rule }).filter(([, value]) => value !== undefined)
);

async function request(url, options) {
  const response = await fetch(url, options);
  assert(response.ok, `${options?.method ?? "GET"} ${url}: ${response.status}`);
  return response.status === 204 ? undefined : response.json();
}

async function run(width) {
  const fixtureName = `Tool policy regression ${randomUUID()}`;
  const savedName = `PII preset regression ${randomUUID()}`;
  const failures = [];
  const check = (label, actual, expected) => {
    try {
      assert.deepEqual(actual, expected);
      console.log(`${width}px PASS: ${label} — ${JSON.stringify(actual)}`);
    } catch {
      failures.push(label);
      console.error(`${width}px FAIL: ${label} — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
    }
  };

  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
    await request(policiesUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: fixtureName,
        rules_json: {
          ...extras,
          guardrail_type: "rules",
          mode: "output",
          blocked_keywords: ["spam"],
          sample: "This spam offer is unsafe.",
        },
      }),
    });

    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 900 },
      reducedMotion: "reduce",
      hasTouch: width === 390,
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const loadFixture = page.getByRole("listitem").filter({ hasText: fixtureName })
      .getByRole("button", { name: "Load", exact: true });
    const selectType = async (name) => {
      await page.getByRole("combobox", { name: "Type" }).click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    const matchHeading = page.getByText("Matched in sample", { exact: true });
    const isPost = (target) => (response) =>
      response.url() === target && response.request().method() === "POST";
    const testPolicy = async (type) => {
      const [response] = await Promise.all([page.waitForResponse(isPost(previewUrl)), button("Test").click()]);
      assert(response.ok(), `Preview failed: ${response.status()}`);
      const { rules } = response.request().postDataJSON();
      assert.equal(rules.guardrail_type, type);
      return rules;
    };

    await page.goto(`${frontend}/guardrails`);
    await loadFixture.click();
    check("Load → Test keeps the loaded rules", extraRules(await testPolicy("rules")), extras);
    await matchHeading.waitFor();
    check("Keyword rules still mark the matched word", await page.locator("mark").allTextContents(), ["spam"]);

    await selectType("PII scan");
    check("Load → manually change Type → Test keeps the loaded rules", extraRules(await testPolicy("presidio")), extras);

    await loadFixture.click();
    await page.getByRole("button", { name: /^PII scan/ }).click();
    check("Load → PII scan → Test sends no hidden rules", extraRules(await testPolicy("presidio")), {});
    await matchHeading.waitFor();
    const piiMatches = await page.locator("mark").allTextContents();
    check("PII scan still marks the sample email", piiMatches.includes("user@example.com"), true);
    await button("Save policy").click();
    await page.getByLabel("Policy name").fill(savedName);
    const [saved] = await Promise.all([
      page.waitForResponse(isPost(policiesUrl)),
      button("Save current policy").click(),
    ]);
    assert.equal(saved.status(), 201);
    const stored = (await request(policiesUrl)).find(({ name }) => name === savedName);
    assert.equal(stored?.rules_json.guardrail_type, "presidio");
    check("Saving the PII preset persists no hidden rules", extraRules(stored.rules_json), {});

    // Only the provider-dependent Moderation verdict is stubbed.
    const moderationMessage = "Moderation flagged: toxicity 0.95≥0.70";
    await page.route(previewUrl, (route) => {
      if (route.request().method() !== "POST" ||
          route.request().postDataJSON()?.rules?.guardrail_type !== "moderation") {
        return route.continue();
      }
      return route.fulfill({
        headers: { "Access-Control-Allow-Origin": frontend },
        json: { passed: false, message: moderationMessage, severity: "error", would_block: true },
      });
    });
    await page.getByRole("button", { name: /^Keyword block/ }).click();
    await selectType("Moderation");
    await testPolicy("moderation");
    const verdict = page.getByText(moderationMessage, { exact: true });
    await verdict.waitFor();
    check("Moderation verdict shows no stale keyword highlight", await matchHeading.count(), 0);
    if (process.env.SCREENSHOT_PREFIX) {
      await verdict.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${process.env.SCREENSHOT_PREFIX}-${width}.png`, animations: "disabled" });
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      const fixtures = (await request(policiesUrl)).filter(({ name }) => name === fixtureName || name === savedName);
      await Promise.all(fixtures.map(({ id }) => request(`${policiesUrl}/${id}`, { method: "DELETE" })));
    }
  }
  return failures;
}

for (const width of [1440, 390]) {
  try {
    if ((await run(width)).length) process.exitCode = 1;
  } catch (error) {
    console.error(`${width}px ERROR:`, error);
    process.exitCode = 1;
  }
}
