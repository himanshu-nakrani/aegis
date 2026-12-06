// With a production frontend and disposable local API (inline execution):
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-status-card.mjs
// Override FRONTEND_ORIGIN or API_ORIGIN to match your servers.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function waitForStatus(id, expected) {
  const deadline = Date.now() + 10_000;
  while (true) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === expected) return;
    assert(
      ["pending", "queued", "running"].includes(status) && Date.now() < deadline,
      `Expected ${expected}, got ${status}`,
    );
    await delay(100);
  }
}

const workflows = [];
const runs = [];
let browser;

async function createRun(needsApproval) {
  const nodes = [
    { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
    ...(needsApproval ? [{ id: "review", data: { nodeType: "human_approval", label: "Review" } }] : []),
    { id: "end", data: { nodeType: "end", label: "End" } },
  ];
  const workflow = await request("/api/workflows", "POST", {
    name: "Run status card regression",
    graph_json: {
      nodes,
      edges: nodes.slice(1).map(({ id }, index) => ({
        id: `${nodes[index].id}-${id}`,
        source: nodes[index].id,
        target: id,
      })),
    },
  });
  workflows.push(workflow.id);
  const { id } = await request("/api/runs", "POST", {
    workflow_id: workflow.id,
    input_text: "Check the Run details status",
  });
  runs.push(id);
  return id;
}

async function checkStatus(id, label, failures) {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    try {
      await page.goto(`${frontend}/runs/${id}`);
      const card = page.locator(".surface-card").filter({ has: page.getByText("Status", { exact: true }) });
      const value = card.getByText(label, { exact: true });
      await value.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const { valueRight, paddingEdge } = await value.evaluate((element) => {
        const card = element.closest(".surface-card");
        const style = getComputedStyle(card);
        const paddingEdge = card.getBoundingClientRect().right
          - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
        const text = document.createRange();
        text.selectNodeContents(element);
        const valueRight = Math.max(...Array.from(text.getClientRects(), (line) => line.right));
        return { valueRight, paddingEdge };
      });
      const fits = valueRight <= paddingEdge + 0.5;
      const result = `${width}px ${label}: value right ${valueRight.toFixed(2)}px, padding edge ${paddingEdge.toFixed(2)}px`;
      console.log(`${fits ? "PASS" : "FAIL"} ${result}`);
      if (!fits) failures.push(result);
    } finally {
      await page.close();
    }
  }
}

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const failures = [];
  const completed = await createRun(false);
  await waitForStatus(completed, "completed");
  await checkStatus(completed, "completed", failures);

  const review = await createRun(true);
  await waitForStatus(review, "awaiting_approval");
  await checkStatus(review, "awaiting approval", failures);
  await request(`/api/runs/${review}`, "DELETE");
  await checkStatus(review, "cancelled", failures);

  assert.deepEqual(failures, [], "Status text crossed the card's padding edge");
} finally {
  const cleanup = await Promise.allSettled([
    browser?.close(),
    (async () => {
      for (const id of runs) {
        const path = `/api/runs/${id}`;
        const { status } = await request(path);
        if (["pending", "queued", "running", "awaiting_approval"].includes(status)) {
          await request(path, "DELETE");
        }
      }
      for (const id of workflows) await request(`/api/workflows/${id}`, "DELETE");
    })(),
  ]);
  for (const result of cleanup) {
    if (result.status === "rejected") throw result.reason;
  }
}
