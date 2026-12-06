// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompt-blank-version.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = new URL("/api/prompts", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const templateError = "Enter a template before publishing.";

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const original = "Summarize the support conversation.";
    const formatted = "  Summarize the support conversation.\n    Include next steps.  \n";
    const name = `Support summary ${randomUUID().slice(0, 8)}`;
    let promptUrl;
    try {
      const created = await fetch(promptsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, template: original }),
      });
      assert.equal(created.status, 201, "create the v1 fixture");
      const { id } = await created.json();
      promptUrl = `${promptsUrl.href}/${id}`;
      const versionUrl = `${promptUrl}/versions`;
      const isPublish = (request) => request.method() === "POST" && request.url() === versionUrl;
      const posts = [];
      page.on("request", (request) => {
        if (isPublish(request)) posts.push(request.postDataJSON().template);
      });

      await page.goto(`${frontend}/prompts`);
      await page.getByRole("complementary", { name: "Registry" })
        .getByRole("button", { name: new RegExp(`^${name}`) }).click();
      const editor = page.locator("#prompt-editor");
      const template = editor.getByRole("textbox", { name: "Template", exact: true });
      const publish = editor.getByRole("button", { name: "Publish version 2", exact: true });
      const error = editor.getByRole("alert").filter({ hasText: templateError });
      const rejection = page.getByText("template is required", { exact: true });
      async function captureEditor() {
        await editor.evaluate((element) => element.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }

      await editor.getByText("Current version · v1", { exact: true }).waitFor();
      assert.equal(await template.inputValue(), original);
      assert(await publish.isEnabled(), "the original nonblank template can be published");

      for (const [label, input] of [
        ["whitespace-only", "   "],
        ["empty", ""],
        ["next line (U+0085)", "\u0085"],
        ["information separators (U+001C–U+001F)", "\u001c\u001d\u001e\u001f"],
      ]) {
        await template.fill(input);
        await template.blur();
        assert.equal(await template.inputValue(), input);
        const before = posts.length;
        const enabled = await publish.isEnabled();
        // The API error toast covers Publish on phones, so capture before clicking there.
        if (screenshotDir && label === "whitespace-only" && width === 390) await captureEditor();
        if (enabled) {
          const [response] = await Promise.all([
            page.waitForResponse((response) => isPublish(response.request())),
            publish.click(),
          ]);
          assert.equal(response.status(), 400);
          assert.deepEqual(await response.json(), { detail: "template is required" });
          await rejection.waitFor();
          assert.deepEqual(posts.slice(before), [input]);
          console.error(`FAIL ${width}px ${label}: enabled Publish sent POST → HTTP 400 (template is required)`);
          process.exitCode = 1;
        } else {
          await error.waitFor();
          assert.equal(await template.getAttribute("aria-invalid"), "true");
          assert.equal(await template.getAttribute("aria-describedby"), await error.getAttribute("id"));
          // Attempt a real pointer click without Playwright's enabled check.
          await publish.click({ force: true });
        }

        const current = await fetch(promptUrl);
        assert.equal(current.status, 200);
        assert.equal((await current.json()).current_version, 1);
        if (!enabled) {
          assert.equal(posts.length, before, "a blank version must not POST");
          console.log(`PASS ${width}px ${label}: disabled Publish, inline error, no POST; still v1`);
        }
        if (screenshotDir && label === "whitespace-only" && width === 1440) await captureEditor();
        if (enabled) {
          await page.mouse.move(0, 0);
          await rejection.waitFor({ state: "hidden" });
        }
      }

      await template.fill(formatted);
      assert(await publish.isEnabled(), "restoring nonblank text re-enables Publish");
      await error.waitFor({ state: "hidden" });
      assert.notEqual(await template.getAttribute("aria-invalid"), "true");
      const before = posts.length;
      const [response] = await Promise.all([
        page.waitForResponse((response) => isPublish(response.request())),
        publish.click(),
      ]);
      assert.equal(response.status(), 201);
      assert.deepEqual(posts.slice(before), [formatted]);
      const version = await response.json();
      assert.equal(version.version, 2);
      assert.equal(version.template, formatted);
      await editor.getByText("Current version · v2", { exact: true }).waitFor();
      assert.equal(await template.inputValue(), formatted);
      console.log(`PASS ${width}px nonblank: POST → HTTP 201; v2 preserved all formatting`);
    } finally {
      await page.close();
      if (promptUrl) assert.equal((await fetch(promptUrl, { method: "DELETE" })).status, 204);
    }
  }
} finally {
  await browser.close();
}
