// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-search-filter.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR (existing directory),
//           CAPTURE_BEFORE=1 (screenshot the broken state before asserting).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const captureBefore = process.env.CAPTURE_BEFORE === "1";
const newerCompletedCount = 55;

async function post(path, payload, expectedStatus = 200) {
  const response = await fetch(api + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, expectedStatus, `POST ${path}: ${await response.clone().text()}`);
  return response.json();
}

async function deleteWorkflow(id) {
  const response = await fetch(`${api}/api/workflows/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204, "delete fixture workflow and its runs");
}

async function waitForRunStatus(runId, expectedStatus) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${api}/api/runs/${runId}`);
    assert.equal(response.status, 200, `GET /api/runs/${runId}`);
    const run = await response.json();
    if (run.status === expectedStatus) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Run ${runId} did not reach status ${expectedStatus}`);
}

async function seedRuns() {
  const term = `SearchCap-${randomUUID().slice(0, 8)}`;
  const workflowName = `RunSearchFilter ${term}`;
  const workflowIds = [];
  try {
    const failed = await post("/v1/ingest/runs", {
      workflow_name: workflowName,
      input: `${term} older-failed`,
      status: "failed",
    }, 201);
    workflowIds.push(failed.workflow_id);

    // Real active run paused in awaiting_approval via a human_approval node.
    const activeWorkflow = await post("/api/workflows", {
      name: `RunSearchActive ${term}`,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "review", data: { nodeType: "human_approval", label: "Approval" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [
          { id: "trigger-review", source: "trigger", target: "review" },
          { id: "review-end", source: "review", target: "end" },
        ],
      },
    });
    workflowIds.push(activeWorkflow.id);
    const activeRun = await post("/api/runs", {
      workflow_id: activeWorkflow.id,
      input_text: `${term} older-active`,
    });
    await waitForRunStatus(activeRun.id, "awaiting_approval");

    // SQLite created_at has 1-second resolution; wait >1s so newer completed
    // runs strictly sort ahead of the older failed/active runs.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    for (let i = 0; i < newerCompletedCount; i++) {
      await post("/v1/ingest/runs", {
        workflow_name: workflowName,
        input: `${term} newer-completed-${i}`,
        status: "completed",
      }, 201);
    }
    return {
      term,
      workflowIds,
      failedRunId: failed.run_id,
      activeRunId: activeRun.id,
    };
  } catch (error) {
    for (const id of workflowIds) await deleteWorkflow(id);
    throw error;
  }
}

async function check(browser, width, height, fixture) {
  const { term, failedRunId, activeRunId } = fixture;
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  try {
    await page.goto(`${frontend}/observability?view=triage`, { waitUntil: "load" });
    const history = page.getByRole("region", { name: "Run history" });
    const searchBox = history.getByRole("textbox", { name: "Search all runs" });
    const allBtn = history.getByRole("button", { name: "All runs", exact: true });
    const issuesBtn = history.getByRole("button", { name: "Issues", exact: true });
    const activeBtn = history.getByRole("button", { name: "Active", exact: true });

    // Unsearched recent view stays capped at 20 most recent runs.
    await history.getByText(/20 most recent of \d+ runs/).waitFor();

    // 1. Search with All runs: returns newest 50 and notes more matches exist.
    const allRespPromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/observability/runs" && url.searchParams.get("search") === term;
    });
    await searchBox.fill(term);
    await allRespPromise;

    if (captureBefore) {
      await issuesBtn.click();
      await history.getByText("No matching runs", { exact: true }).waitFor();
      if (screenshots) {
        await history.screenshot({ path: join(screenshots, `before-issues-${width}.png`) });
      }
      console.log(`CAPTURED BEFORE ${width}px: Issues shows "No matching runs"`);
    }

    await allBtn.click();
    await history.getByText("50 most recent matching runs (more exist)", { exact: true }).waitFor();

    // 2. Switch to Issues: older failed run surfaces before the 50-hit cut.
    const issuesRespPromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/observability/runs" &&
        url.searchParams.get("search") === term &&
        url.searchParams.get("filter") === "failed"
      );
    });
    await issuesBtn.click();
    const issuesJson = await (await issuesRespPromise).json();
    assert.equal(issuesJson.has_more, false, "only 1 matching issue exists");
    await history.locator(`a[href="/runs/${failedRunId}"]`).waitFor();
    await history.getByText("1 matching issue", { exact: true }).waitFor();
    if (screenshots && !captureBefore) {
      await history.screenshot({ path: join(screenshots, `after-issues-${width}.png`) });
    }

    // 3. Switch to Active: older active run surfaces before the 50-hit cut.
    const activeRespPromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/observability/runs" &&
        url.searchParams.get("search") === term &&
        url.searchParams.get("filter") === "running"
      );
    });
    await activeBtn.click();
    const activeJson = await (await activeRespPromise).json();
    assert.equal(activeJson.has_more, false, "only 1 matching active run exists");
    await history.locator(`a[href="/runs/${activeRunId}"]`).waitFor();
    await history.getByText("1 matching active run", { exact: true }).waitFor();

    // 4. Clearing search restores the unsearched recent view.
    await allBtn.click();
    await searchBox.fill("");
    await history.getByText(/20 most recent of \d+ runs/).waitFor();

    console.log(`PASS ${width}px: Issues and Active searches find older runs past the 50-hit cut`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let fixture;
try {
  fixture = await seedRuns();
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await check(browser, width, height, fixture);
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${width}px:`, error);
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    if (fixture) {
      for (const id of fixture.workflowIds) await deleteWorkflow(id);
    }
  }
}
