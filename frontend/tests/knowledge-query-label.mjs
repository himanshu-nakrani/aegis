// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-query-label.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = (process.env.API_ORIGIN ?? "http://localhost:8000") + "/api/knowledge";
const screenshotDir = process.env.SCREENSHOT_DIR;
const screenshotPrefix = process.env.SCREENSHOT_PREFIX ?? "knowledge-query-label";
const title = "Password reset runbook";
const editedQuery = "unmatchablerefundzzzzz";

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 201, `POST ${url}`);
  return response.json();
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    let libraryUrl;
    try {
      const name = `Support runbooks ${randomUUID().slice(0, 8)}`;
      const library = await post(libraries, { name });
      libraryUrl = `${libraries}/${library.id}`;
      const { chunks_created } = await post(`${libraryUrl}/documents`, {
        title,
        text: "Verify the customer’s identity before resetting their password. Send a password reset link to their verified email address. Ask the customer to choose a new password and confirm they can sign in.",
        tags: ["support"],
      });
      assert.equal(chunks_created, 1);

      await page.goto(`${frontend}/knowledge`);
      await page.getByRole("navigation", { name: "Knowledge libraries" })
        .getByRole("button", { name: `${name} 1 chunk`, exact: true }).click();
      const searchSummary = page.locator("summary").filter({ hasText: "Search this library" });
      const searchPanel = searchSummary.locator("xpath=..");
      await searchSummary.click();
      await searchPanel.getByText("Query options", { exact: true }).click();
      const method = searchPanel.getByRole("combobox", { name: "Retrieval method" });
      async function selectMethod(name) {
        await method.click();
        await page.getByRole("option", { name, exact: true }).click();
      }
      await selectMethod("Keyword");

      const query = searchPanel.getByLabel("Query", { exact: true });
      const search = searchPanel.getByRole("button", { name: "Search", exact: true });
      const hit = searchPanel.getByText(title, { exact: true });
      const heading = (text) => searchPanel.getByRole("heading", { name: `Results for “${text}”`, exact: true });
      const hint = searchPanel.getByText("Search again to apply edits", { exact: true });
      const matches = (response, method, url) => response.request().method() === method &&
        new URL(response.url()).pathname === new URL(url).pathname;
      async function submit(text) {
        const [response] = await Promise.all([
          page.waitForResponse((response) => matches(response, "POST", `${libraryUrl}/query`)),
          search.click(),
        ]);
        assert.equal(response.status(), 200);
        assert.equal(response.request().postDataJSON().query, text);
        assert.equal(response.request().postDataJSON().method, "keyword");
        return response.json();
      }

      await query.fill("password");
      if (screenshotDir) {
        await query.blur();
        await page.evaluate(() => document.fonts.ready.then(() => {}));
        await searchPanel.screenshot({
          path: join(screenshotDir, `${screenshotPrefix}-untouched-${width}.png`), animations: "disabled",
        });
      }
      const initial = await submit("password");
      assert.deepEqual(initial.results.map(({ title }) => title), [title]);
      await hit.waitFor();
      assert(!(await hint.isVisible()), "no hint before edits");

      await query.fill(editedQuery);
      if (screenshotDir) {
        await query.blur();
        await page.mouse.move(0, 0);
        await searchSummary.evaluate((summary, top) => {
          window.scrollBy(0, summary.getBoundingClientRect().top - top);
        }, width === 390 ? 32 : 250);
        await page.screenshot({
          path: join(screenshotDir, `${screenshotPrefix}-${width}.png`), animations: "disabled",
        });
      }
      assert(await hit.isVisible(), "the previous hit stays visible after editing the query");
      assert(await heading("password").isVisible(), "results must still be labeled with the submitted query ‘password’");
      assert(await hint.isVisible(), "editing the query should show the hint");

      await query.fill(" password ");
      assert(!(await hint.isVisible()), "restoring the submitted query (ignoring outer whitespace) hides the hint");
      const tags = searchPanel.getByLabel("Require all tags");
      await tags.fill("support");
      assert(await hint.isVisible(), "editing the tag filter should show the hint");
      await tags.fill("");
      assert(!(await hint.isVisible()), "restoring the tag filter hides the hint");

      await selectMethod("BM25");
      assert(await hint.isVisible(), "editing the retrieval method should show the hint");
      await selectMethod("Keyword");
      assert(!(await hint.isVisible()), "restoring the retrieval method hides the hint");

      await page.getByText("Library settings", { exact: true }).click();
      await page.getByRole("spinbutton", { name: "Top results" }).fill("3");
      assert(await hint.isVisible(), "editing unsaved library settings should show the hint");
      const [saved, refetched] = await Promise.all([
        page.waitForResponse((response) => matches(response, "PATCH", libraryUrl)),
        page.waitForResponse((response) => matches(response, "GET", libraries)),
        page.getByRole("button", { name: "Save settings", exact: true }).click(),
      ]);
      assert.equal(saved.status(), 200);
      assert.equal((await refetched.json()).find(({ id }) => id === library.id).settings.top_k, 3);
      await page.getByText("Library settings", { exact: true }).click();
      assert(await heading("password").isVisible(), "saving settings keeps the previous results labeled");
      assert(await hint.isVisible(), "saving settings keeps the hint until re-search");

      await query.fill(editedQuery);
      const updated = await submit(editedQuery);
      assert.deepEqual(updated.results, []);
      assert.equal(updated.settings.top_k, 3);
      await heading(editedQuery).waitFor();
      await searchPanel.getByText("No chunks passed the score filter.", { exact: true }).waitFor();
      assert(!(await hint.isVisible()), "re-searching with edits hides the hint");
      assert(!(await hit.isVisible()), "the previous hit is replaced by the new response");
      console.log(`PASS ${width}×${height}: POST 200; submitted query labels retained hits, edits show the hint, and re-search labels the empty result and clears the hint`);
    } catch (error) {
      console.error(`FAIL ${width}×${height}: ${error.message}`);
      process.exitCode = 1;
    } finally {
      try {
        await page.close();
      } finally {
        if (libraryUrl) assert.equal((await fetch(libraryUrl, { method: "DELETE" })).status, 204);
      }
    }
  }
} finally {
  await browser.close();
}
