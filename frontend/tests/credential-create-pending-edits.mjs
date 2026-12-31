// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/credential-create-pending-edits.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const credentialsUrl = new URL("/api/credentials", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const isCredentialsUrl = (url) => url.pathname === credentialsUrl.pathname;
const isCreate = (request) => request.method() === "POST" && isCredentialsUrl(new URL(request.url()));

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    const label = `${width}×${height}`;
    const submitted = {
      name: `Slack alerts ${randomUUID().slice(0, 8)}`,
      type: "slack",
      config: { webhook_url: "https://example.invalid/disposable-webhook" },
    };
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    const type = page.getByRole("combobox", { name: "Type", exact: true });
    const webhook = page.getByLabel(/^Webhook URL/);
    const add = page.getByRole("button", { name: "Add credential", exact: true });
    const submit = page.getByRole("button", { name: "Save credential", exact: true });
    const saving = page.getByRole("button", { name: "Saving…", exact: true });
    const credentialIds = [];
    let release;
    const released = new Promise((resolve) => { release = resolve; });

    async function capture(state) {
      if (!screenshotDir) return;
      await page.mouse.move(0, 0);
      await page.evaluate(async () => {
        window.scrollTo(0, 0);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await page.screenshot({ path: join(screenshotDir, `${width}-${state}.png`), animations: "disabled" });
    }

    try {
      let finishFetch;
      const fetched = new Promise((resolve) => { finishFetch = resolve; });
      await page.route(isCredentialsUrl, async (route) => {
        if (!isCreate(route.request())) {
          await route.continue();
          return;
        }
        try {
          const response = await route.fetch({ timeout: 15_000 });
          const saved = response.ok() ? await response.json() : null;
          if (saved?.id) credentialIds.push(saved.id);
          finishFetch({ status: response.status(), saved, payload: route.request().postDataJSON() });
          await released;
          await route.fulfill({ response });
        } catch (error) {
          finishFetch({ error });
          await route.abort();
        }
      });

      await page.goto(`${frontend}/credentials`);
      await page.getByText("No credentials yet", { exact: true }).waitFor();
      await page.getByText("No MCP servers", { exact: true }).waitFor();
      await capture("idle");
      await add.click();
      await name.fill(submitted.name);
      await webhook.fill(submitted.config.webhook_url);
      const [, held] = await Promise.all([
        submit.click(),
        fetched,
        page.waitForRequest(isCreate, { timeout: 15_000 }),
      ]);
      if (held.error) throw held.error;
      assert.equal(held.status, 200, "real credential create response");
      assert.deepEqual(held.payload, submitted);
      await saving.waitFor();
      const locked = {
        name: await name.evaluate((element) => element.readOnly),
        type: await type.isDisabled(),
        webhook: await webhook.evaluate((element) => element.readOnly),
      };
      const savingDisabled = await saving.isDisabled();
      await webhook.press("End");
      await webhook.pressSequentially("/revised");
      await name.press("End");
      await name.pressSequentially(" revised");
      const pendingName = await name.inputValue();
      const pendingWebhook = await webhook.inputValue();
      await name.blur();
      await capture("pending");

      const delivered = page.waitForResponse((response) => isCreate(response.request()));
      release();
      assert.equal((await delivered).status(), 200);
      await add.waitFor();
      await page.getByText(submitted.name, { exact: true }).waitFor();
      await add.click();
      assert.equal(await name.inputValue(), "", "successful submit clears the draft");
      assert.equal(await webhook.inputValue(), "");
      await name.fill("New draft");
      assert.equal(await name.inputValue(), "New draft", "the next draft is editable");
      assert.equal(await type.isDisabled(), false, "the next draft type is editable");
      await webhook.fill(submitted.config.webhook_url);

      assert.equal(held.saved.name, submitted.name, "the API saves the submitted name");
      assert.equal(held.saved.name, pendingName, "save discarded a name edit accepted while pending");
      assert.equal(pendingWebhook, submitted.config.webhook_url, "pending config should reject keystrokes");
      assert.deepEqual(locked, { name: true, type: true, webhook: true });
      assert(savingDisabled, "Saving… should be disabled");
      console.log(`PASS ${label}: real HTTP 200 held; fields locked, keystrokes rejected, and submitted name saved`);
    } catch (error) {
      console.error(`FAIL ${label}:`, error);
      process.exitCode = 1;
    } finally {
      release();
      try {
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      } finally {
        for (const id of credentialIds) {
          try {
            const deleted = await fetch(`${credentialsUrl.href}/${id}`, {
              method: "DELETE",
              signal: AbortSignal.timeout(15_000),
            });
            assert.equal(deleted.status, 200);
          } catch (error) {
            console.error(`FAIL ${label} cleanup credential ${id}:`, error);
            process.exitCode = 1;
          }
        }
      }
    }
  }
} finally {
  await browser.close();
}
