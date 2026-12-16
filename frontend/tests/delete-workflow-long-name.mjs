// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/delete-workflow-long-name.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const workflowsUrl = new URL("/api/workflows", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const name = `ShipmentExceptionReviewerInternationalMarketplaceDecember2026${randomUUID().slice(0, 8)}`;
const graph = {
  nodes: [
    { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
    { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
};

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowUrl;
try {
  const created = await fetch(workflowsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, graph_json: graph }),
  });
  assert.equal(created.status, 200, "create the workflow fixture");
  const { id } = await created.json();
  workflowUrl = `${workflowsUrl.href}/${id}`;

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    try {
      await page.goto(frontend);
      const library = page.getByRole("region", { name: "Workflow library" });
      await library.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Delete workflow", exact: true }).click();

      const dialog = page.getByRole("dialog", { name: "Delete workflow?", exact: true });
      const description = dialog.getByText(
        `"${name}" and its versions will be permanently removed. This cannot be undone.`,
        { exact: true },
      );
      await description.waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (screenshotDir) {
        await page.mouse.move(0, 0);
        await page.screenshot({ path: join(screenshotDir, `${width}.png`), animations: "disabled" });
      }

      const layout = await dialog.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const description = document.getElementById(element.getAttribute("aria-describedby"));
        const buttons = [...element.querySelectorAll('[data-slot="dialog-footer"] button')];
        return [
          ["dialog", element],
          ["description", description],
          ...buttons.map((button) => [button.textContent.trim().split(" ")[0], button]),
        ].map(([part, node]) => {
          const { scrollWidth, clientWidth } = node;
          const { left, right } = node.getBoundingClientRect();
          return {
            part, scrollWidth, clientWidth,
            withinDialog: left >= Math.max(0, bounds.left) - 1 &&
              right <= Math.min(innerWidth, bounds.right) + 1,
          };
        });
      });
      const sizes = layout.map(({ part, scrollWidth, clientWidth }) =>
        `${part} ${scrollWidth}/${clientWidth}`).join(", ");
      assert(
        layout.every(({ scrollWidth, clientWidth, withinDialog }) =>
          scrollWidth <= clientWidth && withinDialog),
        `dialog content overflows (scrollWidth/clientWidth: ${sizes})`,
      );
      assert(await dialog.getByRole("button", { name: "Cancel", exact: true }).isVisible());
      assert(await dialog.getByRole("button", { name: "Delete", exact: true }).isVisible());
      console.log(`PASS ${width}px: full workflow name and actions fit (scrollWidth/clientWidth: ${sizes})`);
    } catch (error) {
      console.error(`FAIL ${width}px: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    if (workflowUrl) assert.equal((await fetch(workflowUrl, { method: "DELETE" })).status, 204);
  } finally {
    await browser.close();
  }
}
