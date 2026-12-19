// Run with the frontend and a disposable local API running.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/review-queue-pagination-boundary.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const workflowName = `Support triage ${randomUUID().slice(0, 8)}`;
let workflowId;

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function ingest(index) {
  const run = await request("/v1/ingest/runs", "POST", {
    workflow_name: workflowName,
    status: "completed",
    input: `Triage support escalation ${index}`,
  });
  workflowId = run.workflow_id;
  return run.run_id;
}

async function checkQueue(browser, viewport, size) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  page.setDefaultNavigationTimeout(30_000);
  const requests = [];
  const isFilteredQueueGet = (request) => {
    const url = new URL(request.url());
    return request.method() === "GET" && url.pathname === "/api/annotation/queue" &&
      url.searchParams.get("workflow_id") === workflowId &&
      url.searchParams.get("status") === "pending";
  };
  page.on("request", (request) => {
    if (isFilteredQueueGet(request)) requests.push(request);
  });
  const waitForOffset = (offset) => page.waitForResponse((response) =>
    isFilteredQueueGet(response.request()) &&
    new URL(response.url()).searchParams.get("offset") === String(offset));
  const capture = async (label) => {
    if (!screenshots) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: join(screenshots, `${size}-${viewport.width}x${viewport.height}-${label}.png`),
      animations: "disabled",
    });
  };

  try {
    await page.goto(`${frontend}/observability?view=review`, { waitUntil: "domcontentloaded" });
    const queue = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Review queue", exact: true }),
    });
    await queue.getByText(/^\d+ items/).waitFor();
    const filter = page.getByRole("combobox", { name: "Workflow filter" });
    await filter.click();
    const option = page.getByRole("option", { name: `[external] ${workflowName}`, exact: true });
    await option.waitFor();
    const [first] = await Promise.all([
      waitForOffset(0),
      option.press("Enter"),
    ]);
    assert.equal(first.status(), 200);
    const initialCount = Math.min(size, 50);
    await queue.getByText(size > 50 ? `${size} items · showing 50` : `${size} items`, { exact: true }).waitFor();
    if (size === 0) await queue.getByText("Nothing to review", { exact: true }).waitFor();
    const rows = queue.getByRole("listitem");
    const more = queue.getByRole("button", { name: /^Load more/ });
    const firstRowCount = await rows.count();
    const offered = await more.isVisible();
    if (size === 50 || size === 51) {
      await queue.evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
      await capture("first");
    }

    // Exercise the extra click on unfixed main as well as normal pagination.
    if (offered) {
      assert.equal(await more.textContent(), `Load more (50 of ${size})`);
      await Promise.all([waitForOffset(50), more.click()]);
      await more.or(queue.getByRole("button", { name: "Loading…", exact: true })).waitFor({ state: "hidden" });
    }
    if (size > 50) await queue.getByText(`${size} items`, { exact: true }).waitFor();

    let pages;
    do {
      pages = await Promise.all(requests.map(async (request) => {
        const response = await request.response();
        assert(response, `No response for ${request.url()}`);
        assert.equal(response.status(), 200);
        const { items, total } = await response.json();
        return { offset: Number(new URL(request.url()).searchParams.get("offset")), rows: items.length, total };
      }));
      await delay(800);
    } while (requests.length !== pages.length);

    const emptyExtras = pages.filter(({ offset, rows }) => offset > 0 && rows === 0).length;
    console.log(`${viewport.width}x${viewport.height} / ${size} items: offered=${offered}; ` +
      `GETs=${pages.length}; offset→rows/total=${pages.map(({ offset, rows, total }) => `${offset}→${rows}/${total}`).join(", ")}; ` +
      `empty extra GETs=${emptyExtras}`);
    if (size >= 50) {
      await queue.evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
      await capture("settled");
    }
    assert.equal(firstRowCount, initialCount, "render the first page");
    assert.equal(await rows.count(), size, "render every queued item");
    assert.equal(offered, size > 50, "offer Load more only when items remain");
    assert.equal(emptyExtras, 0, "do not fetch an empty extra page");
    assert.deepEqual(pages, [
      { offset: 0, rows: initialCount, total: size },
      ...(size > 50 ? [{ offset: 50, rows: size - 50, total: size }] : []),
    ]);
    assert.equal(await more.count(), 0, "stop offering pages once all items are shown");
    const renderedInputs = await rows.getByText(/^Triage support escalation /).allTextContents();
    assert.equal(new Set(renderedInputs).size, size, "no duplicate or missing runs");
    console.log(`PASS ${viewport.width}x${viewport.height} / ${size} items`);
  } finally {
    await page.close();
  }
}

let browser;
try {
  const firstRun = await ingest(1);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const size of [0, 50, 51]) {
    if (size === 50) {
      for (let index = 1; index <= size; index++) {
        await request("/api/annotation/enqueue", "POST", {
          run_id: index === 1 ? firstRun : await ingest(index),
          priority: size - index + 1,
        });
      }
    } else if (size === 51) {
      await request("/api/annotation/enqueue", "POST", { run_id: await ingest(size) });
    }
    for (const viewport of viewports) {
      try {
        await checkQueue(browser, viewport, size);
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
    if (workflowId) await request(`/api/workflows/${workflowId}`, "DELETE");
  }
}
