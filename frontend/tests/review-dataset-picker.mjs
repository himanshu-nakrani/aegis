// With a production frontend and disposable local API running:
// npm install --no-save playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/review-dataset-picker.mjs
// Set FRONTEND_ORIGIN to test another build, or BASELINE_ORIGIN to capture main
// alongside the fix using the same fixtures. SCREENSHOT_DIR enables PNG output.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const builds = [["target", frontend]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["baseline", process.env.BASELINE_ORIGIN]);
const widths = [1440, 390];
const token = randomUUID().slice(0, 8);
const shortName = `Smoke tests ${token}`;
const suffix = `FinalReview${token}`;
const longName =
  "CustomerSupportResponseQualityRegression".repeat(6).slice(0, 240 - suffix.length) + suffix;

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

async function completedRun(workflowId) {
  const { id } = await request("/api/runs", "POST", {
    workflow_id: workflowId,
    input_text: `Check Review target dataset picker ${token}`,
  });
  const deadline = Date.now() + 10_000;
  while (true) {
    const { status } = await request(`/api/runs/${id}`);
    if (status === "completed") return id;
    assert(["pending", "running"].includes(status) && Date.now() < deadline, `Run status: ${status}`);
    await delay(100);
  }
}

function measureOption(item) {
  const menu = item.closest('[role="listbox"]').getBoundingClientRect();
  const scrollport = item.closest("[data-radix-select-viewport]").getBoundingClientRect();
  const range = document.createRange();
  const walker = document.createTreeWalker(item.lastElementChild, NodeFilter.SHOW_TEXT);
  const text = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    text.push(...range.getClientRects());
  }
  const right = Math.min(menu.right, scrollport.right, window.innerWidth);
  const left = Math.max(menu.left, scrollport.left, 0);
  const top = Math.max(menu.top, scrollport.top, 0);
  const bottom = Math.min(menu.bottom, scrollport.bottom, window.innerHeight);
  return {
    menuLeft: menu.left,
    menuRight: menu.right,
    textRight: Math.max(...text.map((rect) => rect.right)),
    lines: new Set(text.map((rect) => Math.round(rect.top))).size,
    menuFits: menu.left >= 0 && menu.right <= window.innerWidth && menu.top >= 0 && menu.bottom <= window.innerHeight,
    textFits:
      text.length > 0 &&
      text.every(
        (rect) => rect.left >= left - 0.5 && rect.right <= right + 0.5 && rect.top >= top - 0.5 && rect.bottom <= bottom + 0.5
      ),
  };
}

const rows = [];
async function checkPicker(browser, [build, origin], width, name, kind) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    await page.goto(`${origin}/observability?view=review`, { waitUntil: "load" });
    const row = page.locator("li", { hasText: `Check Review target dataset picker ${token}` }).first();
    await row.getByRole("button", { name: "Label", exact: true }).click();
    await page.evaluate(() => document.fonts.ready);
    const trigger = row.getByRole("combobox", { name: "Target dataset" });
    await trigger.waitFor();
    await trigger.evaluate((el) => el.scrollIntoView({ behavior: "instant", block: "center" }));
    await trigger.click();

    const menu = page.getByRole("listbox");
    const option = menu.getByRole("option", { name: `${name} (0)`, exact: true });
    await option.waitFor();
    await menu.getByRole("option", { selected: true }).waitFor();
    await menu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const geometry = await option.evaluate(measureOption);
    if (screenshots) {
      const surface = kind === "short" ? menu : page;
      await surface.screenshot({ path: join(screenshots, `${build}-${kind}-open-${width}.png`), animations: "disabled" });
    }

    await option.press("Enter");
    await menu.waitFor({ state: "hidden" });

    const selected = await trigger.evaluate((el, expected) => {
      const rect = el.getBoundingClientRect();
      const value = el.querySelector('[data-slot="select-value"]');
      const icon = el.querySelector("svg")?.getBoundingClientRect();
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        triggerRight: rect.right,
        chevronFits: Boolean(icon && icon.right <= rect.right + 0.5 && icon.right <= window.innerWidth + 0.5),
        ellipsized: Boolean(
          value &&
            value.textContent === expected &&
            value.scrollWidth > value.clientWidth &&
            getComputedStyle(value).textOverflow === "ellipsis"
        ),
      };
    }, `${name} (0)`);

    if (screenshots) {
      const surface = kind === "short" ? trigger : page;
      await surface.screenshot({
        path: join(screenshots, `${build}-${kind}-selected-${width}.png`),
        animations: "disabled",
      });
    }

    const { menuLeft, menuRight, textRight, lines, menuFits, textFits } = geometry;
    const pageFits = selected.docScrollWidth <= width && selected.triggerRight <= width + 0.5 && selected.chevronFits;
    const passed =
      menuFits &&
      textFits &&
      pageFits &&
      (kind === "short" ? lines === 1 && !selected.ellipsized : lines > 1 && selected.ellipsized);
    const round = (value) => Number(value.toFixed(1));
    rows.push({
      build,
      width,
      kind,
      menuRight: round(menuRight),
      textRight: round(textRight),
      lines,
      docScrollWidth: selected.docScrollWidth,
      triggerRight: round(selected.triggerRight),
      ellipsized: selected.ellipsized,
      result: passed ? "PASS" : "FAIL",
    });
  } finally {
    await page.close();
  }
}

let workflowId;
let browser;
try {
  ({ id: workflowId } = await request("/api/workflows", "POST", {
    name: `Review picker ${token}`,
    graph_json: {
      nodes: [
        { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  }));
  await request("/api/datasets", "POST", { workflow_id: workflowId, name: shortName });
  const runId = await completedRun(workflowId);
  await request("/api/annotation/enqueue", "POST", { run_id: runId });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const build of builds) {
    for (const width of widths) await checkPicker(browser, build, width, shortName, "short");
  }
  await request("/api/datasets", "POST", { workflow_id: workflowId, name: longName });
  for (const build of builds) {
    for (const width of widths) await checkPicker(browser, build, width, longName, "long");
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
