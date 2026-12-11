// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/experiments-empty-dataset.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const guidance = "Add an example to this dataset to run an experiment.";

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function checkWidth(browser, viewport) {
  const { width } = viewport;
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  let workflow;
  let testFailed = false;
  try {
    const suffix = randomUUID().slice(0, 8);
    workflow = await request("/api/workflows", "POST", {
      name: `Experiment check ${suffix}`,
      graph_json: {
        nodes: [
          { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    const dataset = await request("/api/datasets", "POST", {
      workflow_id: workflow.id,
      name: `Batch examples ${suffix}`,
    });

    const isExperimentPost = (req) => req.url() === `${api}/api/experiments` && req.method() === "POST";
    let experimentPosts = 0;
    let datasetListReads = 0;
    let datasetDetailReads = 0;
    page.on("request", (req) => {
      if (isExperimentPost(req)) experimentPosts++;
      if (req.method() !== "GET") return;
      if (req.url() === `${api}/api/datasets?workflow_id=${workflow.id}`) datasetListReads++;
      if (req.url() === `${api}/api/datasets/${dataset.id}`) datasetDetailReads++;
    });
    const screenshot = async (state) => {
      if (evidence) {
        await page.screenshot({ path: join(evidence, `empty-batch-${width}-${state}.png`), animations: "disabled" });
      }
    };

    await page.goto(`${frontend}/workflows/${workflow.id}`);
    const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
    const quality = page.getByRole("tab", { name: "Quality", exact: true });
    await show.or(quality).filter({ visible: true }).first().waitFor();
    if (await show.isVisible()) await show.click();
    await quality.click();

    const datasetPicker = page.getByRole("combobox", { name: "Dataset", exact: true });
    await datasetPicker.click();
    await page.getByRole("option", { name: `${dataset.name} (0)`, exact: true }).click();
    await page.getByText(`${dataset.name} · 0 examples`, { exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Baseline version", exact: true }).click();
    await page.getByRole("option", { name: "v1", exact: true }).click();
    const models = page.getByRole("group", { name: "Matrix models" }).getByRole("button");
    await models.nth(0).click();
    await models.nth(1).click();

    const batch = page.getByRole("button", { name: "Batch", exact: true });
    const regression = page.getByRole("button", { name: "Regression", exact: true });
    const matrix = page.getByRole("button", { name: "Matrix (2 models)", exact: true });
    const launches = [batch, regression, matrix];
    const hint = page.getByRole("status").filter({ hasText: guidance });
    const disabled = await Promise.all(launches.map((button) => button.isDisabled()));
    const guidanceVisible = await hint.isVisible();
    await batch.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await screenshot("empty");

    let emptyStatus = "none";
    if (!disabled[0]) {
      const [response] = await Promise.all([
        page.waitForResponse((res) => isExperimentPost(res.request())),
        batch.click(),
      ]);
      emptyStatus = `HTTP ${response.status()} ${(await response.json()).detail}`;
      await page.getByText("Dataset has no items", { exact: true }).waitFor();
      await screenshot("server-error");
    } else {
      // Native disabled buttons must not dispatch the launch even if clicked.
      for (const button of launches) await button.evaluate((element) => element.click());
    }
    const emptyPosts = experimentPosts;
    console.log(`${width}px empty: Batch/Regression/Matrix disabled=${disabled.join("/")}; guidance=${guidanceVisible}; dataset list/detail GETs=${datasetListReads}/${datasetDetailReads}; experiment POSTs=${emptyPosts}; response=${emptyStatus}`);

    const item = page.getByRole("textbox", { name: "Add test input", exact: true });
    await item.fill("First example");
    const [added] = await Promise.all([
      page.waitForResponse((res) => res.url() === `${api}/api/datasets/${dataset.id}/items` && res.request().method() === "POST"),
      item.press("Enter"),
    ]);
    assert.equal(added.status(), 201);
    // Wait for the list query's count as well as the separate examples detail query.
    await datasetPicker.getByText(`${dataset.name} (1)`, { exact: true }).waitFor();
    await page.getByText(`${dataset.name} · 1 examples`, { exact: true }).waitFor();
    await hint.waitFor({ state: "hidden" });
    const enabled = await Promise.all(launches.map((button) => button.isEnabled()));
    assert.deepEqual(enabled, [true, true, true], "Adding the first example must enable all configured launch modes");
    console.log(`${width}px after first example: HTTP ${added.status()}; selected dataset count=1; Batch/Regression/Matrix enabled=${enabled.join("/")}; cumulative dataset list/detail GETs=${datasetListReads}/${datasetDetailReads}`);

    assert.deepEqual(disabled, [true, true, true], "Known-empty dataset must disable every launch mode");
    assert(guidanceVisible, "Missing inline empty-dataset guidance");
    assert.equal(emptyPosts, 0, "A known-empty dataset must not send an experiment POST");
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    try {
      try {
        await page.close();
      } finally {
        if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
      }
    } catch (error) {
      if (!testFailed) throw error;
      console.error(`${width}px cleanup also failed:`, error);
    }
  }
  console.log(`PASS ${width}px`);
}

let browser;
try {
  if (evidence) await mkdir(evidence, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkWidth(browser, viewport);
    } catch (error) {
      console.error(`FAIL ${viewport.width}px: ${error}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser?.close();
}
