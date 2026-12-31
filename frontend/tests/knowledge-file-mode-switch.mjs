// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-file-mode-switch.mjs
// Overrides: FRONTEND_ORIGIN, API_ORIGIN, and SCREENSHOT_DIR (optional).
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
if (screenshots) await mkdir(screenshots, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const width of [1440, 390]) {
    const name = "File picker regression";
    const created = await fetch(`${api}/api/knowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    assert.equal(created.status, 201, "Create disposable Knowledge library");
    const { id } = await created.json();
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      await page.goto(`${frontend}/knowledge`);
      await page.getByRole("button", { name: new RegExp(name) }).click();
      const uploadMode = page.getByRole("button", { name: "Upload file", exact: true });
      const picker = page.getByLabel("File", { exact: true });
      const add = page.getByRole("button", { name: "Add document", exact: true });
      const selectFile = filename => picker.setInputFiles({
        name: filename,
        mimeType: "text/plain",
        buffer: Buffer.from(`Test Knowledge document: ${filename}`),
      });
      const upload = async filename => {
        const response = page.waitForResponse(r =>
          r.url() === `${api}/api/knowledge/${id}/documents/upload` && r.request().method() === "POST"
        );
        await add.click();
        const result = await response;
        assert.equal(result.status(), 201, await result.text());
        await page.getByText(filename, { exact: true }).waitFor();
        return result.status();
      };

      await uploadMode.click();
      await selectFile("before-switch.txt");
      assert(await add.isEnabled(), "Picking a file should enable Add document");
      await page.getByRole("button", { name: "Paste text", exact: true }).click();
      await page.getByLabel("Document text").waitFor();
      await uploadMode.click();

      const count = await picker.evaluate(input => input.files.length);
      const enabled = await add.isEnabled();
      if (screenshots) {
        const sources = page.locator("section").filter({
          has: page.getByRole("heading", { name: "Sources", exact: true }),
        });
        await sources.evaluate(section => section.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshots, `knowledge-file-${width}.png`) });
      }
      const staleStatus = enabled && count === 0 ? await upload("before-switch.txt") : null;
      const synced = enabled === (count > 0);
      console.log(`${synced ? "PASS" : "FAIL"} ${width}px after switching: files=${count}, Add document ${enabled ? "enabled" : "disabled"}${staleStatus ? `, stale upload HTTP ${staleStatus}` : ""}`);
      if (!synced) process.exitCode = 1;

      await selectFile("normal-upload.txt");
      const status = await upload("normal-upload.txt");
      assert.equal(await picker.evaluate(input => input.files.length), 0);
      assert(await add.isDisabled(), "A successful upload should reset Add document");
      console.log(`PASS ${width}px normal upload: HTTP ${status}, document listed, picker empty, Add document disabled`);
    } finally {
      await page.close();
      const deleted = await fetch(`${api}/api/knowledge/${id}`, { method: "DELETE" });
      assert(deleted.ok, "Delete disposable Knowledge library");
    }
  }
} finally {
  await browser.close();
}
