// With a production frontend and disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/node-inspector-reference-gating.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN (match the frontend build), and an existing SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = new URL(process.env.API_ORIGIN ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").origin;
const screenshotDir = process.env.SCREENSHOT_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const endpoints = ["credentials", "eval-presets", "knowledge", "prompts", "workflows"];
const suffix = randomUUID().slice(0, 8);
const name = label => `${label} ${suffix}`;
const cleanup = [];
const failures = [];

async function create(resource, body) {
  const path = `/api/${resource}`;
  const response = await fetch(api + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert(response.ok, `Create ${resource}: HTTP ${response.status} ${await response.clone().text()}`);
  const row = await response.json();
  cleanup.unshift(`${path}/${row.id}`);
  return row;
}

function graph(scenarios) {
  const data = [
    { nodeType: "trigger", triggerType: "manual" },
    ...scenarios.map(({ nodeType, config }) => ({ nodeType, ...config })),
    { nodeType: "end" },
  ];
  const nodes = data.map((node, i) => ({
    id: `step-${i}`,
    position: { x: (i % 4) * 260, y: Math.floor(i / 4) * 160 },
    data: { ...node, label: `${node.nodeType} ${i}` },
  }));
  const edges = nodes.slice(1).map((target, i) => ({
    id: `edge-${i}`,
    source: nodes[i].id,
    target: target.id,
    ...(nodes[i].data.routes || nodes[i].data.categories ? { data: { route: "next" } } : {}),
  }));
  return { nodes, edges };
}

async function checkOption(page, panel, [field, option]) {
  const trigger = panel.locator(`[role="combobox"][id$="-${field}"]`);
  await trigger.click();
  await page.getByRole("option", { name: option, exact: true }).waitFor();
  await page.keyboard.press("Escape");
}

function trackReferenceRequests(page) {
  const requests = [];
  const pending = new Map();
  let lastActivity = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== api || request.method() !== "GET") return;
    const endpoint = endpoints.find(resource => url.pathname === `/api/${resource}`);
    if (!endpoint) return;
    const record = { endpoint };
    requests.push(record);
    pending.set(request, record);
    lastActivity = performance.now();
  });
  page.on("response", response => {
    const record = pending.get(response.request());
    if (record) record.status = response.status();
  });
  const finish = request => {
    if (pending.delete(request)) lastActivity = performance.now();
  };
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);

  async function settle(label) {
    // After the UI is ready, allow a bounded quiet period for unexpected GETs.
    // Every observed request must finish, even if the quiet window has elapsed.
    const start = performance.now();
    while (pending.size || performance.now() - Math.max(start, lastActivity) < 500) {
      assert(performance.now() - start < 8_000, `${label}: reference requests did not settle`);
      await delay(25);
    }
  }

  return { requests, settle };
}

