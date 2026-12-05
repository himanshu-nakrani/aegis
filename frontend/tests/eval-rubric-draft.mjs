// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/eval-rubric-draft.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const presets = (process.env.API_ORIGIN ?? "http://localhost:8000") + "/api/eval-presets";
const screenshotDir = process.env.SCREENSHOT_DIR;

async function createRubric(name, label, criteria) {
  const response = await fetch(presets, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, label, criteria }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const viewport = `${width}×${height}`;
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const ids = [];
    try {
      const a = await createRubric("rubric_draft_a", "Rubric A", "Check answer accuracy.");
      ids.push(a.id);
      const b = await createRubric("rubric_draft_b", "Rubric B", "Check use of evidence.");
      ids.push(b.id);

      await page.goto(`${frontend}/settings`);
      const section = page.locator("#settings-presets");
      const edit = (rubric) => section.getByRole("listitem").filter({ hasText: rubric.label })
        .getByRole("button", { name: "Edit", exact: true }).click();
      const label = section.getByLabel("Display label", { exact: true });
      const criteria = section.getByLabel("Criteria", { exact: true });
      const update = section.getByRole("button", { name: "Update rubric", exact: true });
      const saving = section.getByRole("button", { name: "Saving…", exact: true });
      const newRubric = section.getByText("New rubric", { exact: true });
      const url = `${presets}/${a.id}`;
      const isPatch = (request) => request.url() === url && request.method() === "PATCH";

      async function saveA(submittedCriteria, whilePending) {
        await edit(a);
        await criteria.fill(submittedCriteria);
        let release;
        const hold = new Promise((resolve) => { release = resolve; });
        if (whilePending) {
          await page.route(url, async (route) => {
            const response = await route.fetch();
            await hold;
            await route.fulfill({ response });
          }, { times: 1 });
        }
        const requestPromise = whilePending ? page.waitForRequest(isPatch) : undefined;
        const responsePromise = page.waitForResponse((response) => isPatch(response.request()));
        try {
          await update.click();
          if (whilePending) {
            await requestPromise;
            await saving.waitFor();
            await whilePending();
          }
        } finally {
          release();
        }
        const response = await responsePromise;
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).criteria, submittedCriteria);
        await saving.waitFor({ state: "hidden" });
      }

      await saveA("Require correct and specific claims.");
      await newRubric.waitFor();
      assert.equal(await label.inputValue(), "");
      assert.equal(await criteria.inputValue(), "");
      console.log(`PASS ${viewport}: unchanged editor resets to blank New rubric after PATCH 200`);

      const persistedA = "Require accurate claims and a concise answer.";
      const draftB = "Require evidence for every claim.";
      await saveA(persistedA, async () => {
        await edit(b);
        await criteria.fill(draftB);
        assert.equal(await label.inputValue(), b.label);
        assert.equal(await criteria.inputValue(), draftB);
      });
      const persistedResponse = await fetch(presets);
      assert.equal(persistedResponse.status, 200);
      const persisted = await persistedResponse.json();
      assert.equal(persisted.find(({ id }) => id === a.id).criteria, persistedA);
      assert.equal(persisted.find(({ id }) => id === b.id).criteria, b.criteria);
      if (screenshotDir) {
        await criteria.evaluate((input) => input.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }
      const actual = [await label.inputValue(), await criteria.inputValue(), await update.isVisible()];
      const expected = [b.label, draftB, true];
      try {
        assert.deepEqual(actual, expected);
        console.log(`PASS ${viewport}: A persisted (PATCH 200), B stayed unchanged on the server and selected with its draft`);
      } catch {
        console.error(`FAIL ${viewport}: A persisted (PATCH 200), B stayed unchanged on the server, editor was ${JSON.stringify(actual)}`);
        process.exitCode = 1;
      }

      const newerA = "Require a citation for each factual claim.";
      await saveA("Require at least one citation.", () => criteria.fill(newerA));
      if (await criteria.inputValue() === newerA && await update.isVisible()) {
        console.log(`PASS ${viewport}: a newer draft for the same rubric survives PATCH 200`);
      } else {
        console.error(`FAIL ${viewport}: the same rubric's newer draft was cleared after PATCH 200`);
        process.exitCode = 1;
      }
    } finally {
      try {
        await page.close();
      } finally {
        await Promise.all(ids.map(async (id) => {
          const response = await fetch(`${presets}/${id}`, { method: "DELETE" });
          assert.equal(response.status, 200);
        }));
      }
    }
  }
} finally {
  await browser.close();
}
