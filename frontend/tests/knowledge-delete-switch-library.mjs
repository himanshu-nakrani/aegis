// With the frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-delete-switch-library.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const libraries = "/api/knowledge";
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", body) {
  const response = await fetch(new URL(path, api), {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  const fixtures = [];
  const suffix = randomUUID().slice(0, 8);
  const nav = page.getByRole("navigation", { name: "Knowledge libraries" });
  const selected = nav.locator('button[aria-current="page"]');
  const heading = page.getByRole("heading", { name: "Stored documents" });
  const documents = heading.locator("../..");
  const empty = documents.getByText("No documents yet", { exact: true });
  const toast = page.getByText("Removed 1 chunk", { exact: true });
  const remove = (title) => documents.getByRole("button", { name: `Remove ${title}`, exact: true });

  async function createLibrary(label, title) {
    const name = `${label} ${suffix}`;
    const library = await request(libraries, "POST", { name });
    const path = `${libraries}/${library.id}`;
    fixtures.push(path);
    const sources = `${path}/documents`;
    await request(sources, "POST", { title, text: "Customers may return unused items within 30 days." });
    const stored = await request(sources);
    assert.equal(stored.length, 1, `${name} must have one stored source`);
    return { name, title, sources, deletePath: `${sources}/${stored[0].source_document_id}` };
  }

  async function select(library) {
    const button = nav.getByRole("button", { name: library.name });
    await button.click();
    await button.and(selected).waitFor();
  }

  try {
    const a = await createLibrary("Library A", "Returns policy");
    const b = await createLibrary("Library B", "Returns FAQ");
    await page.goto(`${frontend}/knowledge`);

    await select(b);
    await remove(b.title).click();
    await toast.waitFor();
    await empty.waitFor();
    assert.deepEqual(await request(b.sources), [], "plain delete must remove the source from the API");
    console.log(`${viewport.width}px PASS — deleting in the current library removes the row and the API source`);
    await toast.waitFor({ state: "hidden" });

    await select(a);
    const row = documents.getByText(a.title, { exact: true });
    await row.waitFor();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const matchesDeletePath = (url) => url.pathname === a.deletePath;
    const isFixtureDelete = (req) => req.method() === "DELETE" && matchesDeletePath(new URL(req.url()));
    await page.route(matchesDeletePath, async (route) => {
      if (isFixtureDelete(route.request())) await held;
      await route.continue();
    });
    try {
      await Promise.all([
        page.waitForRequest(isFixtureDelete),
        remove(a.title).click(),
      ]);
      await select(b);
      await empty.waitFor();
      assert.equal(await toast.count(), 0, "the delete must still be pending after switching to B");
    } finally {
      release();
    }
    await toast.waitFor();
    assert.deepEqual(await request(a.sources), [], "the real API must have deleted A's source");

    await select(a);
    // Let an invalidated query refetch, but inspect the UI before the 30s cache expires.
    await empty.waitFor({ timeout: 4_000 }).catch((error) => {
      if (error.name !== "TimeoutError") throw error;
    });
    if (evidence) {
      await toast.waitFor({ state: "hidden" });
      await documents.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: join(evidence, `returned-${viewport.width}.png`), animations: "disabled" });
    }
    assert.equal(await row.count(), 0, "returning to A still shows the deleted row even though the API is empty");
    assert(await empty.isVisible(), "returning to A should show the empty documents state");
    console.log(`${viewport.width}px PASS — returning to A after deleting while on B shows no documents`);
  } finally {
    try {
      await page.close();
    } finally {
      await Promise.all(fixtures.map((path) => request(path, "DELETE")));
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
