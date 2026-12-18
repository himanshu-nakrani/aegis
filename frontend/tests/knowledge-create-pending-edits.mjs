// Run against a frontend and disposable local API with no Knowledge libraries:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-create-pending-edits.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const libraries = new URL("/api/knowledge", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const matchesLibraries = (url) => url.pathname === libraries.pathname;
const isCreate = (request) => request.method() === "POST" && matchesLibraries(new URL(request.url()));
const submitted = { name: "Dispatch procedures" };
const fixture = { name: "Field operations" };

async function listLibraries() {
  const response = await fetch(libraries, { signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function testCreate(browser, width, height, populated) {
  const label = `${width}×${height} ${populated ? "populated" : "empty"}`;
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  const ids = [];
  const newLibrary = page.getByText("New library", { exact: true });
  const name = page.getByRole("textbox", { name: "Library name", exact: true });
  const submit = page.getByRole("button", { name: "Create library", exact: true });
  const creating = page.getByRole("button", { name: "Creating…", exact: true });
  const heading = (name) => page.getByRole("heading", { name, exact: true });
  let release;
  const held = new Promise((resolve) => { release = resolve; });

  async function capture(state) {
    if (!screenshotDir) return;
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    await page.mouse.move(0, 0);
    await page.screenshot({
      path: join(screenshotDir, `${width}-${populated ? "populated" : "empty"}-${state}.png`),
      animations: "disabled",
    });
  }

  try {
    assert.deepEqual(await listLibraries(), [], "use a disposable API with no Knowledge libraries");
    if (populated) {
      const response = await fetch(libraries, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fixture),
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(response.status, 201, "seed the populated view");
      ids.push((await response.json()).id);
    }

    await page.goto(`${frontend}/knowledge`);
    await heading(populated ? fixture.name : "Create your first library").waitFor();
    if (populated) await page.getByText("No documents yet", { exact: true }).waitFor();
    await capture("idle");
    if (populated) await newLibrary.click();
    await name.fill(submitted.name);

    let finishFetch;
    const fetched = new Promise((resolve) => { finishFetch = resolve; });
    await page.route(matchesLibraries, async (route) => {
      if (!isCreate(route.request())) return route.continue();
      try {
        const response = await route.fetch({ timeout: 15_000 });
        const saved = await response.json();
        if (response.status() === 201) ids.push(saved.id);
        finishFetch({ status: response.status(), payload: route.request().postDataJSON(), saved });
        await held;
        await route.fulfill({ response });
      } catch (error) {
        finishFetch({ error });
        await route.abort();
      }
    });

    const [pending] = await Promise.all([
      fetched,
      page.waitForRequest(isCreate),
      submit.click(),
    ]);
    if (pending.error) throw pending.error;
    assert.equal(pending.status, 201);
    assert.deepEqual(pending.payload, submitted);
    assert.equal(pending.saved.name, submitted.name);
    await creating.waitFor();
    assert(await creating.isDisabled(), "pending submit should be disabled");

    const readOnly = await name.evaluate((input) => input.readOnly);
    await name.press("ControlOrMeta+a");
    await name.pressSequentially("Field response checklist");
    const pendingName = await name.inputValue();
    await name.press("End");
    await name.blur();
    await capture("pending");

    const delivered = page.waitForResponse((response) => isCreate(response.request()));
    release();
    assert.equal((await delivered).status(), 201);
    await page.unrouteAll({ behavior: "wait" });
    await heading(submitted.name).waitFor();
    await newLibrary.click();
    assert.equal(await name.inputValue(), "", "success resets the create form as before");
    const saved = (await listLibraries()).find(({ id }) => id === pending.saved.id);
    assert.equal(pendingName, saved?.name, "HTTP 201 silently discarded a name accepted while create was pending");
    assert.equal(readOnly, true, "the submitting name should be read-only");

    const invalidName = "x".repeat(129);
    await name.fill(invalidName);
    const [rejected] = await Promise.all([
      page.waitForResponse((response) => isCreate(response.request())),
      submit.click(),
    ]);
    assert.equal(rejected.status(), 422);
    await page.getByText(/String should have at most 128 characters/, { exact: false }).waitFor();
    assert.equal(await name.inputValue(), invalidName, "failure retains the submitted draft");
    await name.fill("Corrected library name");
    assert(await submit.isEnabled(), "the form accepts a correction after failure");
    console.log(`PASS ${label}: held real HTTP 201; edits blocked, submitted name saved; HTTP 422 keeps the draft editable`);
  } catch (error) {
    console.error(`FAIL ${label}:`, error);
    process.exitCode = 1;
  } finally {
    release();
    try {
      await page.unrouteAll({ behavior: "wait" });
      await page.close();
    } finally {
      const deletions = await Promise.allSettled(ids.map(async (id) => {
        const deleted = await fetch(new URL(`${libraries.pathname}/${id}`, libraries), {
          method: "DELETE",
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(deleted.status, 204, `delete test library ${id}`);
      }));
      deletions.forEach((result, index) => {
        if (result.status === "rejected") {
          console.error(`FAIL ${label} cleanup library ${ids[index]}:`, result.reason);
          process.exitCode = 1;
        }
      });
    }
  }
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const populated of [false, true]) {
      await testCreate(browser, width, height, populated);
    }
  }
} finally {
  await browser.close();
}
