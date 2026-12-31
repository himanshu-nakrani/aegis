// Run against a production frontend and a disposable real API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/publish-refresh-home.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const workflows = "/api/workflows";
const graph = {
  nodes: [
    { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
    { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
};

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function verify(browser, viewport, entry) {
  let workflow;
  let page;
  try {
    workflow = await request(workflows, "POST", { name: "Intake review", graph_json: graph });
    const workflowPath = `${workflows}/${workflow.id}`;
    const canvasPath = `/workflows/${workflow.id}`;
    page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    const listUrl = api + workflows;
    const initialList = page.waitForResponse((response) =>
      response.url() === listUrl && response.request().method() === "GET" && response.ok()
    );
    const cacheWindowStartedAt = Date.now();
    await page.goto(frontend);
    const initialWorkflows = await (await initialList).json();
    assert(initialWorkflows.some((item) => item.id === workflow.id && !item.published));
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);

    const library = page.getByRole("region", { name: "Workflow library" });
    const row = library.locator(`a[href="${canvasPath}"]`);
    const filters = library.getByRole("group", { name: "Filter workflows" });
    const live = filters.getByRole("button", { name: /^Live / });
    const review = filters.getByRole("button", { name: /^In review / });
    const count = async (filter) => Number(await filter.locator("span").textContent());
    await row.getByText("In review", { exact: true }).waitFor();
    const liveBefore = await count(live);
    const reviewBefore = await count(review);
    await row.click();
    await page.waitForURL(frontend + canvasPath);
    const canvasHeader = page.locator("main header");
    if (entry === "header") {
      await canvasHeader.getByRole("button", { name: "Publish", exact: true }).click();
      await page.getByText("Published v1", { exact: true }).waitFor();
      const deploy = page.getByRole("dialog", { name: "Publish & Deploy" });
      await deploy.getByRole("button", { name: "Close", exact: true }).click();
      await deploy.waitFor({ state: "hidden" });
    } else {
      const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
      await page.locator(".react-flow__node").first().waitFor();
      if (await show.isVisible()) await show.click();
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByTitle(/^Publish v1 —/).click();
      await page.getByText(/^v1 published —/).waitFor();
    }
    assert.equal((await request(`${workflowPath}/published`, "GET")).published_version_number, 1);

    await canvasHeader.getByRole("link", { name: "Aegis", exact: true }).click();
    await page.waitForURL(frontend + "/");
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin, "Expected client-side navigation");

    try {
      await row.getByText("Live", { exact: true }).waitFor({ timeout: 3_000 });
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
    }
    const rowLive = (await row.getByText("Live", { exact: true }).count()) === 1;
    const rowInReview = (await row.getByText("In review", { exact: true }).count()) === 1;
    const liveAfter = await count(live);
    const reviewAfter = await count(review);
    const cacheAge = Date.now() - cacheWindowStartedAt;
    assert(cacheAge < 30_000, `Initial workflow list is ${cacheAge}ms old; cannot test a fresh cache`);
    const pass = rowLive && liveAfter === liveBefore + 1 && reviewAfter === reviewBefore - 1;
    const badge = rowLive ? "Live" : rowInReview ? "In review" : "missing";
    const result = `${viewport.width}px ${entry}: ${pass ? "PASS" : "FAIL"} — backend v1, row ${badge}, Live ${liveBefore} → ${liveAfter}, In review ${reviewBefore} → ${reviewAfter}, cache age ≤${cacheAge}ms`;
    console.log(result);
    if (evidence) {
      await page.screenshot({ path: `${evidence}/publish-${entry}-${viewport.width}.png`, fullPage: true, animations: "disabled" });
    }
    if (!pass) {
      await page.reload();
      await row.getByText("Live", { exact: true }).waitFor();
      assert.equal(await count(live), liveBefore + 1);
      assert.equal(await count(review), reviewBefore - 1);
      console.log(`${viewport.width}px ${entry}: hard-reload control shows the correct Live state`);
    }
    return pass ? null : result;
  } finally {
    try {
      await page?.close();
    } finally {
      if (workflow) await request(`${workflows}/${workflow.id}`, "DELETE");
    }
  }
}

const failures = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    for (const entry of ["header", "versions"]) {
      const failure = await verify(browser, viewport, entry);
      if (failure) failures.push(failure);
    }
  }
} finally {
  await browser.close();
}
assert.equal(failures.length, 0, failures.join("\n"));
