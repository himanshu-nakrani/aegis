// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/experiments-matrix-catalog.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const catalogUrl = `${api}/api/meta/models`;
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

async function openExperiments(page) {
  const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
  const quality = page.getByRole("tab", { name: "Quality", exact: true });
  await show.or(quality).filter({ visible: true }).first().waitFor();
  if (await show.isVisible()) await show.click();
  await quality.click();
  const run = page.getByText("Run experiment", { exact: true }).locator("xpath=../..");
  await run.getByRole("button", { name: "Regression", exact: true }).waitFor();
  return run;
}

function modelButtons(run) {
  return run.getByRole("group", { name: "Matrix models" }).getByRole("button");
}

async function assertModels(run, expected) {
  const buttons = modelButtons(run);
  await buttons.first().waitFor();
  assert.deepEqual((await buttons.allTextContents()).map(label => label.trim()), expected);
}

async function screenshot(locator, name, width) {
  if (evidence) {
    await locator.screenshot({ path: join(evidence, `matrix-${name}-${width}.png`), animations: "disabled" });
  }
}

async function checkWidth(browser, viewport, workflowId, expected) {
  const { width } = viewport;
  const options = { viewport, reducedMotion: "reduce", hasTouch: width === 390 };
  const healthy = await browser.newPage(options);
  try {
    await healthy.goto(`${frontend}/workflows/${workflowId}`);
    const run = await openExperiments(healthy);
    await assertModels(run, expected);
    await screenshot(run.getByRole("group", { name: "Matrix models" }).locator("xpath=.."), "healthy", width);
  } finally {
    await healthy.close();
  }

  const page = await browser.newPage(options);
  page.setDefaultTimeout(10_000);
  let attempts = 0;
  let releaseFirst;
  const holdFirst = new Promise(resolve => { releaseFirst = resolve; });
  const failCatalog = async route => {
    if (route.request().method() !== "GET") return route.continue();
    if (++attempts === 1) await holdFirst;
    await route.fulfill({
      status: 503,
      headers: { "access-control-allow-origin": frontend },
      json: { detail: "Model catalog unavailable" },
    });
  };
  try {
    await page.goto(`${frontend}/workflows/${workflowId}`);
    await page.route(catalogUrl, failCatalog);
    const [run] = await Promise.all([
      openExperiments(page),
      page.waitForRequest(r => r.url() === catalogUrl && r.method() === "GET"),
    ]);
    const description = run.getByText(/^Matrix: run the same dataset/);
    const loading = (await description.isVisible()) &&
      (await run.getByText("Loading models…", { exact: true }).isVisible());
    if (loading) await screenshot(run, "loading", width);

    const last = page.waitForResponse(r => r.url() === catalogUrl && r.status() === 503 && attempts === 3);
    releaseFirst();
    await (await last).finished();
    const retry = run.getByRole("button", { name: "Retry", exact: true });
    const error = run.getByText("Couldn't load model catalog", { exact: true });
    try {
      await error.waitFor({ timeout: 2_000 });
    } catch (failure) {
      if (failure.name !== "TimeoutError") throw failure;
    }
    assert.equal(attempts, 3);
    assert(await run.getByRole("button", { name: "Batch", exact: true }).isEnabled());
    assert(await run.getByRole("button", { name: "Regression", exact: true }).isEnabled());
    assert.equal(await modelButtons(run).count(), 0);
    await screenshot(run, "failure", width);
    const matrixVisible = await description.isVisible();
    const retryVisible = await retry.isVisible();
    console.log(`${width}px: healthy=${expected.length} models; after ${attempts} HTTP 503s: Batch/Regression enabled, Matrix=${matrixVisible}, Retry=${retryVisible}; initial loading=${loading}`);
    assert(matrixVisible && retryVisible && await error.isVisible(), "Matrix disappeared or lacks a catalog error with Retry");
    assert(loading, "Matrix did not show a loading state while the first response was held");

    await page.unroute(catalogUrl, failCatalog);
    const [recovered] = await Promise.all([
      page.waitForResponse(r => r.url() === catalogUrl && r.request().method() === "GET"),
      retry.click(),
    ]);
    assert.equal(recovered.status(), 200);
    await assertModels(run, expected);
    assert(!(await error.isVisible()));
    console.log(`PASS ${width}px: Retry returned HTTP 200 and restored all ${expected.length} models`);

    // Remount the panel after its cached catalog is stale, so the outage is
    // detected by a background fetch while the model choices stay available.
    await page.getByRole("button", { name: "Hide workflow tools", exact: true }).click();
    await run.waitFor({ state: "detached" });
    await page.clock.setFixedTime(await page.evaluate(() => Date.now() + 31_000));
    attempts = 0;
    await page.route(catalogUrl, failCatalog);
    await openExperiments(page);
    await error.waitFor();
    assert.equal(attempts, 3);
    await assertModels(run, expected);

    await page.unroute(catalogUrl, failCatalog);
    let releaseRetry;
    const holdRetry = new Promise(resolve => { releaseRetry = resolve; });
    await page.route(catalogUrl, async route => {
      if (route.request().method() === "GET") await holdRetry;
      await route.continue();
    });
    try {
      const loadingRetry = run.getByText("Retrying model catalog…", { exact: true });
      await retry.click();
      await loadingRetry.waitFor({ timeout: 2_000 });
      assert(!(await retry.isVisible()), "Retry remained available during the cached refetch");
      await assertModels(run, expected);
      const refreshed = page.waitForResponse(r => r.url() === catalogUrl && r.request().method() === "GET");
      releaseRetry();
      assert.equal((await refreshed).status(), 200);
    } finally {
      releaseRetry();
    }
    await run.getByText("Retrying model catalog…", { exact: true }).waitFor({ state: "hidden" });
    assert(!(await error.isVisible()));
    console.log(`PASS ${width}px: cached Retry shows progress, hides Retry, and keeps all ${expected.length} models`);
  } finally {
    releaseFirst();
    await page.close();
  }
}

let workflow;
let browser;
try {
  if (evidence) await mkdir(evidence, { recursive: true });
  const { providers } = await request("/api/meta/models");
  const expected = providers.flatMap(provider =>
    [...new Set(provider.models.length ? provider.models : [provider.default])]
      .map(model => `${provider.provider}/${model}`)
  );
  assert(expected.length > 0, "The healthy catalog must contain models");
  workflow = await request("/api/workflows", "POST", {
    name: "Matrix catalog regression",
    graph_json: {
      nodes: [
        { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkWidth(browser, viewport, workflow.id, expected);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px: ${error}`);
      process.exitCode = 1;
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
  }
}
