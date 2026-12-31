// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-import-options.mjs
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
    const name = "Import options regression";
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
      await page.getByRole("heading", { name, exact: true }).waitFor();
      await page.getByText("No documents yet", { exact: true }).waitFor();

      // The Drive callback always rejects, so the page must not offer or mention it.
      assert.equal(await page.getByText(/google drive/i).count(), 0, "Google Drive should not be offered");

      const sourceTypes = page.getByRole("group", { name: "Source type" }).getByRole("button");
      assert.deepEqual(await sourceTypes.allTextContents(), ["Paste text", "Upload file", "Public URL"]);
      await page.getByRole("button", { name: "Upload file", exact: true }).click();
      await page.getByLabel("File", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Public URL", exact: true }).click();
      await page.getByLabel("Public URL", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Paste text", exact: true }).click();
      await page.getByLabel("Document text").fill("Refunds are accepted within 30 days.");
      const response = page.waitForResponse(r =>
        r.url().startsWith(`${api}/api/knowledge/${id}/documents`) && r.request().method() === "POST"
      );
      await page.getByRole("button", { name: "Add document", exact: true }).click();
      const result = await response;
      assert.equal(result.status(), 201, await result.text());
      await page.getByRole("button", { name: /^Remove / }).waitFor();
      if (screenshots) {
        await page.screenshot({ path: join(screenshots, `knowledge-import-${width}.png`) });
      }
      console.log(`PASS ${width}px no Google Drive control, three import options, paste import listed`);
    } finally {
      await page.close();
      const deleted = await fetch(`${api}/api/knowledge/${id}`, { method: "DELETE" });
      assert(deleted.ok, "Delete disposable Knowledge library");
    }
  }
} finally {
  await browser.close();
}
