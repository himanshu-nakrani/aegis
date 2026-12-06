// With a production frontend and disposable local API (inline execution):
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-review-status.mjs
// Override FRONTEND_ORIGIN or API_ORIGIN to match your servers; set SHOTS_DIR to save screenshots.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const REVIEW_BUTTON = /^(Queue for review|Queued for review|Reviewed|Review skipped)$/;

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

const workflows = [];
let browser;
try {
  const workflow = await request("/api/workflows", "POST", {
    name: `Run review status ${Date.now()}`,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  });
  workflows.push(workflow.id);

  async function completedRun(input_text) {
    const { id } = await request("/api/runs", "POST", { workflow_id: workflow.id, input_text });
    const deadline = Date.now() + 10_000;
    while (true) {
      const { status } = await request(`/api/runs/${id}`);
      if (status === "completed") return id;
      assert(["pending", "queued", "running"].includes(status) && Date.now() < deadline, `Run status: ${status}`);
      await delay(100);
    }
  }
  async function enqueued(input_text) {
    const id = await completedRun(input_text);
    const { task } = await request("/api/annotation/enqueue", "POST", { run_id: id });
    return { id, taskId: task.id };
  }

  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const failures = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
    const button = page.getByRole("button", { name: REVIEW_BUTTON });
    const open = async (id) => {
      await page.goto(`${frontend}/runs/${id}`);
      await button.waitFor();
      await page.waitForLoadState("networkidle");
    };
    const check = async (name, label, disabled) => {
      const actual = { label: (await button.innerText()).trim(), disabled: await button.isDisabled() };
      const ok = actual.label === label && actual.disabled === disabled;
      console.log(`${ok ? "PASS" : "FAIL"} ${width}px ${name}: "${actual.label}"${actual.disabled ? " (disabled)" : ""}`);
      if (!ok) failures.push(`${width}px ${name}`);
    };
    const shoot = async (name) => {
      if (!shots) return;
      const row = page.locator("div.rounded-lg", { has: page.getByText("Rate this run", { exact: true }) }).last();
      await row.screenshot({ path: `${shots}/${name}-${width}.png` });
    };

    const fresh = await completedRun(`Queue then reload at ${width}`);
    await open(fresh);
    await check("unqueued run", "Queue for review", false);
    const posted = page.waitForResponse((r) => r.url() === `${api}/api/annotation/enqueue` && r.request().method() === "POST");
    await button.click();
    const body = await (await posted).json();
    assert.equal(body.created, true);
    await page.getByRole("button", { name: "Queued for review" }).waitFor();
    await check("after clicking", "Queued for review", true);
    await page.reload();
    await button.waitFor();
    await page.waitForLoadState("networkidle");
    await check("after reload", "Queued for review", true);
    await shoot("queued-after-reload");

    const skipped = await enqueued(`Skipped at ${width}`);
    await request(`/api/annotation/${skipped.taskId}/skip`, "POST");
    await open(skipped.id);
    await check("skipped task", "Review skipped", true);
    await shoot("skipped");

    const labeled = await enqueued(`Labeled at ${width}`);
    await request(`/api/annotation/${labeled.taskId}/label`, "POST", { rating: 5 });
    await open(labeled.id);
    await check("labeled task", "Reviewed", true);
    await shoot("labeled");

    const downvoted = await completedRun(`Thumbs down at ${width}`);
    await open(downvoted);
    const feedback = page.waitForResponse((r) => r.url() === `${api}/api/feedback` && r.request().method() === "POST");
    await page.getByRole("button", { name: "Bad result" }).click();
    assert.ok((await (await feedback).json()).annotation, "thumbs-down should auto-enqueue");
    // Load states never re-fire without a navigation, so wait for the label itself.
    await page.getByRole("button", { name: "Queued for review" }).waitFor({ timeout: 5_000 }).catch(() => {});
    await check("after thumbs-down (no reload)", "Queued for review", true);
    await page.close();
  }
  assert.deepEqual(failures, [], "Queue for review button did not reflect the run's review task");
} finally {
  await browser?.close();
  for (const id of workflows) await request(`/api/workflows/${id}`, "DELETE");
}
