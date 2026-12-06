// With a production frontend and its disposable local SQLite API running:
// npm install --no-save --package-lock=false playwright-core
// SQLITE_DB=/path/to/api.db CHROME_BIN="$(command -v google-chrome)" node tests/template-description-wrap.mjs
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
const fixtures = [
  ["unbroken", "Identifier", "InvoiceReconciliationReference".repeat(10), 3],
  ["prose", "Monthly review", "Review incoming invoices, match them to purchase orders, and flag missing approvals before month-end close. ".repeat(5).trim(), 3],
  ["short", "Quick start", "Check new invoices.", 1],
];

async function request(path, method, payload) {
  const response = await fetch(`${api}${path}`, {
    method,
    ...(payload && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

// Templates have no DELETE endpoint; only touch snapshots from this test's workflow.
function withFixtureDatabase(workflowId, cleanup = false) {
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

let workflowId;
let fixtureDatabaseVerified = false;
const failures = [];
try {
  ({ id: workflowId } = await request("/api/workflows", "POST", {
    name: `Description wrap ${suffix}`,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  }));
  withFixtureDatabase(workflowId);
  fixtureDatabaseVerified = true;
  for (const [, title, description] of fixtures) {
    await request("/api/templates", "POST", { name: `${title} ${suffix}`, description, workflow_id: workflowId });
  }

  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
      await page.goto(`${frontend}/templates`);
      const search = page.getByRole("textbox", { name: "Search templates by name, description, or ID" });
      await page.getByRole("heading", { name: `${fixtures[0][1]} ${suffix}`, exact: true }).waitFor();

      for (const [key, title, text, lines] of fixtures) {
        const name = `${title} ${suffix}`;
        await search.fill(name);
        const card = page.locator(".surface-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
        const description = card.locator("p");
        await description.waitFor();
        assert.equal(await description.textContent(), text);
        await page.evaluate(() => document.fonts.ready);
        const { width, scrollWidth, height, scrollHeight, lineHeight, clamp, overflow } = await description.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            width: el.clientWidth,
            scrollWidth: el.scrollWidth,
            height: el.clientHeight,
            scrollHeight: el.scrollHeight,
            lineHeight: parseFloat(style.lineHeight),
            clamp: style.webkitLineClamp,
            overflow: style.overflow,
          };
        });
        const clipped = scrollHeight > height;
        const pass = scrollWidth <= width && height === lines * lineHeight &&
          clamp === "3" && overflow === "hidden" && clipped === (lines === 3);
        const result = `${pass ? "PASS" : "FAIL"} ${viewport.width}px ${key}: client/scroll width ${width}/${scrollWidth}px, height ${height}px (${height / lineHeight} lines), clamp ${clamp}, vertically clipped ${clipped}`;
        console.log(result);
        if (!pass) failures.push(result);
        if (screenshots) {
          await card.screenshot({ path: join(screenshots, `${key}-${viewport.width}.png`), animations: "disabled" });
        }
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  if (workflowId) {
    try {
      if (fixtureDatabaseVerified) {
        withFixtureDatabase(workflowId, true);
      }
    } finally {
      await request(`/api/workflows/${workflowId}`, "DELETE");
    }
  }
}
assert.equal(failures.length, 0, failures.join("\n"));
