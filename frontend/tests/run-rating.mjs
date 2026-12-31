// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-rating.mjs
// For a custom frontend API target, set API_ORIGIN to match NEXT_PUBLIC_API_URL.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const feedback = `${api}/api/feedback`;
async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

const workflow = await request("/api/workflows", {
  name: "Run rating regression",
  graph_json: {
    nodes: [
      { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
      { id: "end", data: { nodeType: "end", label: "End" } },
    ],
    edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
  },
});
async function completedRun(input_text) {
  const { id } = await request("/api/runs", { workflow_id: workflow.id, input_text });
  const deadline = Date.now() + 10_000;
  while (true) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === "completed") return id;
    assert(["pending", "running"].includes(status) && Date.now() < deadline, `Run status: ${status}`);
    await delay(100);
  }
}
const id = await completedRun("Check run rating");
const otherId = await completedRun("Unrelated run");
const runFeedbackPath = `/api/feedback/run/${id}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const page = await browser.newPage();
  const good = page.getByRole("button", { name: "Good result" });
  const bad = page.getByRole("button", { name: "Bad result" });
  const retryError = page.getByText("Couldn't load run rating");
  await page.route(api + runFeedbackPath, route => route.fulfill({
    status: 403,
    headers: { "Access-Control-Allow-Origin": frontend },
    json: { detail: "Simulated unavailable rating lookup" },
  }), { times: 1 });
  await page.goto(`${frontend}/runs/${id}`);
  await retryError.waitFor();
  assert(await good.isDisabled() && await bad.isDisabled());
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await good.click({ trial: true });
  assert(await bad.isEnabled());

  let releasePost;
  const holdPost = new Promise(resolve => { releasePost = resolve; });
  await page.route(feedback, async route => {
    await holdPost;
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.abort("failed");
  }, { times: 1 });
  const posting = page.waitForRequest(r => r.url() === feedback && r.method() === "POST");
  await good.click();
  await posting;
  const openFromObservability = async runId => {
    await page.getByRole("link", { name: "Observability", exact: true }).last().click();
    await page.locator(`a[href="/runs/${runId}"]`).first().click();
    await page.waitForURL(`**/runs/${runId}`);
  };
  await openFromObservability(otherId);
  await bad.click({ trial: true });
  const loaded = page.waitForResponse(r => r.url() === api + runFeedbackPath && r.ok());
  await openFromObservability(id);
  await loaded;
  await good.waitFor();
  assert.equal(await good.getAttribute("aria-pressed"), "true");
  assert(await good.isDisabled() && await bad.isDisabled());
  console.log("PASS: a pending vote blocks only its own run, even after client navigation");

  const reconciled = page.waitForResponse(r => r.url() === api + runFeedbackPath && r.ok());
  releasePost();
  await reconciled;
  await page.getByText("Failed to fetch", { exact: true }).waitFor();
  assert.equal(await good.getAttribute("aria-pressed"), "true");
  assert(await good.isDisabled() && await bad.isDisabled());

  await request("/api/feedback", { run_id: id, rating: -1, node_id: "trigger" });
  await page.reload();
  await page.waitForFunction(() =>
    document.querySelector('[aria-label="Rate this run"] button[aria-pressed="true"]') !== null
  );
  assert.equal(await good.getAttribute("aria-pressed"), "true");
  assert(await good.isDisabled() && await bad.isDisabled());
  assert.deepEqual((await request(runFeedbackPath)).filter(row => row.node_id === null).map(row => row.rating), [1]);
  console.log("PASS: Retry unlocks unrated run; lost POST response reconciles saved rating; reload ignores newer node vote");
} finally {
  await browser.close();
}
