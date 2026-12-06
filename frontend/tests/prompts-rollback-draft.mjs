// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompts-rollback-draft.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const apiOrigin = process.env.API_ORIGIN ?? "http://localhost:8000";
const promptsUrl = `${apiOrigin}/api/prompts`;
const screenshotDir = process.env.SCREENSHOT_DIR;

async function createPrompt(name, template) {
  const response = await fetch(promptsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, template }),
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function publishVersion(promptId, template) {
  const response = await fetch(`${promptsUrl}/${promptId}/versions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ template }),
  });
  assert.equal(response.status, 201);
  return response.json();
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const promptIds = [];
    try {
      const v1Template = "Version 1 template: greet {{user}}";
      const v2Template = "Version 2 template: assist {{user}}";
      const staleDraft = "UNSAVED_STALE_DRAFT_SHOULD_BE_REPLACED";

      const promptA = await createPrompt(`Support triage ${width}`, v1Template);
      promptIds.push(promptA.id);
      await publishVersion(promptA.id, v2Template);

      const promptB = await createPrompt(`Release notes ${width}`, "Release v1 template");
      promptIds.push(promptB.id);

      await page.goto(`${frontend}/prompts`);
      const registry = page.getByRole("complementary", { name: "Registry" });
      const selectPrompt = (name) =>
        registry.getByRole("button", { name: new RegExp(`^${name}`) }).click();
      const templateInput = page.getByLabel("Template", { exact: true });

      await selectPrompt(promptA.name);
      await page.getByText("Current version · v2", { exact: true }).waitFor();
      assert.equal(await templateInput.inputValue(), v2Template);

      await templateInput.fill(staleDraft);
      assert.equal(await templateInput.inputValue(), staleDraft);

      await page.getByText("Version history", { exact: false }).click();
      const restoreButton = page.getByRole("button", { name: "Restore this version", exact: true });
      await restoreButton.waitFor();

      const rollbackResponsePromise = page.waitForResponse(
        (response) =>
          response.url() === `${promptsUrl}/${promptA.id}/versions/1/rollback` &&
          response.request().method() === "POST",
      );
      await restoreButton.click();
      assert.equal((await rollbackResponsePromise).status(), 200);
      await page.getByText("Current version · v1", { exact: true }).waitFor();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );

      if (screenshotDir) {
        await page.locator("#prompt-editor").evaluate((el) => el.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }

      const afterRestoreValue = await templateInput.inputValue();
      try {
        assert.equal(afterRestoreValue, v1Template);
        console.log(
          `PASS ${width}×${height}: rollback POST 200 cleared stale draft and showed v1 template`,
        );
      } catch {
        console.error(
          `FAIL ${width}×${height}: rollback POST 200 left Template stuck on ${JSON.stringify(afterRestoreValue)} instead of ${JSON.stringify(v1Template)}`,
        );
        process.exitCode = 1;
      }

      const publishResponsePromise = page.waitForResponse(
        (response) =>
          response.url() === `${promptsUrl}/${promptA.id}/versions` &&
          response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Publish version 3", exact: true }).click();
      const publishResponse = await publishResponsePromise;
      assert.equal(publishResponse.status(), 201);
      const published = await publishResponse.json();
      try {
        assert.equal(published.template, v1Template);
        console.log(`PASS ${width}×${height}: Publish after rollback saved v1 template`);
      } catch {
        console.error(
          `FAIL ${width}×${height}: Publish after rollback saved ${JSON.stringify(published.template)} instead of ${JSON.stringify(v1Template)}`,
        );
        process.exitCode = 1;
      }

      await page.getByText("Current version · v3", { exact: true }).waitFor();

      // In-flight rollback on Prompt A must not wipe Prompt B's draft or fail to invalidate Prompt A.
      let releaseRollback;
      const rollbackHeld = new Promise((resolve) => {
        releaseRollback = resolve;
      });
      let markRollbackStarted;
      const rollbackStarted = new Promise((resolve) => {
        markRollbackStarted = resolve;
      });
      await page.route(`${promptsUrl}/${promptA.id}/versions/2/rollback`, async (route) => {
        markRollbackStarted();
        await rollbackHeld;
        await route.continue();
      });

      await templateInput.fill("Prompt A draft before delayed rollback");
      const versionHistory = page.locator("details", { hasText: "Version history" });
      if (!(await versionHistory.evaluate((el) => el.open))) {
        await versionHistory.locator("summary").click();
      }
      const v2RestoreButton = versionHistory
        .locator("li", { hasText: "Version 2" })
        .getByRole("button", { name: "Restore this version", exact: true });
      const delayedRollbackResponse = page.waitForResponse(
        (response) =>
          response.url() === `${promptsUrl}/${promptA.id}/versions/2/rollback` &&
          response.request().method() === "POST",
      );
      await v2RestoreButton.click();
      await rollbackStarted;

      await selectPrompt(promptB.name);
      await page.getByText("Current version · v1", { exact: true }).waitFor();
      const promptBDraft = "Prompt B unsaved draft";
      await templateInput.fill(promptBDraft);

      const promptsRefreshed = page.waitForResponse(
        (response) =>
          response.url() === promptsUrl && response.request().method() === "GET",
      );
      releaseRollback();
      assert.equal((await delayedRollbackResponse).status(), 200);
      assert.equal((await promptsRefreshed).status(), 200);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );

      const promptBValueAfterLateRollback = await templateInput.inputValue();
      try {
        assert.equal(promptBValueAfterLateRollback, promptBDraft);
        console.log(
          `PASS ${width}×${height}: delayed rollback on Prompt A kept Prompt B's unsaved draft`,
        );
      } catch {
        console.error(
          `FAIL ${width}×${height}: delayed rollback on Prompt A overwrote Prompt B's draft with ${JSON.stringify(promptBValueAfterLateRollback)}`,
        );
        process.exitCode = 1;
      }

      await selectPrompt(promptA.name);
      try {
        await page.getByText("Current version · v2", { exact: true }).waitFor({ timeout: 3000 });
        assert.equal(await templateInput.inputValue(), v2Template);
        console.log(
          `PASS ${width}×${height}: switching back to Prompt A shows rolled-back v2 template`,
        );
      } catch {
        console.error(
          `FAIL ${width}×${height}: switching back to Prompt A did not show rolled-back v2 template`,
        );
        process.exitCode = 1;
      }
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
      for (const id of promptIds) {
        await fetch(`${promptsUrl}/${id}`, { method: "DELETE" });
      }
    }
  }
} finally {
  await browser.close();
}
