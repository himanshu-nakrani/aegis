// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/trace-search-workflow-name.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR, SCREENSHOT_PREFIX.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const prefix = process.env.SCREENSHOT_PREFIX ?? "trace-workflow";
const suffix = randomBytes(4).toString("hex");
const longName = `trace_workflow_${"production_analytics_".repeat(9)}${suffix}`;
const shortName = `Daily digest ${suffix}`;
const workflowIds = [];

async function createWorkflow(name) {
  const response = await fetch(`${api}/api/workflows`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    }),
  });
  assert(response.ok, `Create workflow: ${response.status}`);
  workflowIds.push((await response.json()).id);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  await createWorkflow(shortName);
  await createWorkflow(longName);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    try {
      const shot = async (state) => {
        if (screenshots) await page.screenshot({
          path: join(screenshots, `${prefix}-${state}-${viewport.width}.png`),
          animations: "disabled",
        });
      };
      await Promise.all([
        page.waitForResponse((response) => response.url() === `${api}/api/workflows` && response.ok()),
        page.goto(`${frontend}/observability?view=traces`, { waitUntil: "load" }),
      ]);
      await page.getByRole("status").filter({ hasText: /^Live updates$/ }).waitFor();

      const trigger = page.getByRole("combobox", { name: "Workflow", exact: true });
      const value = trigger.locator('[data-slot="select-value"]');
      assert.equal(await value.textContent(), "All workflows");
      await shot("default");
      await trigger.click();
      const menu = page.getByRole("listbox");
      const option = menu.getByRole("option", { name: longName, exact: true });
      await option.waitFor();
      await menu.getByRole("option", { name: shortName, exact: true }).waitFor();
      await shot("menu");
      const open = await option.evaluate((item) => {
        const menuBox = item.closest('[role="listbox"]').getBoundingClientRect();
        const label = item.lastElementChild;
        const text = document.createRange();
        text.selectNodeContents(label);
        const lines = Array.from(text.getClientRects());
        const itemBox = item.getBoundingClientRect();
        return {
          menuLeft: menuBox.left,
          menuRight: menuBox.right,
          menuWidth: menuBox.width,
          document: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
          lines: lines.length,
          labelFits: lines.length > 0 && lines.every((line) =>
            line.left >= Math.max(itemBox.left, menuBox.left) - 1 &&
            line.right <= Math.min(itemBox.right, menuBox.right) + 1 &&
            line.top >= Math.max(itemBox.top, menuBox.top) - 1 &&
            line.bottom <= Math.min(itemBox.bottom, menuBox.bottom) + 1
          ),
        };
      });

      await option.press("Enter");
      await menu.waitFor({ state: "hidden" });
      assert.equal(await value.textContent(), longName);
      await page.mouse.move(0, 0);
      await shot("selected");
      const closed = await value.evaluate((span) => {
        const trigger = span.closest("button");
        const style = getComputedStyle(span);
        const text = document.createRange();
        text.selectNodeContents(span);
        const textBox = text.getBoundingClientRect();
        const spanBox = span.getBoundingClientRect();
        const paintedRight = style.overflowX === "hidden"
          ? Math.min(textBox.right, spanBox.right)
          : textBox.right;
        return {
          trigger: [trigger.clientWidth, trigger.scrollWidth],
          value: [span.clientWidth, span.scrollWidth],
          textOverflow: style.textOverflow,
          neighborLeft: trigger.nextElementSibling.getBoundingClientRect().left,
          paintedRight,
          document: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        };
      });
      const failures = [];
      if (open.menuLeft < 0 || open.menuRight > viewport.width + 1 || open.document[0] !== open.document[1]) {
        failures.push("menu overflows the viewport");
      }
      if (open.lines < 2 || !open.labelFits) failures.push("full name is not wrapped inside the menu");
      if (closed.textOverflow !== "ellipsis" || closed.value[1] <= closed.value[0]) {
        failures.push("selected name is not ellipsized");
      }
      if (closed.trigger[0] !== closed.trigger[1] || closed.document[0] !== closed.document[1] ||
          closed.paintedRight > closed.neighborLeft + 1) {
        failures.push("selected name overflows the trigger or overlaps the next filter");
      }
      console.log(JSON.stringify({ result: failures.length ? "FAIL" : "PASS", viewport, open, closed, failures }));
      if (failures.length) process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  await Promise.all(workflowIds.map(async (id) => {
    const response = await fetch(`${api}/api/workflows/${id}`, { method: "DELETE" });
    assert(response.ok, `Delete workflow: ${response.status}`);
  }));
}
