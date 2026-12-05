// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/publish-template-long-name.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const name = "LongWorkflowName".repeat(13);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowId;
try {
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
  assert(response.ok, `Create workflow: ${response.status} ${await response.clone().text()}`);
  ({ id: workflowId } = await response.json());

  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      await page.goto(`${frontend}/templates`);
      await page.getByRole("button", { name: "Publish a template", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Publish a template" });
      const trigger = dialog.getByRole("combobox", { name: "Workflow" });
      const triggerBox = await trigger.boundingBox();
      assert(triggerBox, "Workflow trigger is not visible");
      await trigger.click();
      const menu = page.getByRole("listbox");
      const option = menu.getByRole("option", { name, exact: true });
      await option.waitFor();
      await page.waitForFunction(() => {
        const bounds = document.querySelector('[data-slot="select-content"]')?.getBoundingClientRect();
        return bounds && bounds.top >= 0 && bounds.bottom <= window.innerHeight;
      });
      const menuBox = await menu.boundingBox();
      const optionFits = await option.evaluate((item) => {
        const text = document.createRange();
        text.selectNodeContents(item.lastElementChild);
        const rect = text.getBoundingClientRect();
        const bounds = item.getBoundingClientRect();
        return rect.right <= bounds.right && rect.bottom <= bounds.bottom;
      });
      if (screenshots) await page.screenshot({ path: join(screenshots, `menu-${width}.png`), animations: "disabled" });
      await option.press("Enter");
      await menu.waitFor({ state: "hidden" });
      assert.equal(await dialog.getByLabel("Template name").inputValue(), name);
      const sizes = await dialog.evaluate((el) => ({
        client: el.clientWidth,
        scroll: el.scrollWidth,
      }));
      const dialogBox = await dialog.boundingBox();
      const actions = await Promise.all(["Cancel", "Publish template"].map(async (label) => {
        const button = dialog.getByRole("button", { name: label, exact: true });
        return { label, box: await button.boundingBox(), enabled: await button.isEnabled() };
      }));
      const value = trigger.locator('[data-slot="select-value"]');
      const truncated = await value.evaluate((el) =>
        el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis"
      );
      const fullName = await value.textContent() === name && await trigger.getAttribute("title") === name;
      if (screenshots) await page.screenshot({ path: join(screenshots, `selected-${width}.png`), animations: "disabled" });

      const failures = [];
      if (sizes.scroll > sizes.client) failures.push("dialog overflows");
      for (const { label, box, enabled } of actions) {
        if (!box || !enabled || box.x < dialogBox.x || box.x + box.width > Math.min(width, dialogBox.x + dialogBox.width)) {
          failures.push(`${label} is clipped or disabled`);
        }
      }
      if (!menuBox || menuBox.x < 0 || menuBox.x + menuBox.width > width || !optionFits) {
        failures.push("workflow menu or label overflows");
      }
      if (menuBox && menuBox.width > triggerBox.width) {
        failures.push("workflow menu is wider than its trigger");
      }
      if (!truncated || !fullName) failures.push("selected text is not ellipsized with the full name available");
      console.log(`${failures.length ? "FAIL" : "PASS"} ${width}px: dialog client/scroll ${sizes.client}/${sizes.scroll}, menu/trigger widths ${menuBox?.width ?? "hidden"}/${triggerBox.width}, menu right ${menuBox ? Math.round(menuBox.x + menuBox.width) : "hidden"}, action right edges ${actions.map(({ box }) => box ? Math.round(box.x + box.width) : "hidden").join(", ")}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
      if (failures.length) process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  if (workflowId) {
    const response = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
    assert(response.ok, `Delete workflow: ${response.status}`);
  }
}
