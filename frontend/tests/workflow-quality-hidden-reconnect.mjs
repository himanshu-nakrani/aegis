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
  page.on("request", (req) => {
    const endpoint = paths[new URL(req.url()).pathname];
    if (req.method() === "GET" && endpoint) reads.set(req, { endpoint, status: null });
  });
  page.on("requestfinished", async (req) => {
    const read = reads.get(req);
    if (read) read.status = (await req.response()).status();
  });

  return async (action) => {
    reads.clear();
    await action();
    const deadline = Date.now() + 10_000;
    do {
      const size = reads.size;
      const pending = [...reads.values()].some(({ status }) => status === null);
      await delay(quietPeriodMs);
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
  };
}

async function checkReconnect(browser, viewport, workflow, paths, visitQuality) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(15_000);
  try {
    const measure = observeReads(page, paths);
    await page.clock.install();
    await page.goto(`${frontend}/workflows/${workflow.id}`);
    const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
    const quality = page.getByRole("tab", { name: "Quality", exact: true });
    const nodes = page.getByRole("tab", { name: "Nodes", exact: true, selected: true });
    const panel = page.getByRole("tabpanel", { name: "Quality" });
    const input = panel.getByRole("textbox", { name: "Add test input", exact: true });
    const savedExample = panel.getByText(example, { exact: true });

    await show.or(nodes).filter({ visible: true }).first().waitFor();
    if (await show.isVisible()) await show.click();
    await nodes.waitFor();

    async function screenshot(state) {
      if (!shots) return;
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(shots, `${state}-${viewport.width}.png`), animations: "disabled" });
    }

    let initial;
    if (visitQuality) {
      initial = await measure(async () => {
        await quality.click();
        await input.waitFor();
        await savedExample.waitFor();
      });
      await page.getByRole("tab", { name: "Nodes", exact: true }).click();
      await panel.waitFor({ state: "hidden" });
    }
    await nodes.waitFor();
    await page.clock.fastForward(31_000);
    const offline = await measure(() => page.evaluate(() => window.dispatchEvent(new Event("offline"))));
    const online = await measure(() => page.evaluate(() => window.dispatchEvent(new Event("online"))));
    await nodes.waitFor();
    await panel.waitFor({ state: "hidden" });
    if (!visitQuality) return { offline, online };

    await screenshot("nodes");
    const reentry = await measure(async () => {
      await quality.click();
      await input.waitFor();
      await savedExample.waitFor();
    });
    if (shots) await input.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await screenshot("quality");
    return { initial, offline, online, reentry };
  } finally {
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
    await request(`/api/datasets/${dataset.id}/items`, "POST", {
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
