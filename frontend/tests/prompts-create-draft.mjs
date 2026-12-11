// Run against a production frontend and an empty, disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompts-create-draft.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/prompts`;
const screenshotDir = process.env.SCREENSHOT_DIR;

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const label = `${width}×${height}`;
    const suffix = randomUUID().slice(0, 8);
    const savedName = `Support triage ${suffix}`;
    const savedTemplate = "Classify the incoming support request.";
    const draft = "Route billing questions to the payments team.\nFlag anything urgent for a human.";
    const delayedName = `Release notes ${suffix}`;
    const delayedTemplate = "Summarize the changes in this release.";
    const promptIds = [];
    const editor = page.locator("#prompt-editor");
    const registry = page.getByRole("complementary", { name: "Registry" });
    const row = (name) => registry.getByRole("button", { name: new RegExp(`^${name} `) });
    const newPrompt = registry.getByRole("button", { name: "New prompt", exact: true });
    const nameInput = editor.getByLabel("Name", { exact: true });
    const template = editor.getByLabel("Template", { exact: true });
    const submit = editor.getByRole("button", { name: "Create prompt", exact: true });
    const waitForCreate = () => page.waitForResponse((response) =>
      response.url() === promptsUrl && response.request().method() === "POST");
    const successToast = (name) => page.getByText(`Prompt "${name}" created`, { exact: true });

    async function createFromForm(name, text) {
      await nameInput.fill(name);
      await template.fill(text);
      const [response] = await Promise.all([waitForCreate(), submit.click()]);
      assert.equal(response.status(), 201);
      promptIds.push((await response.json()).id);
      await editor.getByRole("heading", { name, exact: true }).waitFor();
      assert.equal(await row(name).getAttribute("aria-pressed"), "true");
      assert.equal(await template.inputValue(), text);
    }

    async function capture(state) {
      if (!screenshotDir) return;
      await editor.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(screenshotDir, `${width}-${state}.png`), animations: "disabled" });
    }

    try {
      await page.goto(`${frontend}/prompts`);
      await editor.getByRole("heading", { name: "Create your first prompt" }).waitFor();
      await createFromForm(savedName, savedTemplate);
      console.log(`PASS ${label} empty registry: first create → HTTP 201 and opens its editor`);
      await successToast(savedName).waitFor({ state: "hidden" });

      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let markIntercepted;
      const intercepted = new Promise((resolve) => { markIntercepted = resolve; });
      const holdCreate = async (route) => {
        if (route.request().method() === "POST") {
          markIntercepted(route.request().postDataJSON());
          await held;
        }
        await route.continue();
      };
      await page.route(promptsUrl, holdCreate);
      await newPrompt.click();
      await nameInput.fill(delayedName);
      await template.fill(delayedTemplate);
      await submit.click();
      try {
        assert.deepEqual(await intercepted, { name: delayedName, template: delayedTemplate });
        await row(savedName).click();
        await editor.getByRole("heading", { name: savedName, exact: true }).waitFor();
        await template.fill(draft);
        await template.blur();
        assert.equal(await template.inputValue(), draft);
        await capture("pending");
        const pendingResponse = waitForCreate();
        release();
        const response = await pendingResponse;
        assert.equal(response.status(), 201);
        const delayed = await response.json();
        promptIds.push(delayed.id);
        assert.equal(delayed.name, delayedName);
        assert.equal(delayed.versions[0].template, delayedTemplate);
      } finally {
        release();
        await page.unroute(promptsUrl, holdCreate);
      }

      await successToast(delayedName).waitFor();
      await row(delayedName).waitFor();
      await successToast(delayedName).waitFor({ state: "hidden" });
      await capture("resolved");
      const stayedOnSaved = (await row(savedName).getAttribute("aria-pressed")) === "true";
      const resolvedTemplate = await template.inputValue();
      if (stayedOnSaved && resolvedTemplate === draft) {
        console.log(`PASS ${label} delayed create: HTTP 201 adds B without changing A or its unsaved Template`);
      } else {
        await row(savedName).click();
        await editor.getByRole("heading", { name: savedName, exact: true }).waitFor();
        console.error(`FAIL ${label} delayed create: stayed on A=${stayedOnSaved}; Template after HTTP 201=${JSON.stringify(resolvedTemplate)}; reselecting A shows ${JSON.stringify(await template.inputValue())}`);
        process.exitCode = 1;
      }

      await template.fill(draft);
      await newPrompt.click();
      const normalName = `Handoff summary ${suffix}`;
      await createFromForm(normalName, "Summarize the handoff and list open questions.");
      console.log(`PASS ${label} normal create: HTTP 201 selects the new prompt and shows its own Template`);
      await successToast(normalName).waitFor({ state: "hidden" });

      await newPrompt.click();
      await nameInput.fill(savedName);
      await template.fill(delayedTemplate);
      const [rejected] = await Promise.all([waitForCreate(), submit.click()]);
      assert.equal(rejected.status(), 400);
      const { detail } = await rejected.json();
      await page.getByText(detail, { exact: true }).waitFor();
      assert.equal(await nameInput.inputValue(), savedName);
      assert.equal(await template.inputValue(), delayedTemplate);
      console.log(`PASS ${label} create error: HTTP 400 leaves both fields in the form`);
    } finally {
      await page.close();
      for (const id of promptIds) {
        assert.equal((await fetch(`${promptsUrl}/${id}`, { method: "DELETE" })).status, 204);
      }
    }
  }
} finally {
  await browser.close();
}
