// With the production frontend and a disposable local API running (deletes every library):
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/knowledge-delete.mjs
// For a custom frontend API target, set API_ORIGIN to match NEXT_PUBLIC_API_URL.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";

async function listLibraries() {
  return (await fetch(`${api}/api/knowledge`)).json();
}
async function createLibrary(name) {
  const response = await fetch(`${api}/api/knowledge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  assert(response.ok, `create ${name}: ${response.status}`);
  return response.json();
}
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return el === document.body ? "BODY" : `${el.tagName}: ${el.textContent.trim() || el.id}`;
  });

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
for (const [width, height] of [[1440, 900], [390, 844]]) {
  for (const library of await listLibraries()) {
    await fetch(`${api}/api/knowledge/${library.id}`, { method: "DELETE" });
  }
  const a = await createLibrary("Library A");
  const b = await createLibrary("Library B");
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  await page.goto(`${frontend}/knowledge`, { waitUntil: "networkidle" });
  const libraries = page.getByRole("navigation", { name: "Knowledge libraries" });
  const dialog = page.getByRole("dialog");
  const openDelete = page.getByRole("button", { name: "Delete", exact: true }).first();

  await libraries.getByRole("button", { name: /Library A/ }).click();
  await openDelete.click();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await focused(page), "BUTTON: Delete", `${width}px: Escape returns focus to Delete`);

  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route(`**/api/knowledge/${a.id}`, async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await openDelete.click();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await dialog.getByRole("button", { name: "Working…" }).waitFor();
  const dismissals = {
    Escape: () => page.keyboard.press("Escape"),
    "the close button": () => dialog.getByRole("button", { name: "Close" }).click(),
    "an overlay click": () => page.mouse.click(5, 5),
  };
  for (const [name, dismiss] of Object.entries(dismissals)) {
    await dismiss();
    await page.waitForTimeout(300);
    assert(await dialog.isVisible(), `${width}px: ${name} does not dismiss a pending delete`);
  }
  const pageDelete = page.getByRole("button", { name: "Delete", exact: true, includeHidden: true }).first();
  assert(await pageDelete.isDisabled(), `${width}px: page Delete is disabled while pending`);

  release();
  await page.getByText("Library deleted").waitFor();
  await dialog.waitFor({ state: "hidden" });
  const ids = (await listLibraries()).map((library) => library.id);
  assert(!ids.includes(a.id) && ids.includes(b.id), `${width}px: only Library A is deleted`);
  assert.match(await focused(page), /^BUTTON: Library B/, `${width}px: focus moves to the selected library`);
  console.log(`${width}px: pass`);
  await page.close();
}
await browser.close();
