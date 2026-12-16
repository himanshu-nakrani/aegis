// With a production frontend and disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/review-insights-long-name.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const builds = [["target", frontend]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["baseline", process.env.BASELINE_ORIGIN]);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const token = randomUUID().replace(/-/g, "");
const longName = "CustomerSupportEscalationTriageAndComplianceAuditPipeline"
  .repeat(4).slice(0, 211 - token.length) + token;
const workflowIds = new Set();

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function seed(name, output) {
  let workflowId;
  for (let i = 0; i < 2; i++) {
    const run = await request("/v1/ingest/runs", "POST", {
      workflow_name: name, status: "completed", input: "Triage a support escalation", output,
    });
    workflowId = run.workflow_id;
    workflowIds.add(workflowId);
    await request("/api/feedback", "POST", { run_id: run.run_id, rating: -1 });
  }
  return workflowId;
}

async function removeWorkflow(id) {
  await request(`/api/workflows/${id}`, "DELETE");
  workflowIds.delete(id);
}

async function inspect(browser, [build, origin], viewport, name, kind) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(`${origin}/observability?view=review`);
    const card = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Repeated weak answers", exact: true }),
    });
    const workflowName = `[external] ${name}`;
    const row = card.getByRole("listitem").filter({ hasText: workflowName });
    await row.getByText("2 runs · thumbs down", { exact: true }).waitFor();
    await row.getByRole("button", { name: "Queue", exact: true }).waitFor();
    const reviewQueue = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Review queue", exact: true }),
    });
    await reviewQueue.getByText(workflowName, { exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const metrics = await row.getByText(workflowName).evaluate((text) => {
      const item = text.closest("li");
      const row = item.getBoundingClientRect();
      const queue = item.querySelector("button").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(text);
      const lines = [...range.getClientRects()];
      const { clientWidth, scrollWidth } = document.documentElement;
      return {
        rowRight: Math.round(row.right),
        textRight: Math.round(range.getBoundingClientRect().right),
        clientWidth,
        scrollWidth,
        textFits: lines.length > 0 && lines.every((line) =>
          line.left >= row.left && line.right <= queue.left
          && line.top >= row.top && line.bottom <= row.bottom),
        queueFits: queue.right === row.right && queue.top >= row.top && queue.bottom <= row.bottom,
      };
    });
    if (screenshots) {
      await card.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
      await page.evaluate(() => window.scrollTo(0, window.scrollY));
      const bounds = await card.boundingBox();
      const x = Math.max(0, Math.floor(bounds.x) - 8);
      const y = Math.max(0, Math.floor(bounds.y) - 8);
      await page.screenshot({
        path: join(screenshots, `${build}-${kind}-${viewport.width}.png`),
        animations: "disabled",
        clip: { x, y, width: viewport.width - x, height: Math.ceil(bounds.y + bounds.height) + 8 - y },
      });
    }
    const { textFits, queueFits, clientWidth, scrollWidth } = metrics;
    return {
      origin, width: viewport.width, ...metrics,
      result: textFits && queueFits && scrollWidth <= clientWidth ? "PASS" : "FAIL",
    };
  } finally {
    await page.close();
  }
}

let browser;
const results = [];
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  if (screenshots && builds.length > 1) {
    const shortName = `Support triage ${token.slice(0, 8)}`;
    const shortId = await seed(shortName, `Short answer ${token}`);
    for (const build of builds) {
      for (const viewport of viewports) await inspect(browser, build, viewport, shortName, "short");
    }
    await removeWorkflow(shortId);
  }
  await seed(longName, `Repeated weak answer ${token}`);
  for (const build of builds) {
    for (const viewport of viewports) {
      results.push(await inspect(browser, build, viewport, longName, "long"));
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all([...workflowIds].map(removeWorkflow));
  }
}
console.table(results);
assert(results.every(({ result }) => result === "PASS"), "Review insights text or Queue escapes the row, or the page scrolls horizontally");
