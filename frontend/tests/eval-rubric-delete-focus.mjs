// Run against a production frontend and a disposable local API with no custom rubrics:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/eval-rubric-delete-focus.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const presets = (process.env.API_ORIGIN ?? "http://localhost:8000") + "/api/eval-presets";
const screenshotDir = process.env.SCREENSHOT_DIR;

async function listCustom() {
  const response = await fetch(presets);
  assert(response.ok, `list rubrics: HTTP ${response.status}`);
  return (await response.json()).filter((preset) => preset.source === "custom");
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    assert.equal((await listCustom()).length, 0, "Use a disposable API with no custom rubrics");
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const section = page.locator("#settings-presets");
    const dialog = page.getByRole("dialog", { name: "Delete rubric?" });
    const deleteButton = (label) => section.getByRole("button", { name: `Delete rubric ${label}`, exact: true });
    const runId = randomUUID();
    const fixtures = new Set();

    async function createRubric(suffix, label) {
      const response = await fetch(presets, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `focus_${runId}_${suffix}`,
          label,
          criteria: "Check answer accuracy.",
        }),
      });
      assert(response.ok, `create ${label}: HTTP ${response.status}`);
      const { id } = await response.json();
      fixtures.add(id);
      return id;
    }

    async function openDelete(label) {
      const opener = deleteButton(label);
      await opener.focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor();
    }

    async function confirmDelete(label, id) {
      const deleted = page.waitForResponse((response) =>
        response.url() === `${presets}/${id}` && response.request().method() === "DELETE"
      );
      await dialog.getByRole("button", { name: `Delete '${label}'`, exact: true }).press("Enter");
      const response = await deleted;
      assert(response.ok, `delete ${label}: HTTP ${response.status()}`);
      fixtures.delete(id);
      await deleteButton(label).waitFor({ state: "detached" });
      assert(!(await listCustom()).some((preset) => preset.id === id));
    }

    async function checkFocus(scenario, target, expected, screenshot) {
      await dialog.waitFor({ state: "detached" });
      // Radix dispatches the close autofocus event asynchronously after unmount.
      const handle = await target.elementHandle();
      try {
        await page.waitForFunction((element) => document.activeElement === element, handle, { timeout: 1000 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
      } finally {
        await handle.dispose();
      }
      const ok = await target.evaluate((element) => document.activeElement === element);
      const actual = await page.evaluate(() =>
        document.activeElement?.getAttribute("aria-label") ??
        document.activeElement?.labels?.[0]?.textContent ??
        document.activeElement?.tagName
      );
      console.log(`${ok ? "PASS" : "FAIL"} ${width}px | ${scenario} | expected: ${expected} | active: ${actual}`);
      if (!ok) process.exitCode = 1;
      if (screenshotDir && screenshot) {
        await page.screenshot({ path: join(screenshotDir, `${width}-${screenshot}.png`), animations: "disabled" });
      }
    }

    try {
      const a = await createRubric("a", "Rubric A");
      const b = await createRubric("b", "Rubric B");
      await page.goto(`${frontend}/settings`, { waitUntil: "networkidle" });
      await deleteButton("Rubric B").waitFor();
      if (screenshotDir) {
        await section.evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 84));
        if (width === 1440) {
          await page.getByRole("link", { name: "Eval rubrics", exact: true })
            .and(page.locator('[aria-current="true"]')).waitFor();
        }
        await page.screenshot({ path: join(screenshotDir, `${width}-untouched.png`), animations: "disabled" });
      }

      await openDelete("Rubric A");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
      await checkFocus("Cancel", deleteButton("Rubric A"), "Delete rubric Rubric A");

      await openDelete("Rubric A");
      await page.keyboard.press("Escape");
      await checkFocus("Escape", deleteButton("Rubric A"), "Delete rubric Rubric A", "escape");

      await openDelete("Rubric A");
      await confirmDelete("Rubric A", a);
      await checkFocus("Delete with neighbor", deleteButton("Rubric B"), "Delete rubric Rubric B");

      await section.getByRole("listitem").filter({ hasText: "Rubric B" })
        .getByRole("button", { name: "Edit", exact: true }).click();
      await openDelete("Rubric B");
      await confirmDelete("Rubric B", b);
      await checkFocus("Delete last rubric while editing it", section.getByLabel("Internal name", { exact: true }), "Internal name");

      for (let i = 1; i <= 6; i++) await createRubric(`page_${i}`, `Page rubric ${i}`);
      const last = await createRubric("page_7", "Page rubric 7");
      await page.reload();
      await section.getByRole("button", { name: "Next rubrics page" }).click();
      await openDelete("Page rubric 7");
      await confirmDelete("Page rubric 7", last);
      await checkFocus("Delete sole row on last page", deleteButton("Page rubric 6"), "Delete rubric Page rubric 6");
    } finally {
      try {
        await page.close();
      } finally {
        await Promise.all([...fixtures].map(async (id) => {
          const response = await fetch(`${presets}/${id}`, { method: "DELETE" });
          assert(response.ok, `clean up ${id}: HTTP ${response.status}`);
        }));
      }
    }
  }
} finally {
  await browser.close();
}