async function checkScenario(browser, viewport, workflowId, steps, checkInitial) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  const { requests, settle } = trackReferenceRequests(page);
  const counts = (label, since, expected) => {
    const observed = requests.slice(since);
    const seen = observed.map(({ endpoint }) => endpoint).sort();
    console.log(`${viewport.width}px | ${label} | ${seen.length} | ${seen.join(", ") || "—"}`);
    if (JSON.stringify(seen) !== JSON.stringify([...expected].sort())) {
      failures.push(`${viewport.width}px ${label}: expected ${expected.join(", ") || "no list GETs"}, got ${seen.join(", ") || "no list GETs"}`);
    }
    for (const { endpoint, status } of observed) {
      assert.equal(status, 200, `${label}: ${endpoint} GET should succeed`);
    }
  };
  try {
    const panel = page.getByRole("tabpanel", { name: "Configure" });
    const [workflowResponse] = await Promise.all([
      page.waitForResponse(response => response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/workflows/${workflowId}`),
      page.goto(`${frontend}/workflows/${workflowId}`),
    ]);
    assert.equal(new URL(workflowResponse.url()).origin, api, "API_ORIGIN must match the frontend build's API origin");
    await page.locator('.react-flow__node[data-id="step-0"]').waitFor();
    assert.equal(await panel.isVisible(), false, "The workflow opens without a selection");
    await settle("No selection");
    if (checkInitial) counts("No selection", 0, []);
    let before = requests.length;
    for (const { index, label, options = [], expected, screenshot } of steps) {
      const node = page.locator(`.react-flow__node[data-id="step-${index}"]`);
      await node.press("Enter");
      await panel.waitFor();
      await panel.getByRole("textbox", { name: "Node label" }).waitFor();
      for (const option of options) await checkOption(page, panel, option);
      if (screenshotDir && screenshot) {
        const [field, option] = options[0];
        await panel.locator(`[role="combobox"][id$="-${field}"]`).click();
        await page.getByRole("option", { name: option, exact: true }).waitFor();
        await page.screenshot({ path: join(screenshotDir, `node-inspector-${viewport.width}.png`), animations: "disabled" });
        await page.keyboard.press("Escape");
      }
      await settle(label);
      await page.getByRole("button", { name: "Close panel" }).click();
      await panel.waitFor({ state: "hidden" });
      await settle(label);
      counts(label, before, expected);
      before = requests.length;
    }
  } finally {
    await page.close();
  }
}

let browser;
try {
  const openai = await create("credentials", { name: name("OpenAI fixture"), type: "openai", config: { api_key: "fixture-key" } });
  const slack = await create("credentials", { name: name("Slack fixture"), type: "slack", config: {} });
  const target = await create("workflows", { name: name("Target workflow"), graph_json: graph([]) });
  const prompt = await create("prompts", { name: name("Registry prompt"), template: "Fixture prompt" });
  const library = await create("knowledge", { name: name("Knowledge library") });
  const rubric = await create("eval-presets", {
    name: `inspector-${suffix}`, label: name("Eval rubric"), criteria: "Fixture criterion",
  });
  const modelOption = ["node-credential", openai.name];
  const scenarios = [
    { nodeType: "evaluation", config: { provider: "openai" }, options: [["eval-preset", `${rubric.label} (custom)`], modelOption], expected: ["eval-presets", "credentials"], screenshot: true },
    { nodeType: "agent", config: { provider: "openai" }, options: [["prompt-ref", `${prompt.name} (v${prompt.current_version})`], modelOption], expected: ["prompts", "credentials"] },
    { nodeType: "kb_retrieve", config: { kbSource: "library", knowledgeBaseId: library.id }, options: [["kb-library", library.name]], expected: ["knowledge"] },
    { nodeType: "sub_workflow", config: { subWorkflowId: target.id }, options: [["subworkflow-id", target.name]], expected: ["workflows"] },
    { nodeType: "iteration", options: [["iteration-subworkflow", target.name]], expected: ["workflows"] },
    { nodeType: "integration", options: [["credential-name", slack.name]], expected: ["credentials"] },
    { nodeType: "human_approval", options: [["approval-slack", slack.name]], expected: ["credentials"] },
    ...["router", "classifier", "summarizer", "translator", "extractor"].map(nodeType => ({
      nodeType,
      config: { provider: "openai", ...(nodeType === "router" ? { routes: ["next"] } : {}), ...(nodeType === "classifier" ? { categories: ["next"] } : {}) },
      options: [modelOption],
      expected: ["credentials"],
    })),
    { nodeType: "guardrail", config: { rules: { guardrail_type: "llm", guardrail_provider: "openai" } }, options: [["guardrail-credential", openai.name]], expected: ["credentials"] },
    { nodeType: "kb_retrieve", label: "kb_retrieve (inline)", expected: [] },
    { nodeType: "guardrail", label: "guardrail (rules)", expected: [] },
    { nodeType: "tool", config: { toolType: "http" }, expected: [] },
  ].map((scenario, i) => ({ label: scenario.nodeType, ...scenario, index: i + 1 }));
  const workflow = await create("workflows", { name: name("Inspector benchmark"), graph_json: graph(scenarios) });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    // Isolate cold selections so a shared resource can't mask a missing gate.
    for (const [index, scenario] of scenarios.entries()) {
      await checkScenario(browser, viewport, workflow.id, [scenario], index === 0);
    }
    const [evaluation, agent, knowledge, subWorkflow, iteration] = scenarios;
    await checkScenario(browser, viewport, workflow.id, [
      { ...evaluation, screenshot: false, label: "Switch sequence: evaluation" },
      { ...agent, expected: ["prompts"], label: "Switch sequence: agent" },
      { ...knowledge, label: "Switch sequence: knowledge" },
      { ...subWorkflow, label: "Switch sequence: sub-workflow" },
      { ...iteration, expected: [], label: "Switch sequence: iteration (cached workflows)" },
      { ...evaluation, expected: [], screenshot: false, label: "Switch sequence: return to evaluation (cached)" },
    ], false);
  }
  assert.deepEqual(failures, []);
  console.log("Node inspector reference gating checks passed.");
} finally {
  await browser?.close();
  for (const path of cleanup) {
    try {
      const response = await fetch(api + path, { method: "DELETE" });
      assert(response.ok, `Delete ${path}: HTTP ${response.status}`);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
}
