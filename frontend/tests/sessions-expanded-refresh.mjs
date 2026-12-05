// With the production frontend and a disposable local API running:
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/sessions-expanded-refresh.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotDir = process.env.SCREENSHOT_DIR;

async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

async function completedRun(workflowId, sessionId, input) {
  const { id } = await request("/api/runs", {
    workflow_id: workflowId,
    input_text: input,
    session_id: sessionId,
  });
  const deadline = Date.now() + 10_000;
  while (true) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === "completed") return id;
    assert(["pending", "running"].includes(status) && Date.now() < deadline, `Run status: ${status}`);
    await delay(100);
  }
}

async function checkWidth(browser, workflowId, width, height) {
  const sessionId = `turns-${randomUUID().slice(0, 8)}`;
  const collapsedId = `other-${randomUUID().slice(0, 8)}`;
  const firstId = await completedRun(workflowId, sessionId, "First turn");
  await completedRun(workflowId, collapsedId, "Unrelated first turn");

  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  try {
    const detailSessions = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin === api && url.pathname === "/api/runs" && url.searchParams.has("session_id")) {
        detailSessions.push(url.searchParams.get("session_id"));
      }
    });
    await page.goto(`${frontend}/observability?view=sessions`);
    const toggle = page.getByRole("button", { name: new RegExp(sessionId) });
    const row = page.getByRole("listitem").filter({ has: toggle });
    const status = (count, text) => toggle.getByText(`${count} ${text}`, { exact: true });
    const run = id => row.locator(`a[href="/runs/${id}"]`);

    await status(1, "run").waitFor();
    assert.deepEqual(detailSessions, [], "details must be lazy");
    await toggle.click();
    await run(firstId).waitFor();
    assert.deepEqual(detailSessions, [sessionId]);
    assert.equal(await page.evaluate(() => document.visibilityState), "visible");

    const secondId = await completedRun(workflowId, sessionId, "Second turn");
    await completedRun(workflowId, collapsedId, "Unrelated second turn");

    // Wait for the real summary poll without reloading or toggling the session.
    await status(2, "runs").waitFor({ timeout: 75_000 });
    await status(2, "completed").waitFor();
    const collapsed = page.getByRole("button", { name: new RegExp(collapsedId) });
    await collapsed.getByText("2 runs", { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    try {
      await run(secondId).waitFor({ timeout: 5_000 });
      assert.equal(await row.getByRole("link", { name: "Open", exact: true }).count(), 2);
      assert.deepEqual(detailSessions, [sessionId, sessionId], "refresh only the expanded session");
      console.log(`PASS ${width}px: summary and expanded list show both turns (2 detail GETs, none for collapsed session)`);
    } catch (error) {
      const visibleTurns = await row.getByRole("link", { name: "Open", exact: true }).count();
      console.error(`FAIL ${width}px: summary shows 2 completed / 2 runs, expanded list shows ${visibleTurns} turn(s) (${detailSessions.length} detail GETs)`);
      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `sessions-${width}.png`) });
      await page.reload();
      await toggle.click();
      await run(secondId).waitFor();
      console.log(`CONTROL ${width}px: reload and expand shows both turns`);
      throw error;
    }
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `sessions-${width}.png`) });
  } finally {
    await page.close();
  }
}

const workflow = await request("/api/workflows", {
  name: "Session refresh test",
  graph_json: {
    nodes: [
      { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
      { id: "end", data: { nodeType: "end", label: "End" } },
    ],
    edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
  },
});
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const results = await Promise.allSettled([
    checkWidth(browser, workflow.id, 1440, 900),
    checkWidth(browser, workflow.id, 390, 844),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error(result.reason);
      process.exitCode = 1;
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    const response = await fetch(`${api}/api/workflows/${workflow.id}`, { method: "DELETE" });
    assert.equal(response.status, 204, "delete the test workflow and runs");
  }
}
