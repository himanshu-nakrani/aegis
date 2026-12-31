// Run against a production frontend and a disposable local SQLite API:
// npm install --no-save --package-lock=false playwright-core
// SQLITE_DB=/path/to/api.db CHROME_BIN="$(command -v google-chrome)" node tests/template-publish-pending.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const database = process.env.SQLITE_DB;
assert(database, "Set SQLITE_DB to the running disposable API's SQLite file");
await access(database);
const databaseUri = `${pathToFileURL(database).href}?mode=rw`;
const suffix = process.env.FIXTURE_SUFFIX ?? randomUUID().slice(0, 8);
const workflowName = `Support triage ${suffix}`;
const templatesUrl = `${api}/api/templates`;

function withFixtureDatabase(workflowId, cleanup = false) {
  // There is no template DELETE endpoint. Delete only this workflow's snapshots.
  execFileSync("python3", ["-c", `
import sqlite3, sys
from contextlib import closing
with closing(sqlite3.connect(sys.argv[1], uri=True)) as db, db:
    workflow_id = sys.argv[2]
    assert db.execute('SELECT 1 FROM workflows WHERE id = ?', (workflow_id,)).fetchone(), 'SQLITE_DB does not match the API database'
    if sys.argv[3] == 'delete':
        db.execute('DELETE FROM workflow_templates WHERE source_workflow_id = ?', (workflow_id,))
`, databaseUri, workflowId.replaceAll("-", ""), cleanup ? "delete" : "check"]);
}

async function holdPublish(page, run) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const handler = async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch({ timeout: 10000 });
    await held;
    await route.fulfill({ response });
  };
  await page.route(templatesUrl, handler);
  try {
    await run(async () => {
      const response = page.waitForResponse((res) =>
        res.url() === templatesUrl && res.request().method() === "POST");
      release();
      return response;
    });
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
}

