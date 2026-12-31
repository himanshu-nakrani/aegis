// Run against the frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/workflow-quality-hidden-reconnect.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SHOTS_DIR. Reuse FIXTURE_SUFFIX across screenshot runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const shots = process.env.SHOTS_DIR;
const fixtureSuffix = process.env.FIXTURE_SUFFIX ?? randomUUID().slice(0, 8);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const example = "Where is my order?";
const emptyGuidance = "Add an example to this dataset to run an experiment.";
const quietPeriodMs = 1_000;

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

function observeReads(page, paths) {
  const reads = new Map();
  let rejectMeasurement;
  page.on("request", (req) => {
    const endpoint = paths[new URL(req.url()).pathname];
    if (req.method() === "GET" && endpoint) reads.set(req, { endpoint, status: null });
  });
  page.on("requestfinished", async (req) => {
    const read = reads.get(req);
    if (!read) return;
    const response = await req.response();
    if (response) read.status = response.status();
    else rejectMeasurement?.(new Error(`GET ${req.url()} finished without a response`));
  });
  page.on("requestfailed", (req) => {
    if (reads.has(req)) {
      rejectMeasurement?.(new Error(`GET ${req.url()} failed: ${req.failure()?.errorText ?? "unknown network error"}`));
    }
  });

  return async (action) => {
    reads.clear();
    const failure = new Promise((_, reject) => { rejectMeasurement = reject; });
    try {
      await Promise.race([action(), failure]);
      const deadline = Date.now() + 10_000;
      do {
        const size = reads.size;
        const pending = [...reads.values()].some(({ status }) => status === null);
        await Promise.race([delay(quietPeriodMs), failure]);
        if (!pending && reads.size === size) {
          const counts = Object.fromEntries(Object.values(paths).map((endpoint) => [endpoint, 0]));
          for (const { endpoint, status } of reads.values()) {
            assert.equal(status, 200, endpoint);
            counts[endpoint]++;
          }
          return counts;
        }
      } while (Date.now() < deadline);
      assert.fail("Quality GETs did not settle");
    } finally {
      rejectMeasurement = undefined;
    }
  };
}

function editorPage(browser, viewport) {
  return browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
}

async function openEditor(page, workflow) {
  page.setDefaultTimeout(15_000);
  await page.clock.install();
  await page.goto(`${frontend}/workflows/${workflow.id}`);
  const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
  const quality = page.getByRole("tab", { name: "Quality", exact: true });
  const nodes = page.getByRole("tab", { name: "Nodes", exact: true });
  await show.or(nodes).filter({ visible: true }).first().waitFor();
  if (await show.isVisible()) await show.click();
  const selectedNodes = nodes.and(page.getByRole("tab", { selected: true }));
  await selectedNodes.waitFor();
  return { quality, nodes, selectedNodes, panel: page.getByRole("tabpanel", { name: "Quality" }) };
}

async function screenshot(page, viewport, state) {
  if (!shots) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(shots, `${state}-${viewport.width}.png`),
    animations: "disabled",
  });
}

async function checkReconnect(browser, viewport, workflow, paths, visitQuality) {
  const page = await editorPage(browser, viewport);
  try {
    const measure = observeReads(page, paths);
    const { quality, nodes, selectedNodes, panel } = await openEditor(page, workflow);
    const input = panel.getByRole("textbox", { name: "Add test input", exact: true });
    const savedExample = panel.getByText(example, { exact: true });

    let initial;
    let loadingFlash;
    if (visitQuality) {
      initial = await measure(async () => {
        await quality.click();
        await input.waitFor();
        await savedExample.waitFor();
      });
      loadingFlash = await panel.evaluateHandle((root) => {
        const loading = "Loading dataset examples…";
        let seen = root.textContent.includes(loading);
        const observer = new MutationObserver((records) => {
          seen ||= records.some((record) =>
            record.type === "characterData"
              ? record.target.textContent === loading || record.oldValue === loading
              : Array.from(record.addedNodes).some((node) => node.textContent?.includes(loading)),
          );
        });
        observer.observe(root, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });
        return () => {
          observer.disconnect();
          return seen;
        };
      });
      await nodes.click();
      await panel.waitFor({ state: "hidden" });
    }
    await selectedNodes.waitFor();
    await page.clock.fastForward(31_000);
    const offline = await measure(() => page.evaluate(() => window.dispatchEvent(new Event("offline"))));
    const online = await measure(() => page.evaluate(() => window.dispatchEvent(new Event("online"))));
    await selectedNodes.waitFor();
    await panel.waitFor({ state: "hidden" });
    if (!visitQuality) return { offline, online };

    await screenshot(page, viewport, "nodes");
    const reentry = await measure(async () => {
      await quality.click();
      await input.waitFor();
      await savedExample.waitFor();
    });
    assert.equal(await loadingFlash.evaluate((stop) => stop()), false, "Dataset examples showed a loading flash on re-entry");
    console.log("Populated Quality re-entry: no dataset examples loading flash");
    if (shots) await input.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await screenshot(page, viewport, "quality");
    return { initial, offline, online, reentry };
  } finally {
    await page.close();
  }
}

