// With a production frontend and disposable local API (inline execution):
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/run-review-lookup-error.mjs
// Override FRONTEND_ORIGIN or API_ORIGIN to match your servers; set SHOTS_DIR to save screenshots.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const enqueueUrl = `${api}/api/annotation/enqueue`;

async function request(path, method = "GET", payload) {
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

async function completedRun(workflowId) {
  const { id } = await request("/api/runs", "POST", {
    workflow_id: workflowId,
    input_text: "Review lookup evidence",
  });
  const deadline = Date.now() + 10_000;
  while (true) {
    const run = await request(`/api/runs/${id}`);
    if (run.status === "completed") return run;
    assert(["pending", "queued", "running"].includes(run.status) && Date.now() < deadline, `Run status: ${run.status}`);
    await delay(100);
  }
}

const workflows = [];
const failures = [];
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const width of [1440, 390]) {
    const workflow = await request("/api/workflows", "POST", {
      name: `Review lookup ${width} ${Date.now()}`,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    workflows.push(workflow.id);
    const run = await completedRun(workflow.id);
    const lookupPath = `/api/annotation/queue?run_id=${run.id}&limit=1`;
    let lookupUrl = api + lookupPath;
    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 900 },
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    try {
      await page.clock.setFixedTime(new Date(Date.parse(run.completed_at) + 10_000));
      const queue = page.getByRole("button", { name: "Queue for review", exact: true });
      const queued = page.getByRole("button", { name: "Queued for review", exact: true });
      const error = page.getByText("Couldn't load review status", { exact: true });
      const retry = error.locator("..").getByRole("button", { name: "Retry", exact: true });
      const waitForLookup = (status, count = 1) => page.waitForResponse((response) =>
        response.url() === lookupUrl && response.request().method() === "GET" &&
        response.status() === status && --count === 0,
      );
      const render = () => page.evaluate(() => new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ));
      let enqueuePosts = 0;
      page.on("request", (req) => {
        if (req.url() === enqueueUrl && req.method() === "POST") enqueuePosts += 1;
      });
      let fault = false;
      let retryGate;
      const interceptLookup = async (route) => {
        if (route.request().method() === "GET") {
          if (fault) {
            return route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
              json: { detail: "Review lookup temporarily unavailable" },
            });
          }
          if (retryGate) await retryGate;
        }
        await route.continue();
      };
      const report = (passed, result) => {
        if (!passed) failures.push(result);
        console.log(`${passed ? "PASS" : "FAIL"} ${width}px ${result}`);
      };
      const recoverWithRetry = async (postsBeforeRetry) => {
        fault = false;
        let releaseRetry;
        retryGate = new Promise((resolve) => { releaseRetry = resolve; });
        const recovered = waitForLookup(200);
        try {
          await Promise.all([
            page.waitForRequest((req) => req.method() === "GET" && req.url() === lookupUrl),
            retry.click(),
          ]);
          await render();
          assert(await retry.isVisible(), "Retry must remain visible while the lookup is in flight");
          assert(await queue.isDisabled(), "Enqueue must remain disabled while the lookup is in flight");
        } finally {
          releaseRetry();
          retryGate = undefined;
        }
        await recovered;
        await queued.waitFor();
        assert(await queued.isDisabled());
        assert.equal(await error.count(), 0);
        assert.equal(enqueuePosts, postsBeforeRetry, "Retry must not enqueue");
      };
      await page.route(lookupUrl, interceptLookup);

      const [empty] = await Promise.all([waitForLookup(200), page.goto(`${frontend}/runs/${run.id}`)]);
      assert.deepEqual((await empty.json()).items, []);
      await queue.click({ trial: true });
      console.log(`PASS ${width}px successful empty lookup enables Queue for review`);

      fault = true;
      const posted = page.waitForResponse((response) =>
        response.url() === enqueueUrl && response.request().method() === "POST" && response.ok(),
      );
      const [enqueue] = await Promise.all([posted, waitForLookup(503, 3), queue.click()]);
      const { created, task } = await enqueue.json();
      assert.equal(created, true);
      await queued.waitFor();
      await render();
      assert(await queued.isDisabled(), "Cached queued status must keep enqueue disabled");
      assert(!(await error.isVisible()), "Cached queued status should not show an unknown-status error");
      console.log(`PASS ${width}px cached Queued for review survives three background 503s`);

      await page.mouse.move(0, 0);
      await Promise.all([waitForLookup(503, 3), page.reload()]);
      await queue.waitFor();
      await render();
      const { items } = await request(lookupPath);
      assert.deepEqual(items.map(({ id, status }) => ({ id, status })), [{ id: task.id, status: "pending" }]);
      if (shots) await page.screenshot({ path: `${shots}/review-status-lookup-error-${width}.png`, animations: "disabled" });

      const disabled = await queue.isDisabled();
      const retryVisible = await retry.isVisible();
      const postsBeforeFaultClick = enqueuePosts;
      // Native click also exercises the disabled button, without waiting for it to become enabled.
      await queue.evaluate((button) => button.click());
      await render();
      const faultPosts = enqueuePosts - postsBeforeFaultClick;
      report(disabled && retryVisible && faultPosts === 0,
        `three lookup 503s, real task pending: Queue for review ${disabled ? "disabled" : "enabled"}, Retry ${retryVisible ? "visible" : "missing"}, ${faultPosts} enqueue POST(s)`);
      fault = false;
      if (retryVisible) {
        await recoverWithRetry(postsBeforeFaultClick);
        console.log(`PASS ${width}px Retry stayed visible in flight, then restored disabled Queued for review without reload or POST`);
      }

      await Promise.all([waitForLookup(200), page.reload()]);
      await queued.waitFor();
      assert(await queued.isDisabled());
      assert.equal(await error.count(), 0);
      console.log(`PASS ${width}px healthy reload shows disabled Queued for review`);
      if (shots) await page.screenshot({ path: `${shots}/review-status-lookup-control-${width}.png`, animations: "disabled" });

      const downvoted = await completedRun(workflow.id);
      await page.unroute(lookupUrl, interceptLookup);
      const downvotedLookupPath = `/api/annotation/queue?run_id=${downvoted.id}&limit=1`;
      lookupUrl = api + downvotedLookupPath;
      await page.route(lookupUrl, interceptLookup);
      const [initial] = await Promise.all([waitForLookup(200), page.goto(`${frontend}/runs/${downvoted.id}`)]);
      assert.deepEqual((await initial.json()).items, []);
      await queue.click({ trial: true });

      fault = true;
      const failuresExhausted = waitForLookup(503, 3);
      const feedback = page.waitForResponse((response) =>
        response.url() === `${api}/api/feedback` && response.request().method() === "POST" && response.ok(),
      );
      const [vote] = await Promise.all([
        feedback, waitForLookup(503), page.getByRole("button", { name: "Bad result", exact: true }).click(),
      ]);
      assert((await vote.json()).annotation, "Thumbs-down must auto-enqueue the run");
      await render();
      const disabledWhileFetching = await queue.isDisabled();
      await failuresExhausted;
      await render();
      const { items: autoEnqueued } = await request(downvotedLookupPath);
      assert.equal(autoEnqueued[0]?.status, "pending");
      const disabledAfterFailure = await queue.isDisabled();
      const emptyCacheRetry = await retry.isVisible();
      report(disabledWhileFetching && disabledAfterFailure && emptyCacheRetry,
        `cached empty, then thumbs-down auto-enqueued: Queue for review ${disabledWhileFetching ? "disabled" : "enabled"} during refresh and ${disabledAfterFailure ? "disabled" : "enabled"} after three 503s, Retry ${emptyCacheRetry ? "visible" : "missing"}`);
      if (emptyCacheRetry) {
        await recoverWithRetry(enqueuePosts);
        console.log(`PASS ${width}px Retry after cached-empty failure restored Queued for review`);
      }
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, [], "Unknown review status must disable enqueue and offer a scoped Retry");
} finally {
  await browser?.close();
  for (const id of workflows) await request(`/api/workflows/${id}`, "DELETE");
}
