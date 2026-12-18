// With a production frontend and disposable local API running:
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/sessions-run-link-names.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, and an existing SCREENSHOT_DIR.
// FRONTEND_ORIGIN must have the fix; BASELINE_ORIGIN, if set, must show the old behavior.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const baseline = process.env.BASELINE_ORIGIN;
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotDir = process.env.SCREENSHOT_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const suffix = randomUUID().slice(0, 8);
const sessionId = `order-support-${suffix}`;
const repeatedInput = "Check my order status";
const fixtures = [
  { input: repeatedInput, status: "completed" },
  { input: repeatedInput, status: "completed" },
  { input: "Update my shipping address", status: "failed" },
];

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function inspectLinks(browser, origin, build, viewport, checkTime, statusByHref) {
  const { width, height } = viewport;
  const page = await browser.newPage({ viewport, hasTouch: width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  try {
    await page.clock.setFixedTime(checkTime);
    await page.goto(`${origin}/observability?view=sessions`);
    const toggle = page.getByRole("button", { name: new RegExp(sessionId) });
    const row = page.getByRole("listitem").filter({ has: toggle });
    await toggle.click();
    const links = row.getByRole("link");
    await links.nth(fixtures.length - 1).waitFor();
    assert.equal(await row.getByText(repeatedInput, { exact: true }).count(), 2);
    assert.deepEqual(
      (await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")))).sort(),
      [...statusByHref.keys()].sort(),
    );
    assert.deepEqual(await links.allTextContents(), fixtures.map(() => "Open"));

    const snapshots = await Promise.all((await links.all()).map(link => link.ariaSnapshot()));
    console.log(`${build} ${width}x${height}:\n${snapshots.join("\n")}`);
    if (screenshotDir) {
      await page.getByTitle("Live updates connected.", { exact: true }).waitFor();
      await toggle.press("Tab");
      assert(await links.first().evaluate(link => link === document.activeElement));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        animations: "disabled",
        path: join(screenshotDir, `${build}-sessions-${width}.png`),
      });
    }

    if (build === "main") {
      assert.equal(await row.getByRole("link", { name: "Open", exact: true }).count(), fixtures.length,
        'The baseline must expose all three run links with the accessible name "Open"');
      console.log(`main ${width}x${height}: baseline confirmed — all three links are named "Open"`);
      return;
    }

    const qualified = await Promise.all((await links.all()).map(async (link, index) => {
      const href = await link.getAttribute("href");
      const name = `Open run ${index + 1} — ${statusByHref.get(href)}`;
      return link.and(row.getByRole("link", { name, exact: true })).count();
    }));
    assert.deepEqual(qualified, [1, 1, 1],
      "Each expanded run link must have a distinct accessible name starting with Open");
    console.log(`target ${width}x${height}: PASS — distinct accessible names, visible text still "Open"`);
  } finally {
    await page.close();
  }
}

const workflowIds = new Set();
const statusByHref = new Map();
let browser;
try {
  for (const fixture of fixtures) {
    const run = await request("/v1/ingest/runs", "POST", {
      workflow_name: `Order support ${suffix}`, session_id: sessionId, ...fixture,
    });
    workflowIds.add(run.workflow_id);
    statusByHref.set(`/runs/${run.run_id}`, fixture.status);
  }
  const checkTime = new Date();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    for (const [origin, build] of [[baseline, "main"], [frontend, "target"]]) {
      if (!origin) continue;
      try {
        await inspectLinks(browser, origin, build, viewport, checkTime, statusByHref);
      } catch (error) {
        console.error(`${build} ${viewport.width}x${viewport.height}: FAIL`, error);
        process.exitCode = 1;
      }
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    for (const id of workflowIds) await request(`/api/workflows/${id}`, "DELETE");
  }
}