async function checkEmptyReentry(browser, viewport, workflow) {
  const page = await editorPage(browser, viewport);
  let release;
  let markHeld;
  let holdRefresh = false;
  const hold = new Promise((resolve) => { release = resolve; });
  const responseHeld = new Promise((resolve) => { markHeld = resolve; });
  const isDatasetList = (req) => req.method() === "GET" && new URL(req.url()).pathname === "/api/datasets";
  try {
    await page.route((url) => url.pathname === "/api/datasets", async (route) => {
      if (!holdRefresh || !isDatasetList(route.request())) return route.continue();
      const response = await route.fetch().catch((error) => {
        markHeld({ error });
        return null;
      });
      if (!response) return route.abort();
      markHeld({ status: response.status() });
      await hold;
      await route.fulfill({ response });
    });
    const { quality, nodes, panel } = await openEditor(page, workflow);
    const guidance = panel.getByRole("status").filter({ hasText: emptyGuidance });
    const batch = panel.getByRole("button", { name: "Batch", exact: true });
    const regression = panel.getByRole("button", { name: "Regression", exact: true });
    const assertEmpty = async (phase) => {
      const state = {
        guidance: await guidance.isVisible(),
        batchDisabled: await batch.isDisabled(),
        regressionDisabled: await regression.isDisabled(),
      };
      console.log(`Empty Quality ${phase}: guidance=${state.guidance}, Batch disabled=${state.batchDisabled}, Regression disabled=${state.regressionDisabled}`);
      assert.deepEqual(state, { guidance: true, batchDisabled: true, regressionDisabled: true }, phase);
    };

    await quality.click();
    await guidance.waitFor();
    await assertEmpty("before hiding");
    await nodes.click();
    await panel.waitFor({ state: "hidden" });
    await page.clock.fastForward(31_000);
    holdRefresh = true;
    const refresh = page.waitForRequest(isDatasetList);
    await quality.click();
    await refresh;
    const held = await responseHeld;
    if (held.error) throw new Error("Dataset list refresh failed", { cause: held.error });
    assert.equal(held.status, 200, "Dataset list refresh must return HTTP 200");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (shots) await batch.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await screenshot(page, viewport, "empty-held");
    await assertEmpty("while list response held");

    const delivered = page.waitForResponse((response) => isDatasetList(response.request()));
    release();
    assert.equal(await (await delivered).finished(), null);
    await assertEmpty("after list response delivered");
  } finally {
    release();
    await page.close();
  }
}

const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

async function runAtViewport(browser, viewport) {
  let workflow;
  let dataset;
  try {
    workflow = await request("/api/workflows", "POST", {
      name: `Quality reconnect ${fixtureSuffix}`,
      graph_json: {
        nodes: [
          { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
          { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    dataset = await request("/api/datasets", "POST", { workflow_id: workflow.id, name: "Order support" });
    const item = await request(`/api/datasets/${dataset.id}/items`, "POST", {
      input_text: example,
      expected_output: "Ask for the order number.",
    });
    const paths = {
      "/api/datasets": "dataset list",
      [`/api/datasets/${dataset.id}`]: "dataset detail",
      [`/api/workflows/${workflow.id}/versions`]: "versions",
      "/api/meta/models": "model catalog",
    };
    const visited = await checkReconnect(browser, viewport, workflow, paths, true);
    const cold = await checkReconnect(browser, viewport, workflow, paths, false);
    console.log(`GETs (HTTP 200): initial=${total(visited.initial)}, hidden offline=${total(visited.offline)}, hidden reconnect=${total(visited.online)}, re-entry=${total(visited.reentry)}, cold offline=${total(cold.offline)}, cold reconnect=${total(cold.online)}`);
    console.log(`Hidden reconnect: ${JSON.stringify(visited.online)}; re-entry: ${JSON.stringify(visited.reentry)}`);
    for (const endpoint of Object.values(paths)) {
      assert(visited.initial[endpoint] > 0, `No initial Quality read: ${endpoint}`);
    }
    assert.equal(total(cold.offline), 0, "Cold Nodes made reads while offline");
    assert.equal(total(cold.online), 0, "Cold Nodes made reads on reconnect");
    assert.equal(total(visited.offline), 0, "Hidden Quality made reads while offline");
    assert.equal(total(visited.online), 0, "Hidden Quality made reads on reconnect");
    for (const endpoint of Object.values(paths)) {
      assert(visited.reentry[endpoint] > 0, `Quality did not refresh on re-entry: ${endpoint}`);
    }
    await request(`/api/datasets/${dataset.id}/items/${item.id}`, "DELETE");
    await checkEmptyReentry(browser, viewport, workflow);
  } finally {
    try {
      if (dataset) await request(`/api/datasets/${dataset.id}`, "DELETE");
    } finally {
      if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
    }
  }
}

if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    const label = `${viewport.width}x${viewport.height}`;
    try {
      console.log(label);
      await runAtViewport(browser, viewport);
      console.log(`PASS ${label}`);
    } catch (error) {
      console.error(`FAIL ${label}: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
