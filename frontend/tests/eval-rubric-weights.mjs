// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/eval-rubric-weights.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const presets = (process.env.API_ORIGIN ?? "http://localhost:8000") + "/api/eval-presets";
const screenshotDir = process.env.SCREENSHOT_DIR;

function check(viewport, ok, message) {
  console[ok ? "log" : "error"](`${ok ? "PASS" : "FAIL"} ${viewport}: ${message}`);
  if (!ok) process.exitCode = 1;
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const viewport = `${width}×${height}`;
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const ids = [];
    const writes = [];
    const previews = [];
    const isPreview = (url) => url.startsWith(`${presets}/`) && url.endsWith("preview");
    const isWrite = (request) => request.url().startsWith(presets) && !isPreview(request.url()) &&
      ["POST", "PATCH"].includes(request.method());
    page.on("request", (request) => {
      if (isPreview(request.url())) previews.push(request.url());
      else if (isWrite(request)) writes.push(request.postDataJSON());
    });
    page.on("response", async (response) => {
      if (response.url() === presets && response.request().method() === "POST" && response.ok()) {
        ids.push((await response.json()).id);
      }
    });
    try {
      const stored = await fetch(presets, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "rubric_weights_stored",
          label: "Stored negative weight",
          criteria: "Check answer accuracy.",
          score_weights: { faithfulness: 0.3, helpfulness: 0.3, relevance: -3, toxicity: 0.15 },
        }),
      });
      assert.equal(stored.status, 200);
      ids.push((await stored.json()).id);

      await page.goto(`${frontend}/settings`);
      const section = page.locator("#settings-presets");
      const weight = (dim) => section.getByLabel(`${dim} weight`, { exact: true });
      const error = section.getByText("Each weight must be a number from 0 to 1.", { exact: true });
      const add = section.getByRole("button", { name: "Add rubric", exact: true });

      async function attemptSave(button) {
        const before = writes.length;
        const disabled = await button.isDisabled();
        let status;
        if (!disabled) {
          const response = page.waitForResponse((r) => isWrite(r.request()));
          await button.click();
          status = (await response).status();
        }
        return { disabled, status, sent: writes.slice(before) };
      }

      await section.getByLabel("Internal name", { exact: true }).fill("rubric_weights_new");
      await section.getByLabel("Display label", { exact: true }).fill("Weights rubric");
      await section.getByLabel("Criteria", { exact: true }).fill("Check answer accuracy.");
      await section.getByText("Advanced scoring options", { exact: true }).click();

      await weight("relevance").fill("-3");
      if (screenshotDir) {
        await weight("relevance").evaluate((input) => {
          input.blur();
          input.scrollIntoView({ block: "center" });
        });
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }
      let result = await attemptSave(add);
      check(viewport, result.disabled && result.sent.length === 0 && await error.isVisible(),
        `relevance -3: save ${result.disabled ? "blocked" : `sent ${JSON.stringify(result.sent.at(-1)?.score_weights)}`}, inline error ${await error.isVisible() ? "shown" : "missing"}`);

      await section.getByText("Test on a sample", { exact: true }).click();
      await section.getByLabel("Sample output to grade", { exact: true }).fill("Paris is the capital of France.");
      await section.getByRole("button", { name: "Score sample", exact: true }).click();
      await page.waitForTimeout(1000);
      check(viewport, previews.length === 0, `relevance -3: preview ${previews.length ? `sent to ${previews.join(", ")}` : "blocked"}`);

      await page.reload();
      await section.getByLabel("Internal name", { exact: true }).fill("rubric_weights_new");
      await section.getByLabel("Display label", { exact: true }).fill("Weights rubric");
      await section.getByLabel("Criteria", { exact: true }).fill("Check answer accuracy.");
      await section.getByText("Advanced scoring options", { exact: true }).click();

      await weight("helpfulness").fill("");
      const cleared = await weight("helpfulness").inputValue();
      result = await attemptSave(add);
      check(viewport, cleared === "" && result.disabled && result.sent.length === 0,
        `cleared helpfulness shows ${JSON.stringify(cleared)}, save ${result.disabled ? "blocked" : `sent ${JSON.stringify(result.sent.at(-1)?.score_weights)}`}`);

      if (result.disabled) {
        await weight("helpfulness").fill("1.5");
        result = await attemptSave(add);
        check(viewport, result.disabled && result.sent.length === 0, `helpfulness 1.5: save ${result.disabled ? "blocked" : "sent"}`);
      }

      if (await add.isVisible()) {
        await weight("faithfulness").fill("0");
        await weight("helpfulness").fill("1");
        await weight("relevance").fill("0.25");
        result = await attemptSave(add);
        check(viewport, !result.disabled && result.status === 200 && !(await error.isVisible()) && JSON.stringify(result.sent.at(-1)?.score_weights) ===
          JSON.stringify({ faithfulness: 0, helpfulness: 1, relevance: 0.25, toxicity: 0.15 }),
          `edge weights 0 and 1 save (HTTP ${result.status}): ${JSON.stringify(result.sent.at(-1)?.score_weights)}`);
      }

      await section.getByRole("listitem").filter({ hasText: "Stored negative weight" })
        .getByRole("button", { name: "Edit", exact: true }).click();
      const details = section.locator("details").first();
      const summary = await details.locator("summary").innerText();
      result = await attemptSave(section.getByRole("button", { name: "Update rubric", exact: true }));
      check(viewport, result.disabled && result.sent.length === 0 && summary.includes("Check weights"),
        `editing a stored -3 weight: summary ${JSON.stringify(summary.replace(/\s+/g, " "))}, Update ${result.disabled ? "blocked" : "sent"}`);
    } finally {
      try {
        await page.close();
      } finally {
        await Promise.all(ids.map(async (id) => {
          const response = await fetch(`${presets}/${id}`, { method: "DELETE" });
          assert.equal(response.status, 200);
        }));
      }
    }
  }
} finally {
  await browser.close();
}
