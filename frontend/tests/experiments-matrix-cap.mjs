// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/experiments-matrix-cap.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const experimentsUrl = `${api}/api/experiments`;
const cap = 10;
const experimentIds = [];
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", payload) {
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

async function waitForExperiments(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (const id of experimentIds) {
    for (;;) {
      const { status } = await request(`/api/experiments/${id}`);
      if (status === "completed" || status === "failed") break;
      assert(Date.now() < deadline, `Experiment ${id} still ${status} after ${timeoutMs}ms`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

async function openExperiments(page) {
  const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
  const quality = page.getByRole("tab", { name: "Quality", exact: true });
  await show.or(quality).filter({ visible: true }).first().waitFor();
  if (await show.isVisible()) await show.click();
  await quality.click();
  const run = page.getByText("Run experiment", { exact: true }).locator("xpath=../..");
  await run.getByRole("group", { name: "Matrix models" }).getByRole("button").first().waitFor();
  return run;
}

// Full viewport on phones; the visible part of the tools panel on desktop.
async function screenshot(page, run, name, width) {
  if (!evidence) return;
  await run.getByText(/^Matrix: run the same dataset/).evaluate(el => el.scrollIntoView({ block: "start" }));
  const path = join(evidence, `matrix-cap-${name}-${width}.png`);
  const panel = await run.locator("xpath=ancestor::*[@role='tabpanel'][1]").boundingBox();
  const { height } = page.viewportSize();
  const clip = width === 390 || !panel ? undefined
    : { x: panel.x, y: Math.max(panel.y, 0), width: panel.width, height: Math.min(panel.y + panel.height, height) - Math.max(panel.y, 0) };
  await page.screenshot({ path, clip, animations: "disabled" });
}

async function checkWidth(browser, viewport, workflowId) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  const posts = [];
  page.on("request", r => {
    if (r.url() === experimentsUrl && r.method() === "POST") posts.push(r.postDataJSON());
  });
  try {
    await page.goto(`${frontend}/workflows/${workflowId}`);
    const run = await openExperiments(page);
    const chips = run.getByRole("group", { name: "Matrix models" }).getByRole("button");
    const pressed = run.getByRole("group", { name: "Matrix models" }).locator('button[aria-pressed="true"]');
    const matrix = run.getByRole("button", { name: /^Matrix/ });
    const hint = run.getByText("Choose 2–10 models", { exact: true });
    assert((await chips.count()) > cap, `catalog needs more than ${cap} models`);

    await chips.nth(0).click();
    assert(await matrix.isDisabled(), "Matrix enabled with one model");
    for (let i = 1; i < cap; i++) await chips.nth(i).click();
    assert.equal(await pressed.count(), cap);
    const eleventh = chips.nth(cap);
    const eleventhEnabled = await eleventh.isEnabled();
    if (eleventhEnabled) await eleventh.click();
    const selected = await pressed.count();
    const label = (await matrix.textContent()).trim();
    const hintVisible = await hint.isVisible();
    await screenshot(page, run, "max", width);

    let status = null;
    if (await matrix.isEnabled()) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === experimentsUrl && r.request().method() === "POST"),
        matrix.click(),
      ]);
      status = response.status();
      if (response.ok()) experimentIds.push((await response.json()).id);
      await page.getByText(/Matrix started|capped|Failed/).first().waitFor();
      await screenshot(page, run, "launch", width);
    }
    console.log(`${width}px: 11th chip enabled=${eleventhEnabled}, selected=${selected}, button="${label}", hint=${hintVisible}, POST models=${posts.at(-1)?.models.length ?? "-"} → HTTP ${status ?? "-"}`);
    assert(!eleventhEnabled, "An 11th model can be selected");
    assert.equal(selected, cap);
    assert(hintVisible, "Range hint missing");
    assert.equal(status, 201, "Matrix launch at the cap did not start an experiment");
    assert.equal(posts.at(-1).models.length, cap);
    assert(await run.getByText(`${cap}/${cap} selected`, { exact: true }).isVisible());

    await chips.nth(0).click();
    assert.equal(await pressed.count(), cap - 1);
    assert(await eleventh.isEnabled(), "Deselecting did not free a slot");
    assert(await run.getByText(`${cap - 1}/${cap} selected`, { exact: true }).isVisible());
    await eleventh.click();
    assert.equal(await eleventh.getAttribute("aria-pressed"), "true");
    assert(await chips.nth(0).isDisabled(), "Cap not re-applied after swapping");
    console.log(`PASS ${width}px: capped at ${cap}, 11th disabled, deselect frees a slot, launch HTTP ${status} with ${cap} models`);
  } finally {
    await page.close();
  }
}

let workflow;
let browser;
try {
  if (evidence) await mkdir(evidence, { recursive: true });
  workflow = await request("/api/workflows", "POST", {
    name: `Matrix cap regression ${Date.now()}`,
    graph_json: {
      nodes: [
        { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  });
  const dataset = await request("/api/datasets", "POST", { workflow_id: workflow.id, name: "Matrix cap inputs" });
  await request(`/api/datasets/${dataset.id}/items`, "POST", { input_text: "Compare models" });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkWidth(browser, viewport, workflow.id);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px: ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  try {
    await browser?.close();
    await waitForExperiments();
  } finally {
    if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
  }
}
