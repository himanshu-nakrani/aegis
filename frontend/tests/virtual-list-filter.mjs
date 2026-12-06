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
  assert(state.visible > 0, "at least one run must intersect the list viewport");
  assert.equal(state.scrollTop, expectedScrollTop, "DOM scroll position");
  assert.equal(state.offset, windowOffset(expectedScrollTop), "rendered window offset");
  if (runs) assert.equal(state.first, `/runs/${runs[state.offset / rowHeight]}`, "first rendered run");
}

const windowOffset = (top) => Math.max(0, Math.floor(top / rowHeight) - 1) * rowHeight;

async function waitForOffset(page, list, offset) {
  const element = await list.elementHandle();
  await page.waitForFunction(({ element, offset }) => {
    const rendered = element.firstElementChild?.firstElementChild;
    return rendered && new DOMMatrix(getComputedStyle(rendered).transform).m42 === offset;
  }, { element, offset });
}

async function scrollList(page, list, top) {
  await list.evaluate((element, y) => { element.scrollTop = y; }, top);
  await waitForOffset(page, list, windowOffset(top));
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

async function withIngestedRuns(total, failed, check) {
  const term = `ScoutVL-${randomUUID().slice(0, 8)}`;
  let workflowId;
  try {
    for (let i = 0; i < total; i++) {
      const { workflow_id } = await post("/v1/ingest/runs", {
        workflow_name: "VirtualList regression " + term,
        input: `${term} ${i}`,
        status: i < failed ? "failed" : "completed",
      }, 201);
      workflowId = workflow_id;
    }
    await check(term);
  } finally {
    if (workflowId) await deleteWorkflow(workflowId);
  }
}

async function checkLive(browser, width, height) {
  const count = 14;
  const top = 90;
  await withIngestedRuns(count, count, async () => {
    const { id } = await post("/api/workflows", {
      name: "VirtualList live run",
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "parse", data: { nodeType: "json_parse", label: "Parse JSON" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [
          { id: "trigger-parse", source: "trigger", target: "parse" },
          { id: "parse-end", source: "parse", target: "end" },
        ],
      },
    });
    try {
      const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
      page.setDefaultTimeout(8_000);
      try {
        await page.goto(`${frontend}/observability?view=triage`, { waitUntil: "load" });
        await page.getByText("Live updates", { exact: true }).waitFor();
        const history = page.getByRole("region", { name: "Run history" });
        const list = history.locator('div[tabindex="0"]');
        await history.getByRole("button", { name: "Issues", exact: true }).click();
        await history.getByText(`${count} of ${count} recent runs`, { exact: true }).waitFor();
        await scrollList(page, list, top);
        const before = await readWindow(list);
        assertWindow(before, null, top);

        const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/observability/summary");
        const { id: runId } = await post("/api/runs", { workflow_id: id, input_text: "not JSON" });
        const { recent_runs } = await (await refreshed).json();
        assert(recent_runs.some((run) => run.run_id === runId && run.status === "failed"), "terminal SSE refetch includes the new failed run");
        await history.getByText(`${count + 1} of ${count + 1} recent runs`, { exact: true }).waitFor();
        const after = await readWindow(list);
        console.log(`${width}px live Issues ${count} → ${count + 1}: visible=${before.visible} → ${after.visible}, scrollTop=${before.scrollTop} → ${after.scrollTop}, offset=${before.offset} → ${after.offset}`);
        assertWindow(after, null, top);
        console.log(`PASS ${width}px: live Issues update preserves the scroll window`);
      } finally {
        await page.close();
      }
    } finally {
      await deleteWorkflow(id);
    }
  });
}

async function eachWidth(label, check) {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await check(width, height);
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${width}px ${label}:`, error);
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  await withIngestedRuns(allCount, issuesCount, (term) =>
    eachWidth("filter", (width, height) => check(browser, width, height, term))
  );
  await eachWidth("live Issues", (width, height) => checkLive(browser, width, height));
} finally {
  await browser.close();
}
