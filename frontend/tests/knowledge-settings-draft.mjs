// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-settings-draft.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = (process.env.API_ORIGIN ?? "http://localhost:8000") + "/api/knowledge";
const screenshotDir = process.env.SCREENSHOT_DIR;

async function createLibrary(values) {
  const response = await fetch(libraries, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(values),
  });
  assert.equal(response.status, 201);
  return response.json();
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const libraryIds = [];
    try {
      const library = await createLibrary({ name: "Field guide", description: "Saved library description" });
      libraryIds.push(library.id);
      const other = await createLibrary({
        name: "Other library",
        description: "Other library description",
        settings: { top_k: 3 },
      });
      libraryIds.push(other.id);
      await page.goto(`${frontend}/knowledge`);
      const sidebar = page.getByRole("navigation", { name: "Knowledge libraries" });
      const select = (name) => sidebar.getByRole("button", { name: new RegExp(`^${name}`) }).click();
      const heading = (name) => page.getByRole("heading", { name, exact: true });
      const description = page.getByLabel("Description", { exact: true });
      const name = page.getByLabel("Name", { exact: true });
      const topK = page.getByLabel("Top results");
      const showSettings = async () => {
        if (!(await description.isVisible())) await page.getByText("Library settings", { exact: true }).click();
      };
      const matchesResponse = (url, method) =>
        (response) => response.url() === url && response.request().method() === method;

      await select(library.name);
      await heading(library.name).waitFor();
      await showSettings();
      assert.equal(await description.inputValue(), library.description);
      const unsavedDescription = "Unsaved library description";
      await description.fill(unsavedDescription);
      await name.fill("Unsaved library name");
      await topK.fill("9");
      await page.getByLabel("Document text").fill("This library documents recovery procedures for scheduled workflows.");
      // SQLite timestamps have second precision; the source must change updated_at to reproduce on main.
      await delay(1100);
      const added = page.waitForResponse(matchesResponse(`${libraries}/${library.id}/documents`, "POST"));
      const refreshed = page.waitForResponse(matchesResponse(libraries, "GET"));
      await page.getByRole("button", { name: "Add document", exact: true }).click();
      assert.equal((await added).status(), 201);
      const revision = (library.revision_sequence ?? 0) + 1;
      const refreshedLibrary = (await (await refreshed).json()).find(({ id }) => id === library.id);
      assert.equal(refreshedLibrary.revision_sequence, revision);
      assert.notEqual(refreshedLibrary.updated_at, library.updated_at);
      assert.equal(refreshedLibrary.description, library.description);
      await page.getByText(new RegExp(`revision ${revision} · shared across workflows`)).waitFor();
      await page.getByText("paste.txt", { exact: true }).first().waitFor();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (screenshotDir) {
        await description.evaluate((input) => input.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }
      const actual = [await description.inputValue(), await name.inputValue(), await topK.inputValue()];
      const expected = [unsavedDescription, "Unsaved library name", "9"];
      try {
        assert.deepEqual(actual, expected);
        console.log(`PASS ${width}×${height}: source POST 201, revision ${revision}; description, name, and top results stayed edited`);
      } catch {
        console.error(`FAIL ${width}×${height}: source POST 201, revision ${revision}; expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        process.exitCode = 1;
      }

      await select(other.name);
      await heading(other.name).waitFor();
      await showSettings();
      assert.equal(await description.inputValue(), other.description);
      assert.equal(await name.inputValue(), other.name);
      assert.equal(await topK.inputValue(), "3");
      await select(library.name);
      await heading(library.name).waitFor();
      await showSettings();
      assert.equal(await description.inputValue(), library.description);
      await description.fill("  Saved after editing  ");
      await topK.fill("7");
      await delay(1100);
      const saved = page.waitForResponse(matchesResponse(`${libraries}/${library.id}`, "PATCH"));
      await page.getByRole("button", { name: "Save settings", exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 200);
      const settings = await response.json();
      assert.equal(settings.description, "Saved after editing");
      assert.equal(settings.settings.top_k, 7);
      try {
        await page.waitForFunction(
          () => document.querySelector("#kb-description")?.value === "Saved after editing",
          null,
          { timeout: 3000 },
        );
        console.log(`PASS ${width}×${height}: the form shows the normalized PATCH response`);
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        console.error(`FAIL ${width}×${height}: the form did not show the normalized PATCH response`);
        process.exitCode = 1;
      }
      await page.reload();
      await select(library.name);
      await heading(library.name).waitFor();
      await showSettings();
      assert.equal(await description.inputValue(), "Saved after editing");
      assert.equal(await topK.inputValue(), "7");
      console.log(`PASS ${width}×${height}: switching loads saved settings; PATCH 200 persists through reload`);

      const libraryUrl = `${libraries}/${library.id}`;
      let releaseSave;
      const holdSave = new Promise((resolve) => { releaseSave = resolve; });
      await page.route(libraryUrl, async (route) => {
        await holdSave;
        await route.continue();
      }, { times: 1 });
      await description.fill("  Save while editing  ");
      await topK.fill("8");
      const saveButton = page.getByRole("button", { name: "Save settings", exact: true });
      const requestedSave = page.waitForRequest((request) => request.url() === libraryUrl && request.method() === "PATCH");
      const delayedSave = page.waitForResponse(matchesResponse(libraryUrl, "PATCH"));
      try {
        await saveButton.click();
        await requestedSave;
        await topK.fill("9");
      } finally {
        releaseSave();
      }
      const delayedResponse = await delayedSave;
      assert.equal(delayedResponse.status(), 200);
      const delayedSettings = await delayedResponse.json();
      assert.equal(delayedSettings.description, "Save while editing");
      assert.equal(delayedSettings.settings.top_k, 8);
      await saveButton.waitFor();
      const afterSave = [await description.inputValue(), await topK.inputValue()];
      if (afterSave[0] === delayedSettings.description && afterSave[1] === "9") {
        console.log(`PASS ${width}×${height}: delayed PATCH reconciles the saved description and keeps the newer Top results edit`);
      } else {
        console.error(`FAIL ${width}×${height}: delayed PATCH left description and Top results at ${JSON.stringify(afterSave)}`);
        process.exitCode = 1;
      }
    } finally {
      await page.close();
      await Promise.all(libraryIds.map((id) => fetch(`${libraries}/${id}`, { method: "DELETE" })));
    }
  }
} finally {
  await browser.close();
}
