// With a production frontend and disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/promote-cluster-workflow-menu.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const builds = [["fix", frontend]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
const token = randomUUID().slice(0, 8).replace(/\d/g, (digit) => String.fromCharCode(103 + Number(digit)));
const longName = `[external] CustomerSupportEscalationTriageAndComplianceAuditPipelineProductionV2026-${token}`;
const shortName = `[external] Support intake ${token}`;
const signature = `Escalation audit timed out ${token}`;
const workflowIds = new Set();

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function seed(name) {
  const run = await request("/v1/ingest/runs", "POST", {
    workflow_name: name, input: "Triage support escalation", status: "failed", output: signature,
  });
  workflowIds.add(run.workflow_id);
}

async function check(browser, [build, origin], viewport, time) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  const shot = async (state) => {
    if (screenshots) await page.screenshot({ path: join(screenshots, `${build}-${state}-${width}.png`), animations: "disabled" });
  };
  try {
    await page.clock.setFixedTime(time);
    await page.goto(`${origin}/observability?view=triage`);
    await page.getByText("Failure analysis", { exact: true }).click();
    const cluster = page.getByRole("listitem").filter({ has: page.locator(`[title="${signature}"]`) });
    const toggle = cluster.getByRole("button", { name: "Promote cluster", exact: true });
    await toggle.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await cluster.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.mouse.move(0, 0);
    await shot("unchanged");
    await toggle.click();
    const trigger = cluster.getByRole("combobox", { name: "Cluster workflow", exact: true });
    const menu = page.getByRole("listbox");
    const option = menu.getByRole("option", { name: `${longName} (1)`, exact: true });
    await trigger.click();
    await option.press("Enter");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await trigger.textContent(), `${longName} (1)`);

    const promote = cluster.getByRole("button", { name: /^Promote 1 runs?$/ });
    await promote.click({ trial: true });
    await trigger.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.evaluate(() => window.scrollTo(0, window.scrollY));
    await page.mouse.move(0, 0);
    await shot("panel");

    const closed = await trigger.evaluate((el) => {
      const value = el.querySelector('[data-slot="select-value"]');
      const icon = el.querySelector("svg");
      const { left, right } = el.getBoundingClientRect();
      const valueRect = value.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const style = getComputedStyle(value);
      return {
        pageWidth: document.documentElement.scrollWidth,
        overflow: Math.max(0, Math.round(valueRect.right - right)),
        ellipsis: value.scrollWidth > value.clientWidth && style.textOverflow === "ellipsis"
          && style.overflowX === "hidden" && style.whiteSpace === "nowrap",
        triggerFits: left >= 0 && right <= window.innerWidth
          && valueRect.left >= left && valueRect.right <= iconRect.left
          && iconRect.width > 0 && iconRect.right <= right,
      };
    });
    const singular = (await promote.textContent()) === "Promote 1 run";

    await trigger.click();
    await option.waitFor();
    await menu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    await page.mouse.move(0, 0);
    await shot("menu");
    const open = await option.evaluate((item) => {
      const menu = item.closest('[role="listbox"]').getBoundingClientRect();
      const scrollport = item.closest("[data-radix-select-viewport]").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(item.lastElementChild);
      const lines = [...range.getClientRects()];
      return {
        menuFits: menu.left >= 0 && menu.right <= window.innerWidth
          && menu.top >= 0 && menu.bottom <= window.innerHeight,
        optionFits: lines.length > 0 && lines.every((line) =>
          line.left >= Math.max(menu.left, scrollport.left, 0)
          && line.right <= Math.min(menu.right, scrollport.right, window.innerWidth)
          && line.top >= Math.max(menu.top, scrollport.top, 0)
          && line.bottom <= Math.min(menu.bottom, scrollport.bottom, window.innerHeight)),
        optionLines: new Set(lines.map((line) => line.top)).size,
      };
    });

    await menu.getByRole("option", { name: `${shortName} (2)`, exact: true }).click();
    await menu.waitFor({ state: "hidden" });
    assert.equal(await trigger.textContent(), `${shortName} (2)`);
    const plural = await cluster.getByRole("button", { name: "Promote 2 runs", exact: true }).isVisible();
    const pass = closed.pageWidth === width && closed.ellipsis && closed.triggerFits
      && open.menuFits && open.optionFits && (width !== 390 || open.optionLines > 1)
      && singular && plural;
    return { build, width, ...closed, ...open, singular, plural, result: pass ? "PASS" : "FAIL" };
  } finally {
    await page.close();
  }
}

let browser;
try {
  await seed(shortName);
  await seed(shortName);
  await seed(longName);
  const time = new Date();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const rows = [];
  for (const build of builds) {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      try {
        rows.push(await check(browser, build, viewport, time));
      } catch (error) {
        console.error(`${build[0]} ${viewport.width}px: ${error.message}`);
        rows.push({ build: build[0], width: viewport.width, result: "ERROR" });
      }
    }
  }
  console.table(rows);
  if (rows.some((row) => row.result !== "PASS")) process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all([...workflowIds].map((id) => request(`/api/workflows/${id}`, "DELETE")));
  }
}
