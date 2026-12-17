// Start the frontend with its API URL pointing at http://localhost:8000 (no API running).
// Install playwright-core without saving it and use the provisioned backend .venv.
// CHROME_BIN="$(command -v google-chrome)" node tests/sessions-runs-lookahead-pagination.mjs
// Optional: FRONTEND_ORIGIN, API_PORT, PYTHON_BIN, and an existing SCREENSHOT_PREFIX directory.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const apiPort = process.env.API_PORT ?? "8000";
const backend = fileURLToPath(new URL("../../backend/", import.meta.url));
const python = process.env.PYTHON_BIN ?? join(backend, ".venv/bin/python");
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const fixtures = [{ size: 199, id: "billing-reconciliation-199" }, { size: 200, id: "billing-reconciliation-200" }];
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function screenshot(page, name) {
  if (!screenshotPrefix) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${screenshotPrefix}-${name}.png`, animations: "disabled" });
}

async function checkSession(browser, viewport, { size, id }) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  const requests = [];
  const isSessionRunsGet = request => {
    const url = new URL(request.url());
    return request.method() === "GET" && url.pathname === "/api/runs" &&
      url.searchParams.get("session_id") === id;
  };
  page.on("request", request => {
    if (isSessionRunsGet(request)) requests.push(request);
  });
  const fetchOnClick = async button => {
    const [response] = await Promise.all([
      page.waitForResponse(response => isSessionRunsGet(response.request())),
      button.click(),
    ]);
    assert.equal(response.status(), 200);
    const params = new URL(response.url()).searchParams;
    return { offset: Number(params.get("offset")), limit: Number(params.get("limit")), runs: await response.json() };
  };

  try {
    await page.goto(`${frontend}/observability?view=sessions`);
    const toggle = page.getByRole("button", { name: new RegExp(id) });
    const row = page.getByRole("listitem").filter({ has: toggle });
    const links = row.getByRole("link", { name: "Open", exact: true });
    const more = row.getByRole("button", { name: "Load more runs", exact: true });
    const loadingMore = row.getByRole("button", { name: "Loading…", exact: true });
    await toggle.waitFor();
    assert.notEqual(await toggle.getByText(`${size} runs`, { exact: true }).count(), 1,
      "the capped summary should undercount these fixtures");
    assert.equal(requests.length, 0, "runs load only after expansion");
    const first = await fetchOnClick(toggle);
    await links.first().waitFor();
    const firstCount = await links.count();
    const offered = await more.isVisible();
    if (size === 200) {
      await (offered ? more : links.last()).scrollIntoViewIfNeeded();
      await screenshot(page, `${viewport.width}-first`);
    }

    // Exercise the actual button whenever offered, including on unfixed main.
    const pages = offered ? [first, await fetchOnClick(more)] : [first];
    await more.or(loadingMore).waitFor({ state: "hidden" });
    if (size === 200) {
      await links.last().scrollIntoViewIfNeeded();
      await screenshot(page, viewport.width);
    }
    const empty = pages.filter(({ runs }) => runs.length === 0).length;
    console.log(`${viewport.width}x${viewport.height} / ${size} runs: first rendered=${firstCount}; offered=${offered}; ` +
      `GETs=${requests.length}; offsets→rows=${pages.map(({ offset, runs }) => `${offset}→${runs.length}`).join(", ")}; empty=${empty}`);
    assert.equal(empty, 0, "Load more must not fetch an empty page");
    assert.equal(firstCount, 199, "render the page without the lookahead");
    assert.equal(offered, size > 199, "offer another page only if there is a lookahead run");
    assert.equal(requests.length, size === 199 ? 1 : 2);
    assert.deepEqual(pages.map(({ offset, limit, runs }) => [offset, limit, runs.length]),
      size === 199 ? [[0, 200, 199]] : [[0, 200, 200], [199, 200, 1]]);
    const expected = first.runs.map(run => `/runs/${run.id}`);
    const rendered = await links.evaluateAll(elements => elements.map(link => link.getAttribute("href")));
    assert.equal(new Set(rendered).size, size, "no duplicate or missing runs");
    assert.deepEqual(rendered, expected, "preserve run order across pages");
    if (size === 200) assert.equal(pages[1].runs[0].id, first.runs[199].id, "load the lookahead as the next run");
    console.log(`PASS ${viewport.width}x${viewport.height} / ${size} runs`);
  } finally {
    await page.close();
  }
}

const directory = await mkdtemp(join(tmpdir(), "aegis-sessions-pagination-"));
const options = {
  cwd: backend,
  env: {
    ...process.env,
    DATABASE_URL: `sqlite:///${join(directory, "test.db")}`,
    AUTH_ENABLED: "false",
    AEGIS_API_KEY: "",
    AEGIS_API_KEY_USER_MAP: "",
    CORS_ORIGINS: new URL(frontend).origin,
    GOOGLE_API_KEY: "test-key",
  },
  stdio: "inherit",
};
let server;
let stopped;
let browser;
try {
  execFileSync(python, ["-m", "alembic", "upgrade", "head"], options);
  execFileSync(python, ["-c", `
from datetime import datetime, timedelta, timezone
import json
import sys

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.db.database import SessionLocal
from app.db.models import Workflow, WorkflowRun, WorkflowVersion

with SessionLocal() as db:
    workflow = Workflow(user_id=DEFAULT_DEV_USER_ID, name="Billing reconciliation")
    version = WorkflowVersion(workflow=workflow, version_number=1, graph_json={})
    db.add(version)
    db.flush()
    now = datetime.now(timezone.utc)
    for index, fixture in enumerate(json.loads(sys.argv[1])):
        for turn in range(1, fixture["size"] + 1):
            timestamp = now - timedelta(seconds=2 * (fixture["size"] - turn) + index)
            db.add(WorkflowRun(
                workflow_version_id=version.id, session_id=fixture["id"],
                input_text=f"Reconcile invoice {turn:03d}",
                status="failed" if fixture["size"] == 200 and turn == 1 else "completed",
                created_at=timestamp, completed_at=timestamp,
            ))
    db.commit()
`, JSON.stringify(fixtures)], options);
  server = spawn(python, ["-m", "uvicorn", "app.main:app", "--port", apiPort, "--no-access-log"], options);
  stopped = once(server, "close");
  await once(server, "spawn");
  for (let attempt = 0; ; attempt++) {
    assert(server.exitCode === null && attempt < 100, "disposable backend did not start");
    const health = await fetch(`http://127.0.0.1:${apiPort}/health`).catch(() => null);
    if (health?.ok) break;
    await delay(100);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    for (const fixture of fixtures) {
      try {
        await checkSession(browser, viewport, fixture);
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      }
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    server?.kill();
    await stopped;
    await rm(directory, { recursive: true, force: true });
  }
}
