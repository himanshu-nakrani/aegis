// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// npx playwright-core install chromium
// node tests/version-diff-highlights.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const ringSelector = '[class~="ring-warning/70"]';

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

function graph(label, endLabel = "End") {
  return {
    nodes: [
      { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label } },
      { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: endLabel } },
    ],
    edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
  };
}

const workflows = "/api/workflows";
const currentLabel = "Review start";
const workflow = await request(workflows, "POST", {
  name: "Intake review",
  graph_json: graph("Intake start"),
});
const path = `${workflows}/${workflow.id}`;
const failures = [];
let browser;

try {
  const version = await request(`${path}/versions`, "POST", { graph_json: graph(currentLabel) });
  assert.equal(version.version_number, 2);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });

  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    const node = page.locator('.react-flow__node[data-id="trigger"]');
    const changed = node.getByText("changed", { exact: true });
    const ring = node.locator(ringSelector);
    const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
    const hide = page.getByRole("button", { name: "Hide workflow tools", exact: true });
    const compare = page.getByTitle("Compare with current version", { exact: true });

    async function openComparison() {
      if (await show.isVisible()) await show.click();
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await compare.click();
      await page.getByText("Version diff", { exact: true }).waitFor();
      await changed.waitFor({ state: "attached" });
      await ring.waitFor({ state: "attached" });
    }

    await page.goto(`${frontend}/workflows/${workflow.id}`);
    await node.getByText(currentLabel, { exact: true }).waitFor();
    assert.equal(await changed.count(), 0);
    assert.equal(await ring.count(), 0);
    await openComparison();
    await hide.click();
    await show.waitFor();
    assert.equal(await page.getByText("Version diff", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "Fit view", exact: true }).click();

    // Wait for React Flow's render after the panel unmount, without treating a
    // timeout itself as evidence: record whether each marker remains.
    try {
      await Promise.all([
        changed.waitFor({ state: "detached", timeout: 2000 }),
        ring.waitFor({ state: "detached", timeout: 2000 }),
      ]);
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
    }
    const [badges, rings] = await Promise.all([changed.count(), ring.count()]);
    const pass = badges === 0 && rings === 0;
    const result = `${viewport.width}px version comparison: ${pass ? "PASS" : "FAIL"} — after hide: CHANGED badges=${badges}, amber rings=${rings}`;
    console.log(result);
    if (!pass) failures.push(result);
    if (evidence) {
      await page.screenshot({ path: `${evidence}/version-diff-${viewport.width}.png`, animations: "disabled" });
    }

    // Reopening starts with no comparison, and comparing again still works.
    await show.click();
    await compare.waitFor();
    await changed.waitFor({ state: "detached" });
    await ring.waitFor({ state: "detached" });
    await openComparison();

    // Keep real workflow/version requests; stub only the model-backed Assist
    // response so its preview can be checked without a provider key.
    await page.route(`${api}/api/assist/edit-graph`, (route) =>
      route.fulfill({
        json: {
          proposed_graph: graph(currentLabel, "Review complete"),
          diff: {
            added_node_ids: [],
            removed_node_ids: [],
            changed_node_ids: ["end"],
            added_edges: [],
            removed_edges: [],
          },
          notes: [],
          summary: "Rename the End node",
        },
      }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("aegis:open-assist")));
    await page.getByRole("textbox", { name: "Describe an edit" }).fill("Rename the End node");
    await page.getByRole("button", { name: "Propose edit" }).click();
    const assistNode = page.locator('.react-flow__node[data-id="end"]');
    const assistBadge = assistNode.getByText("changed", { exact: true });
    const assistRing = assistNode.locator(ringSelector);
    await assistBadge.waitFor({ state: "attached" });
    await assistRing.waitFor({ state: "attached" });
    await hide.click();
    await show.waitFor();
    assert.equal(await assistBadge.count(), 1, "Hiding versions must preserve the Assist badge");
    assert.equal(await assistRing.count(), 1, "Hiding versions must preserve the Assist ring");
    await page.getByRole("button", { name: "New thread" }).click();
    await assistBadge.waitFor({ state: "detached" });
    await assistRing.waitFor({ state: "detached" });
    assert.equal(await changed.count(), 0, "Dismissing Assist must not bring back a closed comparison");
    assert.equal(await ring.count(), 0);
    console.log(`${viewport.width}px Assist preview: PASS — CHANGED badge and amber ring preserved`);
    await page.close();
  }
} finally {
  await browser?.close();
  await request(path, "DELETE");
}

assert.equal(failures.length, 0, failures.join("\n"));
