// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-number-fields.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = new URL("/api/knowledge", process.env.API_ORIGIN ?? "http://localhost:8000").href;
const screenshotDir = process.env.SCREENSHOT_DIR;
const libraryName = "Knowledge number fields";
const fields = [
  ["Chunk size", "chunk_size", "1000", "199", /whole number from 200 to 4000/],
  ["Overlap", "chunk_overlap", "0", "1000", /whole number from 0 .*chunk size/],
  ["Top results", "top_k", "8", "0", /whole number from 1 to 20\./],
  ["RRF k", "rrf_k", "80", "201", /whole number from 1 to 200/],
  ["Rerank candidates", "rerank_candidates", "25", "51", /whole number from 1 to 50/],
];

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
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };
    let libraryUrl;
    try {
      const created = await fetch(libraries, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: libraryName, settings: { reranker: "llm" } }),
      });
      assert.equal(created.status, 201, "create library");
      libraryUrl = `${libraries}/${(await created.json()).id}`;
      const patch = (request) => request.url() === libraryUrl && request.method() === "PATCH";
      const requests = [];
      page.on("request", (request) => { if (patch(request)) requests.push(request.postDataJSON()); });
      const field = (label) => page.getByRole("spinbutton", { name: label, exact: true });
      const save = page.getByRole("button", { name: "Save settings", exact: true });
      const advanced = page.getByText("Advanced retrieval settings", { exact: true });
      const topHint = fields[2][4];

      async function openSettings() {
        await page.getByRole("navigation", { name: "Knowledge libraries" })
          .getByRole("button", { name: new RegExp(`^${libraryName}`) }).click();
        await page.getByRole("heading", { name: libraryName, exact: true }).waitFor();
        await page.getByText("Library settings", { exact: true }).click();
        await save.waitFor();
      }

      async function clear(input) {
        await input.press("ControlOrMeta+a");
        await input.press("Backspace");
      }

      async function checkInvalid(label, hint, scenario) {
        check(await save.isDisabled(), `${label} ${scenario}: Save enabled`);
        check(await page.getByText(hint).isVisible(), `${label} ${scenario}: missing visible range hint`);
      }

      async function select(id, option) {
        await page.locator(id).click();
        await page.getByRole("option", { name: option, exact: true }).click();
      }

      async function screenshot(name) {
        if (!screenshotDir) return;
        await field("Top results").evaluate((input) => input.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshotDir, `${name}-${width}.png`), animations: "disabled" });
      }

      await page.goto(`${frontend}/knowledge`);
      await openSettings();
      for (const [index, [label, , value, , hint]] of fields.entries()) {
        if (index === 3) {
          await screenshot("retyped");
          await advanced.click();
        }
        const input = field(label);
        await clear(input);
        const blank = await input.inputValue();
        check(blank === "", `${label}: clear yielded ${JSON.stringify(blank)}`);
        await checkInvalid(label, hint, "blank");
        await input.pressSequentially(value);
        const retyped = await input.inputValue();
        check(retyped === value, `${label}: retype yielded ${JSON.stringify(retyped)} instead of "${value}"`);
      }

      for (const [label, , value, invalid, hint] of fields) {
        await field(label).fill(invalid);
        await checkInvalid(label, hint, `=${invalid}`);
        await field(label).fill(value);
      }
      await field("Top results").fill("2.5");
      await checkInvalid("Top results", topHint, "=2.5");
      await field("Top results").fill("8");

      // The API validates these settings even when their feature is off.
      for (const [label, value, hint, trigger, off, on] of [
        ["RRF k", "80", fields[3][4], "#kb-method", "BM25", "Hybrid (RRF)"],
        ["Rerank candidates", "25", fields[4][4], "#kb-rerank", "None", "LLM rerank"],
      ]) {
        const input = field(label);
        await clear(input);
        await select(trigger, off);
        await checkInvalid(label, hint, "blank with feature off");
        await select(trigger, on);
        await input.fill(value);
      }

      await advanced.click();
      const top = field("Top results");
      await clear(top);
      if (await save.isEnabled()) {
        const [response] = await Promise.all([
          page.waitForResponse((candidate) => patch(candidate.request())),
          save.click(),
        ]);
        const { detail } = await response.json();
        if (typeof detail === "string") await page.getByText(detail, { exact: true }).waitFor();
        failures.push(`clear + Save sent top_k=${requests.at(-1).settings.top_k}; HTTP ${response.status()} ${detail}`);
      } else {
        await save.evaluate((button) => button.click());
        assert.equal(requests.length, 0, "invalid edits must not PATCH");
      }
      await screenshot("cleared");
      await top.fill("8");

      const [saved] = await Promise.all([
        page.waitForResponse((response) => patch(response.request())),
        save.click(),
      ]);
      assert.equal(saved.status(), 200);
      const stored = (await saved.json()).settings;
      await page.reload();
      await openSettings();
      await advanced.click();
      for (const [label, key, value] of fields) {
        assert.equal(requests.at(-1).settings[key], Number(value), `PATCH ${label}`);
        assert.equal(stored[key], Number(value), `response ${label}`);
        assert.equal(await field(label).inputValue(), value, `reload ${label}`);
      }
      console.log(`PASS ${width}×${height}: all five valid edits, including explicit zero overlap, PATCH 200 and persist after reload`);
      if (failures.length) {
        console.error(`FAIL ${width}×${height}:\n  ${failures.join("\n  ")}`);
        process.exitCode = 1;
      } else {
        console.log(`PASS ${width}×${height}: all five clear and retype; blank, out-of-range, and fractional edits show inline hints and block Save`);
      }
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
