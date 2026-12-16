// With a production frontend and disposable local API running:
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/sessions-row-phone-wrap.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const baseline = process.env.BASELINE_ORIGIN;
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotDir = process.env.SCREENSHOT_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function capture(browser, origin, build, view, viewport, ready, checkTime) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  try {
    await page.clock.setFixedTime(checkTime);
    await page.goto(`${origin}/observability?view=${view}`);
    const rows = await ready(page);
    await page.getByTitle("Live updates connected.", { exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const image = await page.screenshot({
      animations: "disabled",
      path: screenshotDir && join(screenshotDir, `${build}-${view}-${viewport.width}.png`),
    });
    const boxes = rows && await Promise.all(rows.map(async ({ id, statuses, total }) => {
      const parts = await Promise.all([id, ...statuses, total].map(locator => locator.boundingBox()));
      assert(parts.every(Boolean), "Session ID, statuses, and run count must be visible");
      return parts;
    }));
    return { image, boxes };
  } finally {
    await page.close();
  }
}

function checkLayout(boxes, width) {
  for (const [id, ...metadata] of boxes) {
    if (width === 390) {
      assert(metadata.every(part => part.y >= id.y + id.height), "Status and run count must sit below the ID");
      assert(metadata.every(part => part.y === metadata[0].y), "Status and run count must share a line");
      assert.equal(Math.min(...metadata.map(part => part.x)), id.x, "Status must align with the ID, not the chevron");
    } else {
      assert(metadata.every(part => part.x >= id.x + id.width && part.y < id.y + id.height),
        "Desktop status and run count must stay alongside the ID");
    }
  }
}

const suffix = randomUUID().slice(0, 8);
const fixtures = [
  { id: `checkout-support-conversation-payment-retry-${suffix}`, statuses: ["completed", "failed", "cancelled"] },
  { id: `onboarding-assistant-conversation-access-review-${suffix}`, statuses: ["completed", "completed"] },
  { id: `account-recovery-conversation-identity-verification-${suffix}`, statuses: ["completed"] },
];
const workflowIds = new Set();
let browser;
try {
  for (const { id, statuses } of fixtures) {
    for (const status of statuses) {
      const run = await request("/v1/ingest/runs", "POST", {
        workflow_name: `Support assistant ${suffix}`, session_id: id, status,
      });
      workflowIds.add(run.workflow_id);
    }
  }
  const checkTime = new Date();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const sessionsReady = page => Promise.all(fixtures.map(async ({ id, statuses }) => {
    const row = page.getByRole("button", { name: new RegExp(id) });
    const total = row.getByText(`${statuses.length} run${statuses.length === 1 ? "" : "s"}`, { exact: true });
    await total.waitFor();
    return {
      id: row.getByText(id, { exact: true }),
      statuses: [...new Set(statuses)].map(status => row.getByText(
        `${statuses.filter(value => value === status).length} ${status}`, { exact: true },
      )),
      total,
    };
  }));
  const tracesReady = page => page.getByRole("button", { name: "Search", exact: true }).waitFor();
  for (const viewport of viewports) {
    const { width } = viewport;
    const fix = await capture(browser, frontend, "fix", "sessions", viewport, sessionsReady, checkTime);
    if (baseline) {
      const main = await capture(browser, baseline, "main", "sessions", viewport, sessionsReady, checkTime);
      if (width === 390) {
        assert.throws(() => checkLayout(main.boxes, width), /Status and run count must sit below the ID/);
        console.log("main 390px Sessions: expected FAIL — status and run count are not below the ID");
      } else {
        checkLayout(main.boxes, width);
        assert(main.image.equals(fix.image), "Desktop Sessions screenshots differ");
        console.log("main vs fix 1440px Sessions: pixel-identical");
      }

      const [mainTraces, fixTraces] = await Promise.all([
        capture(browser, baseline, "main", "traces", viewport, tracesReady, checkTime),
        capture(browser, frontend, "fix", "traces", viewport, tracesReady, checkTime),
      ]);
      assert(mainTraces.image.equals(fixTraces.image), `${width}px Traces screenshots differ`);
      console.log(`main vs fix ${width}px Traces: pixel-identical`);
    }
    checkLayout(fix.boxes, width);
    console.log(`fix ${width}px Sessions: PASS — status and count ${width === 390 ? "below" : "alongside"} the ID`);
  }
} finally {
  try {
    await browser?.close();
  } finally {
    for (const id of workflowIds) await request(`/api/workflows/${id}`, "DELETE");
  }
}
