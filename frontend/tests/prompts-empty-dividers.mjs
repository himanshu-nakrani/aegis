// Run against a production frontend and an empty, disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/prompts-empty-dividers.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const promptsUrl = `${process.env.API_ORIGIN ?? "http://localhost:8000"}/api/prompts`;
const screenshotDir = process.env.SCREENSHOT_DIR;
const promptName = process.env.PROMPT_FIXTURE_NAME ?? `Support triage ${randomUUID().slice(0, 8)}`;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

const list = await fetch(promptsUrl);
assert.equal(list.status, 200, "List prompts from the real API");
assert.deepEqual(await list.json(), [], "Run this test against an empty disposable database");
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });

async function checkViewport(viewport, populated) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  try {
    await page.goto(`${frontend}/prompts`);
    const editor = page.getByRole("region", { name: /^Prompt editor/ });
    const registry = page.getByRole("complementary", { name: "Registry" });
    if (populated) {
      await registry.getByText(promptName, { exact: true }).click();
      await editor.getByRole("heading", { name: promptName, exact: true }).waitFor();
    } else {
      await editor.getByRole("heading", { name: "Create your first prompt", exact: true }).waitFor();
      assert.equal(await registry.count(), 0, "The first-run form has no registry");
    }

    const borders = await editor.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        wrapperTop: getComputedStyle(element.parentElement).borderTopWidth,
        top: style.borderTopWidth,
        left: style.borderLeftWidth,
      };
    });
    const state = populated ? "populated" : "empty";
    const label = `${viewport.width}px ${state}`;
    if (screenshotDir) {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(screenshotDir, `${viewport.width}-${state}.png`), animations: "disabled" });
    }

    assert.equal(borders.wrapperTop, "1px", `${label}: keep the page's shared top rule`);
    const expected = {
      top: populated && viewport.width === 390 ? "1px" : "0px",
      left: populated && viewport.width === 1440 ? "1px" : "0px",
    };
    const actual = { top: borders.top, left: borders.left };
    if (actual.top !== expected.top || actual.left !== expected.left) {
      console.error(`FAIL ${label}: editor top/left ${actual.top}/${actual.left}; expected ${expected.top}/${expected.left}`);
      process.exitCode = 1;
    } else {
      console.log(`PASS ${label}: editor top/left ${actual.top}/${actual.left}`);
    }
  } finally {
    await page.close();
  }
}

let promptId;
try {
  for (const viewport of viewports) await checkViewport(viewport, false);

  const created = await fetch(promptsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: promptName, template: "Classify the incoming support request." }),
  });
  assert.equal(created.status, 201, "Create a real prompt fixture");
  promptId = (await created.json()).id;
  for (const viewport of viewports) await checkViewport(viewport, true);
} finally {
  try {
    if (promptId) {
      const deleted = await fetch(`${promptsUrl}/${promptId}`, { method: "DELETE" });
      assert.equal(deleted.status, 204, "Delete the prompt fixture");
    }
  } finally {
    await browser.close();
  }
}
