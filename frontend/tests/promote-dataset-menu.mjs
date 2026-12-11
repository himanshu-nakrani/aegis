// With a production frontend and disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/promote-dataset-menu.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const builds = [["target", frontend]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["baseline", process.env.BASELINE_ORIGIN]);
const widths = [1440, 390];
const token = randomUUID().slice(0, 8).replace(/\d/g, digit => String.fromCharCode(103 + Number(digit)));
const signature = `Invoice reconciliation mismatch ${token}`;
const shortName = `QA ${token}`;
const longName = "InvoiceReconciliationFailureExamples".repeat(6) + token;
const rows = [];

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

function measureOption(item) {
  const menu = item.closest('[role="listbox"]').getBoundingClientRect();
  const scrollport = item.closest("[data-radix-select-viewport]").getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(item.lastElementChild);
  const text = [...range.getClientRects()];
  const right = Math.min(menu.right, scrollport.right, window.innerWidth);
  const left = Math.max(menu.left, scrollport.left, 0);
  const top = Math.max(menu.top, scrollport.top, 0);
  const bottom = Math.min(menu.bottom, scrollport.bottom, window.innerHeight);
  return {
    menuRight: menu.right,
    textRight: Math.max(...text.map((rect) => rect.right)),
    lines: new Set(text.map((rect) => rect.top)).size,
    menuFits: menu.left >= 0 && menu.right <= window.innerWidth && menu.top >= 0 && menu.bottom <= window.innerHeight,
    textFits: text.length > 0 && text.every((rect) => rect.left >= left && rect.right <= right && rect.top >= top && rect.bottom <= bottom),
  };
}

async function checkMenu(browser, [build, origin], width, name, kind) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(`${origin}/observability?view=triage`);
    await page.getByText("Failure analysis", { exact: true }).click();
    const cluster = page.getByRole("listitem").filter({ has: page.locator(`[title="${signature}"]`) });
    await cluster.getByRole("button", { name: "Promote cluster", exact: true }).click();
    await cluster.getByRole("button", { name: "Promote 1 runs", exact: true }).click({ trial: true });
    await page.evaluate(() => document.fonts.ready);
    const trigger = cluster.getByRole("combobox", { name: "Cluster dataset target" });
    await trigger.evaluate((el) => el.scrollIntoView({ behavior: "instant", block: "center" }));
    const originalChevronWidth = await trigger.locator("svg").evaluate((icon) => icon.getBoundingClientRect().width);
    await trigger.click();
    const menu = page.getByRole("listbox");
    const option = menu.getByRole("option", { name, exact: true });
    await option.waitFor();
    await menu.getByRole("option", { selected: true }).waitFor();
    await menu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const { menuRight, textRight, lines, menuFits, textFits } = await option.evaluate(measureOption);
    if (screenshots) {
      const surface = kind === "short" ? menu : page;
      await surface.screenshot({ path: join(screenshots, `${build}-${kind}-${width}.png`), animations: "disabled" });
    }

    let ellipsis;
    let chevron;
    if (kind === "long") {
      await option.press("Enter");
      await menu.waitFor({ state: "hidden" });
      ({ ellipsis, chevron } = await trigger.evaluate((el, { name, originalChevronWidth }) => {
        const value = el.querySelector('[data-slot="select-value"]');
        const icon = el.querySelector("svg");
        const valueRect = value.getBoundingClientRect();
        const iconRect = icon.getBoundingClientRect();
        const triggerRect = el.getBoundingClientRect();
        const style = getComputedStyle(value);
        return {
          ellipsis: value.textContent === name && value.scrollWidth > value.clientWidth
            && style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap" && style.overflowX === "hidden",
          chevron: originalChevronWidth > 0 && iconRect.width === originalChevronWidth
            && iconRect.left >= valueRect.right && iconRect.right <= triggerRect.right
            && iconRect.right <= window.innerWidth && getComputedStyle(icon).visibility === "visible",
        };
      }, { name, originalChevronWidth }));
      if (screenshots) {
        await page.screenshot({ path: join(screenshots, `${build}-selected-${width}.png`), animations: "disabled" });
      }
    }
    const passed = menuFits && textFits && (kind === "short" ? lines === 1 : lines > 1 && ellipsis && chevron);
    rows.push({
      build, width, kind, menuRight: Number(menuRight.toFixed(1)), textRight: Number(textRight.toFixed(1)),
      lines, ellipsis, chevron, result: passed ? "PASS" : "FAIL",
    });
  } finally {
    await page.close();
  }
}

let workflowId;
let browser;
try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  ({ workflow_id: workflowId } = await request("/v1/ingest/runs", "POST", {
    workflow_name: `Invoice ${token}`, input: "Reconcile invoice totals", status: "failed", output: signature,
  }));
  await request("/api/datasets", "POST", { workflow_id: workflowId, name: shortName });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const build of builds) {
    for (const width of widths) await checkMenu(browser, build, width, shortName, "short");
  }
  await request("/api/datasets", "POST", { workflow_id: workflowId, name: longName });
  for (const build of builds) {
    for (const width of widths) await checkMenu(browser, build, width, longName, "long");
  }
  console.table(rows);
  if (rows.some((row) => row.result === "FAIL")) process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflowId) await request(`/api/workflows/${workflowId}`, "DELETE");
  }
}
