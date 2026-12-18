// Run against a frontend and disposable local API with playwright-core installed:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-stale-search.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = new URL("/api/knowledge", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const title = "Retired source";
const text = "Orchard apples are picked by hand.";

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10000);
    let libraryUrl;
    let otherLibraryUrl;
    let release;
    try {
      const name = `Search revision ${randomUUID().slice(0, 8)}`;
      const created = await fetch(libraries, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, settings: { retrieval_method: "keyword" } }),
      });
      assert.equal(created.status, 201, "create library");
      const id = (await created.json()).id;
      libraryUrl = new URL(`${libraries.pathname}/${id}`, libraries);
      const added = await fetch(`${libraryUrl}/documents`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, text }),
      });
      assert.equal(added.status, 201, "add source");
      const listed = await fetch(libraries);
      assert.equal(listed.status, 200, "list libraries");
      const original = (await listed.json()).find((library) => library.id === id);
      assert(original?.active_revision_id, "source created a revision");

      await page.goto(`${frontend}/knowledge`);
      const nav = page.getByRole("navigation", { name: "Knowledge libraries" });
      const originalLibrary = nav.getByRole("button", { name: new RegExp(`^${name}`) });
      await originalLibrary.click();
      const revisionLabel = (sequence) => page.getByText(`· revision ${sequence} · shared across workflows`);
      await revisionLabel(original.revision_sequence).waitFor();
      const searchHeading = page.getByText("Search this library", { exact: true });
      const panel = page.locator("details").filter({ has: searchHeading });
      const query = panel.getByRole("textbox", { name: "Query", exact: true });
      await searchHeading.click();
      await query.fill("orchard");
      const search = panel.getByRole("button", { name: "Search", exact: true });
      const retiredHit = panel.getByText(text, { exact: true });
      await search.click();
      await retiredHit.waitFor();

      const queryPath = `${libraryUrl.pathname}/query`;
      const matchQueryUrl = (url) => url.pathname === queryPath;
      const isQuery = (request) =>
        request.method() === "POST" && matchQueryUrl(new URL(request.url()));
      const isList = (response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === libraries.pathname;
      async function holdSearch() {
        const held = new Promise((resolve) => { release = resolve; });
        let fetched;
        const responseReady = new Promise((resolve) => { fetched = resolve; });
        await page.route(matchQueryUrl, async (route) => {
          if (!isQuery(route.request())) return route.continue();
          const response = await route.fetch();
          fetched(response);
          await held;
          await route.fulfill({ response });
        });
        const [response] = await Promise.all([responseReady, search.click()]);
        return response;
      }
      async function finishSearch() {
        const delivered = page.waitForResponse((response) => isQuery(response.request()));
        release();
        assert.equal((await delivered).status(), 200);
        await search.waitFor();
        await page.unroute(matchQueryUrl);
      }

      const pending = await holdSearch();
      assert.equal(pending.status(), 200);
      assert.equal((await pending.json()).revision_id, original.active_revision_id);
      // SQLite stores library timestamps at second precision; the new library must sort first.
      await setTimeout(1000);
      const otherName = `Newer library ${randomUUID().slice(0, 8)}`;
      await page.getByText("New library", { exact: true }).click();
      await page.getByRole("textbox", { name: "Library name", exact: true }).fill(otherName);
      const [createdOther, reorderedList] = await Promise.all([
        page.waitForResponse((response) =>
          response.request().method() === "POST" && new URL(response.url()).pathname === libraries.pathname),
        page.waitForResponse(isList),
        page.getByRole("button", { name: "Create library", exact: true }).click(),
      ]);
      assert.equal(createdOther.status(), 201);
      const otherId = (await createdOther.json()).id;
      otherLibraryUrl = new URL(`${libraries.pathname}/${otherId}`, libraries);
      assert.equal(reorderedList.status(), 200);
      const reordered = await reorderedList.json();
      assert(reordered.findIndex((library) => library.id === otherId) <
        reordered.findIndex((library) => library.id === id), "new library moved original down the list");
      assert.deepEqual(reordered.find((library) => library.id === id), original);
      await page.getByRole("heading", { name: otherName, exact: true }).waitFor();
      await originalLibrary.click();
      await revisionLabel(original.revision_sequence).waitFor();
      if (!(await query.isVisible())) await searchHeading.click();
      await panel.getByRole("button", { name: "Searching…", exact: true }).waitFor();
      await retiredHit.waitFor({ state: "hidden" });
      await finishSearch();
      if (await retiredHit.isVisible()) {
        console.log(`PASS ${width}×${height}: the pending hit rendered after returning to the same revision`);
      } else {
        console.error(`FAIL ${width}×${height}: the pending hit was dropped after returning to the same revision`);
        process.exitCode = 1;
        await search.click();
        await retiredHit.waitFor();
      }

      const old = await holdSearch();
      assert.equal(old.status(), 200, "held search is a successful real response");
      const oldResult = await old.json();
      assert.equal(oldResult.revision_id, original.active_revision_id);
      assert(oldResult.results.some((hit) => hit.text === text), "held response contains the old hit");

      const [refetched] = await Promise.all([
        page.waitForResponse(isList),
        page.getByRole("button", { name: `Remove ${title}`, exact: true }).click(),
      ]);
      assert.equal(refetched.status(), 200);
      const current = (await refetched.json()).find((library) => library.id === id);
      assert(current?.active_revision_id, "removing the source created a revision");
      assert.notEqual(current.active_revision_id, original.active_revision_id);
      await revisionLabel(current.revision_sequence).waitFor();
      await retiredHit.waitFor({ state: "hidden" });
      await finishSearch();

      if (screenshotDir) {
        await page.getByText("Removed 1 chunk", { exact: true }).waitFor({ state: "hidden" });
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.screenshot({
          path: join(screenshotDir, `${width}.png`),
          animations: "disabled",
        });
      }
      if (await retiredHit.isVisible()) {
        console.error(`FAIL ${width}×${height}: the old hit reappeared after the new revision was active`);
        process.exitCode = 1;
      } else {
        console.log(`PASS ${width}×${height}: late response did not restore the removed hit`);
      }

      const [fresh] = await Promise.all([
        page.waitForResponse((response) => isQuery(response.request())),
        search.click(),
      ]);
      assert.equal(fresh.status(), 200);
      assert.equal((await fresh.json()).revision_id, current.active_revision_id);
      await page.getByText("No chunks passed the score filter.", { exact: true }).waitFor();
      console.log(`PASS ${width}×${height}: a fresh search rendered the empty current revision results`);
    } finally {
      try {
        release?.();
        await page.close();
      } finally {
        for (const url of [otherLibraryUrl, libraryUrl].filter(Boolean)) {
          const deleted = await fetch(url, { method: "DELETE" });
          assert.equal(deleted.status, 204, "delete library");
        }
      }
    }
  }
} finally {
  await browser.close();
}
