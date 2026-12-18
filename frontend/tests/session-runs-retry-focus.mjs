// With the frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/session-runs-retry-focus.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN and SCREENSHOT_PREFIX.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const runsPath = "/api/runs";

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function seedSession(sessionId, count, workflowIds) {
  for (let turn = 1; turn <= count; turn++) {
    const { workflow_id } = await request("/v1/ingest/runs", "POST", {
      workflow_name: `Support assistant ${sessionId}`,
      session_id: sessionId,
      input: `Support conversation turn ${turn}`,
    });
    workflowIds.add(workflow_id);
  }
}

const isSessionRunsGet = (request, sessionId) => {
  const url = new URL(request.url());
  return request.method() === "GET" && url.pathname === runsPath &&
    url.searchParams.get("session_id") === sessionId;
};

const offset = request => Number(new URL(request.url()).searchParams.get("offset"));
const fail = (route, status) => route.fulfill({
  status,
  headers: { "access-control-allow-origin": new URL(frontend).origin },
  json: { detail: "Session runs temporarily unavailable" },
});

function sessionRow(page, sessionId) {
  const toggle = page.getByRole("button").filter({ has: page.getByText(sessionId, { exact: true }) });
  const row = page.getByRole("listitem").filter({ has: toggle });
  return { toggle, row, retry: row.getByRole("button", { name: "Retry", exact: true }) };
}

async function checkRetry(browser, viewport, sessionId) {
  const { width, height } = viewport;
  const page = await browser.newPage({ viewport, hasTouch: width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  let releaseRetry;
  const hold = new Promise(resolve => { releaseRetry = resolve; });
  let initial = true;
  let failNextPage = true;
  const requests = [];
  const matches = request => isSessionRunsGet(request, sessionId);
  const responseAt = value => page.waitForResponse(response =>
    matches(response.request()) && offset(response.request()) === value);

  try {
    await page.route(url => url.pathname === runsPath, async route => {
      const request = route.request();
      if (!matches(request)) return route.continue();
      const pageOffset = offset(request);
      requests.push(pageOffset);
      if (pageOffset === 0 && initial) return fail(route, 503);
      if (pageOffset !== 0 && failNextPage) return fail(route, 404);
      if (pageOffset === 0) await hold;
      return route.continue();
    });
    await page.goto(`${frontend}/observability?view=sessions`);
    const { toggle, row, retry } = sessionRow(page, sessionId);
    const firstPageError = row.getByText("Couldn't load runs for this session.", { exact: true });
    const loading = row.getByLabel("Loading runs…", { exact: true });
    const empty = row.getByText("No runs.", { exact: true });
    const retrying = row.getByRole("button", { name: "Retrying…", exact: true });
    const links = row.getByRole("link", { name: "Open", exact: true });
    await toggle.waitFor();
    assert.deepEqual(requests, [], "session runs should load lazily");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await firstPageError.waitFor();
    assert.equal(await empty.isVisible(), false, "a failed response is not an empty list");
    const button = await retry.elementHandle();
    await page.keyboard.press("Tab");
    assert(await button.evaluate(el => document.activeElement === el), "Tab should reach the Retry button");

    initial = false;
    const started = page.waitForRequest(matches);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(loading).waitFor();
    if (screenshotPrefix) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${screenshotPrefix}-${width}.png`, animations: "disabled" });
    }
    const held = await button.evaluate(el => ({
      mounted: el.isConnected,
      focused: document.activeElement === el,
      activeTag: document.activeElement.tagName,
      disabled: el.disabled,
      ariaDisabled: el.getAttribute("aria-disabled"),
    }));
    console.log(`${width}x${height} held retry: ${JSON.stringify(held)}`);
    assert(held.mounted && held.focused, `${width}px: expected the same Retry to keep focus, got ${held.activeTag}`);
    assert.equal(held.disabled, false, "Retry must remain natively focusable");
    assert.equal(held.ariaDisabled, "true");
    await row.getByRole("status").filter({ hasText: "Retry in progress" }).waitFor({ state: "attached" });
    assert(await firstPageError.isVisible());
    assert.equal(await loading.isVisible(), false);
    assert.equal(await empty.isVisible(), false);

    const recovered = responseAt(0);
    releaseRetry();
    const firstResponse = await recovered;
    assert.equal(firstResponse.status(), 200);
    const firstPage = await firstResponse.json();
    await links.nth(198).waitFor();
    assert.equal(firstPage.length, 200, "first page includes one lookahead run");
    assert.equal(await links.count(), 199, "only the first 199 runs should render");
    await firstPageError.waitFor({ state: "hidden" });

    const more = row.getByRole("button", { name: "Load more runs", exact: true });
    const nextPageError = row.getByText("Couldn't load more runs for this session.", { exact: true });
    await more.click();
    await nextPageError.waitFor();
    assert.equal(await links.count(), 199, "a next-page failure should keep the loaded runs");
    failNextPage = false;
    const [nextResponse] = await Promise.all([responseAt(199), retry.click()]);
    assert.equal(nextResponse.status(), 200);
    assert.deepEqual((await nextResponse.json()).map(run => run.id), [firstPage[199].id]);
    await links.nth(199).waitFor();
    assert.deepEqual(await links.evaluateAll(elements => elements.map(el => el.getAttribute("href"))),
      firstPage.map(run => `/runs/${run.id}`), "pagination must preserve order without duplicates");
    await nextPageError.waitFor({ state: "hidden" });
    assert.equal(await more.isVisible(), false, "the second page should finish pagination");
    assert.deepEqual(requests, [0, 0, 0, 0, 199, 199]);
    console.log(`PASS ${width}x${height}: focused Retry recovered from HTTP 503 with real HTTP 200; next-page failure and retry kept loaded runs and rendered the final run`);
  } finally {
    releaseRetry();
    await page.close();
  }
}

async function checkEmptyRecovery(browser, sessionId, workflowId, workflowIds) {
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  let initial = true;
  try {
    await page.route(url => url.pathname === runsPath, route =>
      initial && isSessionRunsGet(route.request(), sessionId) ? fail(route, 404) : route.continue());
    await page.goto(`${frontend}/observability?view=sessions`);
    const { toggle, row, retry } = sessionRow(page, sessionId);
    await toggle.click();
    await retry.waitFor();
    await request(`/api/workflows/${workflowId}`, "DELETE");
    workflowIds.delete(workflowId);
    initial = false;
    const [response] = await Promise.all([
      page.waitForResponse(response => isSessionRunsGet(response.request(), sessionId)),
      retry.click(),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), []);
    await row.getByText("No runs.", { exact: true }).waitFor();
    console.log("PASS empty recovery: a real empty HTTP 200 replaced the error with No runs.");
  } finally {
    await page.close();
  }
}

const suffix = randomUUID().slice(0, 8);
const sessionId = `support-conversation-${suffix}`;
const emptyId = `removed-conversation-${suffix}`;
const workflowIds = new Set();
let browser;
try {
  await seedSession(sessionId, 200, workflowIds);
  await seedSession(emptyId, 1, workflowIds);
  const emptyWorkflow = [...workflowIds].at(-1);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkRetry(browser, viewport, sessionId);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
  await checkEmptyRecovery(browser, emptyId, emptyWorkflow, workflowIds);
} finally {
  try {
    await browser?.close();
  } finally {
    for (const id of workflowIds) await request(`/api/workflows/${id}`, "DELETE");
  }
}
