// With the production frontend and a disposable, unauthenticated local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/canvas-copy-selected-text.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const selectedText = "Workflow entry point";
const clipboardSeed = "Clipboard before copying inspector text";

async function checkCopy(browser, workflowId, viewport) {
  const context = await browser.newContext({
    viewport,
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const start = page.locator('.react-flow__node[data-id="start"]');
  const description = page.getByRole("tabpanel", { name: "Configure" }).getByText(selectedText, { exact: true });
  const copiedNode = page.locator("[data-sonner-toast]").getByText("Copied 1 node", { exact: true });
  const screenshot = async (state) => {
    if (evidence) await page.screenshot({ path: join(evidence, `${viewport.width}-${state}.png`), animations: "disabled" });
  };
  try {
    await page.goto(`${frontend}/workflows/${workflowId}`);
    await page.evaluate(() => document.fonts.ready);
    await start.click();
    await description.waitFor();
    await page.mouse.move(0, 0);
    await screenshot("untouched");

    await page.evaluate((text) => navigator.clipboard.writeText(text), clipboardSeed);
    const selection = await description.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    assert.equal(selection, selectedText, "Inspector text should be selected before copying");

    await page.keyboard.press("ControlOrMeta+c");
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    await screenshot("selected-text-copy");
    const nodeToast = await copiedNode.isVisible();
    console.log(`${viewport.width}px selected text: clipboard=${JSON.stringify(clipboard)}, node copy toast=${nodeToast}`);

    await description.evaluate((element) => window.getSelection().collapse(element, 0));
    await copiedNode.waitFor({ state: "detached" });
    await page.keyboard.press("ControlOrMeta+c");
    await copiedNode.waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), clipboard, "Node copy should not replace the system clipboard");
    console.log(`${viewport.width}px collapsed text selection: node copy toast appeared`);

    assert.deepEqual({ clipboard, nodeToast }, { clipboard: selectedText, nodeToast: false });
  } finally {
    await context.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
let workflowId;
let browser;
const failures = [];
try {
  const response = await fetch(`${api}/api/workflows`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: process.env.WORKFLOW_NAME ?? `Copy selected text ${randomUUID()}`,
      graph_json: {
        nodes: [
          { id: "start", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", position: { x: 300, y: 0 }, data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "start-end", source: "start", target: "end" }],
      },
    }),
  });
  assert(response.ok, `Create workflow: HTTP ${response.status}`);
  ({ id: workflowId } = await response.json());
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkCopy(browser, workflowId, viewport);
    } catch (error) {
      failures.push(`${viewport.width}px: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
  console.log("Canvas copy checks passed.");
} finally {
  await browser?.close();
  if (workflowId) {
    const deleted = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
    assert(deleted.ok, `Delete workflow: HTTP ${deleted.status}`);
  }
}
