// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompt-create-pending-edits.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = new URL("/api/prompts", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const isPromptsUrl = (url) => url.pathname === promptsUrl.pathname;
const isCreate = (request) => request.method() === "POST" && isPromptsUrl(new URL(request.url()));

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const label = `${width}×${height}`;
    const suffix = randomUUID().slice(0, 8);
    const submitted = {
      name: `Billing triage ${suffix}`,
      template: "Classify weekly billing incidents by urgency.",
    };
    const promptIds = [];
    const editor = page.locator("#prompt-editor");
    const name = editor.getByRole("textbox", { name: "Name", exact: true });
    const template = editor.getByRole("textbox", { name: "Template", exact: true });
    const submit = editor.getByRole("button", { name: "Create prompt", exact: true });
    const creating = editor.getByRole("button", { name: "Creating…", exact: true });
    let release;
    const released = new Promise((resolve) => { release = resolve; });

    async function capture(state) {
      if (!screenshotDir) return;
      await editor.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(screenshotDir, `${width}-${state}.png`), animations: "disabled" });
    }

    try {
      const seed = await fetch(promptsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: `Existing prompt ${suffix}`, template: "Summarize a support request." }),
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(seed.status, 201, "create registry fixture");
      promptIds.push((await seed.json()).id);

      let finishFetch;
      const fetched = new Promise((resolve) => { finishFetch = resolve; });
      await page.route(isPromptsUrl, async (route) => {
        if (!isCreate(route.request())) {
          await route.continue();
          return;
        }
        try {
          const response = await route.fetch({ timeout: 15_000 });
          if (response.status() === 201) promptIds.push((await response.json()).id);
          finishFetch({ status: response.status(), payload: route.request().postDataJSON() });
          await released;
          await route.fulfill({ response });
        } catch (error) {
          finishFetch({ error });
          await route.abort();
        }
      });

      await page.goto(`${frontend}/prompts`);
      const registry = page.getByRole("complementary", { name: "Registry" });
      await registry.getByRole("button", { name: "New prompt", exact: true }).click();
      await capture("idle");
      await name.fill(submitted.name);
      await template.fill(submitted.template);
      const [held] = await Promise.all([
        fetched,
        page.waitForRequest(isCreate, { timeout: 15_000 }),
        submit.click(),
      ]);
      if (held.error) throw held.error;
      assert.equal(held.status, 201);
      assert.deepEqual(held.payload, submitted);

      const readOnly = {
        name: await name.evaluate((element) => element.readOnly),
        template: await template.evaluate((element) => element.readOnly),
      };
      const showsCreating = await creating.isVisible() && await creating.isDisabled();
      await name.press("End");
      await name.pressSequentially(" revised");
      const edit = " and include the affected account";
      await template.press("Control+End");
      await template.pressSequentially(edit);
      const pending = { name: await name.inputValue(), template: await template.inputValue() };
      await template.blur();
      await capture("pending");

      const delivered = page.waitForResponse((response) => isCreate(response.request()));
      release();
      assert.equal((await delivered).status(), 201);
      await editor.getByText("Current version · v1", { exact: true }).waitFor();
      const saved = {
        name: await editor.getByRole("heading", { level: 2 }).textContent(),
        template: await template.inputValue(),
      };
      await page.getByText(`Prompt "${submitted.name}" created`, { exact: true }).waitFor({ state: "hidden" });
      await capture("resolved");

      await template.press("Control+End");
      await template.pressSequentially(edit);
      assert.equal(await template.inputValue(), saved.template + edit, "the v1 editor accepts the same edit");
      assert.deepEqual(saved, pending, "HTTP 201 silently discarded input accepted while create was pending");
      assert.deepEqual(pending, submitted, "both submitted fields should reject keystrokes while pending");
      assert.deepEqual(readOnly, { name: true, template: true });
      assert(showsCreating, "pending submit should be disabled and labeled Creating…");
      console.log(`PASS ${label}: real HTTP 201 held; both fields reject edits, Creating… is disabled, and v1 opens with the submitted text`);
    } catch (error) {
      console.error(`FAIL ${label}:`, error);
      process.exitCode = 1;
    } finally {
      release();
      try {
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      } finally {
        for (const id of promptIds) {
          try {
            const deleted = await fetch(`${promptsUrl.href}/${id}`, {
              method: "DELETE",
              signal: AbortSignal.timeout(15_000),
            });
            assert.equal(deleted.status, 204);
          } catch (error) {
            console.error(`FAIL ${label} cleanup prompt ${id}:`, error);
            process.exitCode = 1;
          }
        }
      }
    }
  }
} finally {
  await browser.close();
}
