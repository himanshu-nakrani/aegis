// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/virtual-list-filter.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR (existing directory).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const rowHeight = 48;
const midList = 750;
const allCount = 40;
const issuesCount = 28;

function readWindow(list) {
  return list.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    const rendered = element.firstElementChild.firstElementChild;
    const rows = [...rendered.querySelectorAll('a[href^="/runs/"]')];
    return {
      scrollTop: element.scrollTop,
      maxScrollTop: element.scrollHeight - element.clientHeight,
      offset: new DOMMatrix(getComputedStyle(rendered).transform).m42,
      visible: rows.filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > top && rect.top < bottom;
      }).length,
      first: rows[0]?.getAttribute("href"),
    };
  });
}

function assertWindow(state, runs, expectedScrollTop) {
  const startIndex = Math.max(0, Math.floor(expectedScrollTop / rowHeight) - 1);
  assert(state.visible > 0, "at least one run must intersect the list viewport");
  assert.equal(state.scrollTop, expectedScrollTop, "DOM scroll position");
  assert.equal(state.offset, startIndex * rowHeight, "rendered window offset");
  assert.equal(state.first, `/runs/${runs[startIndex]}`, "first rendered run");
}

async function waitForOffset(page, list, offset) {
  const element = await list.elementHandle();
  await page.waitForFunction(({ element, offset }) => {
    const rendered = element.firstElementChild?.firstElementChild;
    return rendered && new DOMMatrix(getComputedStyle(rendered).transform).m42 === offset;
  }, { element, offset });
}

async function scrollList(page, list, top) {
  await list.evaluate((element, y) => { element.scrollTop = y; }, top);
  await waitForOffset(page, list, Math.max(0, Math.floor(top / rowHeight) - 1) * rowHeight);
}

async function check(browser, width, height, term) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  try {
    await page.goto(`${frontend}/observability?view=triage`, { waitUntil: "load" });
    const history = page.getByRole("region", { name: "Run history" });
    const list = history.locator('div[tabindex="0"]');
    const all = history.getByRole("button", { name: "All runs", exact: true });
    const search = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/observability/runs" && url.searchParams.get("search") === term;
    });
    await history.getByRole("textbox", { name: "Search all runs" }).fill(term);
    const { recent_runs } = await (await search).json();
    const runs = recent_runs.map((run) => run.run_id);
    const issues = recent_runs.filter((run) => run.status === "failed").map((run) => run.run_id);
    await history.getByText(`${allCount} matching runs`, { exact: true }).waitFor();
    await scrollList(page, list, midList);
    const before = await readWindow(list);
    assertWindow(before, runs, midList);
    await all.click();
    assert.deepEqual(await readWindow(list), before, "unchanged filter retains its scroll window");

    await history.getByRole("button", { name: "Issues", exact: true }).click();
    const footer = `${issuesCount} of ${allCount} matches`;
    await history.getByText(footer, { exact: true }).waitFor();
    await waitForOffset(page, list, 0);
    const filtered = await readWindow(list);
    assert(midList < filtered.maxScrollTop, "the browser must not clamp the starting scroll position");
    console.log(`${width}px: All visible=${before.visible} scrollTop=${before.scrollTop} offset=${before.offset}; Issues visible=${filtered.visible} scrollTop=${filtered.scrollTop} offset=${filtered.offset} maxScrollTop=${filtered.maxScrollTop}; ${footer}`);
    if (screenshots) await history.screenshot({ path: join(screenshots, `virtual-list-${width}.png`) });

    await scrollList(page, list, 480);
    const rescrolled = await readWindow(list);
    assertWindow(rescrolled, issues, 480);
    console.log(`CONTROL ${width}px: unchanged All retains its window; scrolling Issues renders ${rescrolled.visible} visible rows at offset=${rescrolled.offset}`);
    assertWindow(filtered, issues, 0);
    console.log(`PASS ${width}px: changing item count resets both scroll position and rendered window`);
  } finally {
    await page.close();
  }
}

const term = `ScoutVL-${randomUUID().slice(0, 8)}`;
let browser;
let workflowId;
try {
  for (let i = 0; i < allCount; i++) {
    const status = i < issuesCount ? "failed" : "completed";
    const response = await fetch(`${api}/v1/ingest/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow_name: "VirtualList regression " + term, input: `${term} ${i}`, status }),
    });
    assert.equal(response.status, 201, `ingest fixture ${i}`);
    workflowId = (await response.json()).workflow_id;
  }
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await check(browser, width, height, term);
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${width}px:`, error);
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflowId) {
      const response = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
      assert.equal(response.status, 204, "delete fixture workflow and its runs");
    }
  }
}
