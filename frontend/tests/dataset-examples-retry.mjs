// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/dataset-examples-retry.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, EVIDENCE_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const builds = [["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const exampleInput = "A customer asks to update their shipping address.";
const exampleOutput = "Confirm the order number before updating the address.";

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

async function selectDataset(page, frontend, workflow, dataset) {
  await page.goto(`${frontend}/workflows/${workflow.id}`);
  const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
  const quality = page.getByRole("tab", { name: "Quality", exact: true });
  await show.or(quality).filter({ visible: true }).first().waitFor();
  if (await show.isVisible()) await show.click();
  await quality.click();
  await page.getByRole("combobox", { name: "Dataset", exact: true }).click();
  await page.getByRole("option").filter({ hasText: dataset.name }).click();
}

async function expectExample(page) {
  await page.getByText(exampleInput, { exact: true }).waitFor();
  await page.getByText(`Expected: ${exampleOutput}`, { exact: true }).waitFor();
}

function unavailable(route, frontend) {
  return route.fulfill({
    status: 503,
    headers: { "access-control-allow-origin": frontend },
    json: { detail: "Dataset unavailable" },
  });
}

async function screenshot(page, name) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.getByLabel("Import dataset CSV").evaluate(element => element.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled" });
}

async function checkWidth(browser, build, frontend, viewport, workflow, dataset) {
  const options = { viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 };
  const label = `${build} ${viewport.width}px`;
  const url = `${api}/api/datasets/${dataset.id}`;
  const isDatasetGet = req => req.url() === url && req.method() === "GET";

  let healthyRequests = 0;
  const healthy = await browser.newPage(options);
  healthy.setDefaultTimeout(10_000);
  try {
    healthy.on("request", req => { if (isDatasetGet(req)) healthyRequests++; });
    await selectDataset(healthy, frontend, workflow, dataset);
    await expectExample(healthy);
    await screenshot(healthy, `${build}-healthy-${viewport.width}`);
    assert.equal(healthyRequests, 1);
  } finally {
    await healthy.close();
  }

  const page = await browser.newPage(options);
  page.setDefaultTimeout(10_000);
  let initialRequests = 0;
  let retryRequests = 0;
  let retryPhase = false;
  let releaseRetry;
  const held = new Promise(resolve => { releaseRetry = resolve; });
  try {
    await page.route(url, async route => {
      if (!isDatasetGet(route.request())) return route.continue();
      if (retryPhase) {
        retryRequests++;
        await held;
        return route.continue();
      }
      initialRequests++;
      await unavailable(route, frontend);
    });

    await selectDataset(page, frontend, workflow, dataset);
    const retry = page.getByRole("button", { name: "Retry dataset examples", exact: true });
    const retrying = page.getByRole("button", { name: "Retrying…", exact: true });
    const loading = page.getByText("Loading dataset examples…", { exact: true });
    const failure = page.getByText("Couldn't load dataset examples", { exact: true });
    await retry.waitFor();
    assert.equal(initialRequests, 3);
    const button = await retry.elementHandle();
    await retry.focus();
    assert(await button.evaluate(el => document.activeElement === el));

    retryPhase = true;
    const started = page.waitForRequest(isDatasetGet);
    await page.keyboard.press("Enter");
    await started;
    await retrying.or(loading).waitFor();
    const active = await button.evaluate(el => ({
      sameButton: el.isConnected && document.activeElement === el,
      tag: document.activeElement?.tagName,
      blocked: el.getAttribute("aria-disabled") === "true",
    }));
    const failureVisible = await failure.isVisible();
    const progress = await page.getByRole("status").filter({ hasText: "Retry in progress" }).count() === 1;
    const retryVisible = await retrying.isVisible();
    await screenshot(page, `${build}-held-${viewport.width}`);

    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    const recovered = page.waitForResponse(res => isDatasetGet(res.request()));
    releaseRetry();
    assert.equal((await recovered).status(), 200);
    await expectExample(page);
    assert(!(await failure.isVisible()));
    assert(!(await retrying.isVisible()));
    console.log(`${label}: GETs healthy=${healthyRequests}, initial outage=${initialRequests}, retry=${retryRequests}; held Retry=${retryVisible}, focus=${active.tag}, same button focused=${active.sameButton}, failure=${failureVisible}, progress=${progress}; recovered HTTP 200`);
    assert.equal(retryRequests, 1, "duplicate activation started another GET");
    assert(active.sameButton && retryVisible && active.blocked && failureVisible && progress,
      "the held retry must preserve the focused button and failure context, block activation, and announce progress");
    console.log(`PASS ${label}`);
  } finally {
    releaseRetry();
    await page.close();
  }
}

async function checkRetryFailure(browser, build, frontend, viewport, workflow, dataset) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: viewport.width === 390 });
  page.setDefaultTimeout(10_000);
  try {
    let attempts = 0;
    await page.route(`${api}/api/datasets/${dataset.id}`, route => {
      if (route.request().method() !== "GET") return route.continue();
      attempts++;
      return unavailable(route, frontend);
    });
    await selectDataset(page, frontend, workflow, dataset);
    const retry = page.getByRole("button", { name: "Retry dataset examples", exact: true });
    await retry.waitFor();
    assert.equal(attempts, 3);
    const status = page.getByRole("status").filter({ hasText: "Retry failed. Try again." });
    assert.equal(await status.count(), 0, "the initial failure is not a failed retry");
    const button = await retry.elementHandle();
    await retry.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Retrying…", exact: true }).waitFor();
    await status.waitFor();
    assert.equal(attempts, 6);
    assert(await retry.isEnabled());
    assert(await button.evaluate(el => document.activeElement === el));
    console.log(`PASS ${build} ${viewport.width}px: a failed retry announces the outcome and re-enables the same focused button`);
  } finally {
    await page.close();
  }
}

let workflow;
let dataset;
let browser;
try {
  if (evidence) await mkdir(evidence, { recursive: true });
  const token = randomUUID().slice(0, 8);
  workflow = await request("/api/workflows", "POST", {
    name: `Dataset retry ${token}`,
    graph_json: {
      nodes: [
        { id: "start", type: "baseNode", position: { x: 100, y: 100 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "end", type: "baseNode", position: { x: 400, y: 100 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "start-end", source: "start", target: "end" }],
    },
  });
  dataset = await request("/api/datasets", "POST", { workflow_id: workflow.id, name: `Support examples ${token}` });
  await request(`/api/datasets/${dataset.id}/items`, "POST", {
    input_text: exampleInput,
    expected_output: exampleOutput,
  });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const [build, frontend] of builds) {
    for (const viewport of viewports) {
      try {
        await checkWidth(browser, build, frontend, viewport, workflow, dataset);
        await checkRetryFailure(browser, build, frontend, viewport, workflow, dataset);
      } catch (error) {
        console.error(`FAIL ${build} ${viewport.width}px: ${error}`);
        process.exitCode = 1;
      }
    }
  }
} finally {
  try {
    await browser?.close();
    if (dataset) await request(`/api/datasets/${dataset.id}`, "DELETE");
  } finally {
    if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
  }
}