async function verify(viewport, browser) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const issues = [];
  const check = (ok, message) => { if (!ok) issues.push(message); };
  const capture = async (stage) => {
    if (screenshots) await page.screenshot({ path: join(screenshots, `${stage}-${width}.png`), animations: "disabled" });
  };
  try {
    await page.goto(`${frontend}/templates`);
    const open = page.getByRole("button", { name: "Publish a template", exact: true });
    const dialog = page.getByRole("dialog", { name: "Publish a template" });
    const openDialog = dialog.and(page.locator('[data-state="open"]'));
    const workflow = dialog.getByRole("combobox", { name: "Workflow" });
    const name = dialog.getByLabel("Template name");
    const description = dialog.getByLabel("Description");
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const publish = dialog.getByRole("button", { name: "Publish template", exact: true });
    const publishing = dialog.getByRole("button", { name: "Publishing…", exact: true });
    const focusedOpener = open.and(page.locator(":focus"));
    const submitted = `Support starter ${width}-${suffix}`;
    const nextDraft = `Unsent support draft ${width}`;

    async function enterDraft(title, details) {
      await open.click();
      await workflow.click();
      await page.getByRole("option", { name: workflowName, exact: true }).click();
      await name.fill(title);
      await description.fill(details);
    }

    await enterDraft(submitted, "A starting point for support triage.");
    const x = await close.boundingBox();
    assert(x, "Expected the idle close button");
    await holdPublish(page, async (release) => {
      await publish.click();
      await publishing.waitFor();
      const dialogBox = await dialog.boundingBox();
      assert(dialogBox && dialogBox.y > 4, "Expected an area outside the dialog");
      check(await publishing.isDisabled(), "Publish remains enabled");
      check(await workflow.isDisabled(), "Workflow remains editable");
      check(await name.isDisabled(), "Name remains editable");
      check(await description.isDisabled(), "Description remains editable");
      check(await cancel.isDisabled(), "Cancel remains enabled");
      check(await close.count() === 0, "X is still offered");

      await capture("pending");
      const cancelBox = await cancel.boundingBox();
      assert(cancelBox, "Expected a Cancel button while publishing");
      await page.mouse.click(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2);
      const dismissed = !await openDialog.isVisible();
      const steps = [
        ["X", () => page.mouse.click(x.x + x.width / 2, x.y + x.height / 2)],
        ["Escape", () => page.keyboard.press("Escape")],
        ["outside click", () => page.mouse.click(dialogBox.x + dialogBox.width / 2, dialogBox.y - 4)],
      ];
      if (dismissed) {
        issues.push("Cancel dismissed the pending dialog");
        await open.click();
        await name.fill(nextDraft);
        await capture("new-draft");
      } else {
        for (const [label, attempt] of steps) {
          await attempt();
          const staysOpen = await openDialog.isVisible();
          check(staysOpen, `${label} dismissed the pending dialog`);
          if (!staysOpen) break;
        }
        if (await openDialog.isVisible()) check(await name.inputValue() === submitted, "Pending name changed");
        await capture("locked");
      }

      assert.equal((await release()).status(), 200, "Expected a real successful publish");
      await page.locator("[data-sonner-toast]").filter({ hasText: `Published "${submitted}" as a template` }).waitFor();
      await page.getByRole("heading", { name: submitted, exact: true, includeHidden: true }).waitFor();
      if (dismissed) {
        if (!await openDialog.isVisible() || await name.inputValue() !== nextDraft) {
          issues.push("Late HTTP 200 dismissed or cleared the newer unsent draft");
          if (!await openDialog.isVisible()) {
            await dialog.waitFor({ state: "hidden" });
            await capture("draft-lost");
          }
        }
      }
      await dialog.waitFor({ state: "hidden" });
      await focusedOpener.waitFor();
    });

    await open.click();
    assert.equal(await name.inputValue(), "", "Successful publish should reset the old draft");
    await name.fill("Idle draft");
    await cancel.click();
    await dialog.waitFor({ state: "hidden" });
    await focusedOpener.waitFor();

    // The real API limits names to 255 characters; its 422 must leave this draft intact.
    const rejectedName = `Rejected ${suffix} ${"x".repeat(256)}`;
    const rejectedDescription = "Keep this draft for retry.";
    await enterDraft(rejectedName, rejectedDescription);
    await holdPublish(page, async (release) => {
      await publish.click();
      await page.keyboard.press("Escape");
      check(await openDialog.isVisible(), "Immediate Escape dismissed the pending dialog before the failed response");
      assert.equal((await release()).status(), 422, "Expected real backend validation failure");
      await page.locator('[data-sonner-toast][data-type="error"]').waitFor();
      if (!await openDialog.isVisible()) {
        issues.push("HTTP 422 closed the dialog instead of preserving the submitted draft");
        return;
      }
      assert.equal(await name.inputValue(), rejectedName);
      assert.equal(await description.inputValue(), rejectedDescription);
      assert.equal(await workflow.textContent(), workflowName);
      assert(await workflow.isEnabled() && await name.isEnabled() && await description.isEnabled());
      assert(await publish.isEnabled(), "Draft cannot be retried after failure");
      await cancel.click();
      await focusedOpener.waitFor();
    });
  } finally {
    await page.close();
  }
  return issues;
}

const fixture = await fetch(`${api}/api/workflows`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name: workflowName,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  }),
});
assert(fixture.ok, `Create workflow: HTTP ${fixture.status} ${await fixture.clone().text()}`);
const { id: workflowId } = await fixture.json();
let databaseVerified = false;
try {
  withFixtureDatabase(workflowId);
  databaseVerified = true;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      try {
        const issues = await verify(viewport, browser);
        assert(!issues.length, issues.join("; "));
        console.log(`PASS ${viewport.width}px: pending dismissal and edits blocked, HTTP 200 refreshed catalog, HTTP 422 preserved draft, idle Cancel restored focus`);
      } catch (error) {
        console.error(`FAIL ${viewport.width}px: ${error.message}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  try {
    if (databaseVerified) withFixtureDatabase(workflowId, true);
  } finally {
    const removed = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
    assert(removed.ok, `Delete workflow: HTTP ${removed.status}`);
  }
}
