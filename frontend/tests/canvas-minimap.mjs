// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// npx playwright-core install chromium
// node tests/canvas-minimap.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

const response = await fetch(`${api}/api/workflows`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name: "Intake workflow",
    graph_json: {
      nodes: [
        { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Receive request" } },
        { id: "transform", position: { x: 280, y: 130 }, data: { nodeType: "transform", label: "Format response", template: "{{input.text}}" } },
        { id: "end", position: { x: 560, y: 0 }, data: { nodeType: "end", label: "Return response" } },
      ],
      edges: [
        { id: "trigger-transform", source: "trigger", target: "transform" },
        { id: "transform-end", source: "transform", target: "end" },
      ],
    },
  }),
});
assert(response.ok, `Create workflow: HTTP ${response.status}`);
const { id } = await response.json();
const failures = [];
let browser;

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const map = page.locator(".react-flow__minimap");
    const controls = page.getByRole("group", { name: "Canvas controls" });
    const fit = controls.getByRole("button", { name: "Fit view", exact: true });
    const mode = page.getByRole("group", { name: "Canvas mode" });
    const expectedCount = viewport.width >= 640 ? 1 : 0;
    await page.goto(`${frontend}/workflows/${id}`);
    await page.locator(".react-flow__node").last().waitFor();
    await fit.click();
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    const count = await map.count();
    const [mapBox, controlBox, canvasBox] = await Promise.all([
      count ? map.boundingBox() : null, controls.boundingBox(), page.locator(".canvas-flow").boundingBox(),
    ]);
    const overlap = mapBox && controlBox && mapBox.y < controlBox.y + controlBox.height
      && controlBox.y < mapBox.y + mapBox.height
      ? Math.max(0, Math.min(mapBox.x + mapBox.width, controlBox.x + controlBox.width) - Math.max(mapBox.x, controlBox.x))
      : 0;
    console.log(`${viewport.width}px Compose: minimap=${JSON.stringify(mapBox)}, controls=${JSON.stringify(controlBox)}, canvas=${JSON.stringify(canvasBox)}, horizontal overlap=${overlap}px`);
    if (evidence) await page.screenshot({ path: `${evidence}/${viewport.width}.png`, animations: "disabled" });
    if (count !== expectedCount) failures.push(`${viewport.width}px Compose: expected ${expectedCount} minimap(s)`);

    await mode.getByRole("button", { name: "Run", exact: true }).click();
    await page.getByText("Run status is shown in the execution deck.").waitFor();
    assert.equal(await map.count(), 0, `${viewport.width}px Run Lens should hide minimap`);
    await mode.getByRole("button", { name: "Compose", exact: true }).click();
    await controls.waitFor();
    console.log(`${viewport.width}px Run Lens: no minimap`);

    if (viewport.width === 390) {
      for (const width of [640, 639, 640]) {
        await page.setViewportSize({ width, height: viewport.height });
        const shown = width >= 640;
        try {
          await map.waitFor({ state: shown ? "visible" : "detached", timeout: 2000 });
          console.log(`${width}px after resize: minimap ${shown ? "visible" : "absent"}`);
        } catch (error) {
          if (error.name !== "TimeoutError") throw error;
          failures.push(`${width}px after resize: expected minimap ${shown ? "visible" : "absent"}`);
        }
      }
    }
    assert.deepEqual(errors, [], `${viewport.width}px browser errors`);
    await page.close();
  }
  assert.deepEqual(failures, []);
  console.log("Canvas minimap checks passed.");
} finally {
  await browser?.close();
  const deleted = await fetch(`${api}/api/workflows/${id}`, { method: "DELETE" });
  assert(deleted.ok, `Delete workflow: HTTP ${deleted.status}`);
}
