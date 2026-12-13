// With the production frontend and a local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/repair-release-check-dataset.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method = "GET", body) {
  const response = await fetch(new URL(path, api), {
    method,
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) {
    throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text().catch(() => "")}`);
  }
  if (response.status !== 204) return response.json();
}

function calculatorGraph(label) {
  return {
    nodes: [
      { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
      { id: "calc", position: { x: 200, y: 0 }, data: { nodeType: "tool", toolType: "calculator", label } },
      { id: "end", position: { x: 400, y: 0 }, data: { nodeType: "end", label: "End" } },
    ],
    edges: [
      { id: "e1", source: "trigger", target: "calc" },
      { id: "e2", source: "calc", target: "end" },
    ],
  };
}

async function pollUntil(fn, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForTerminalValidations(repairId) {
  await pollUntil(async () => {
    const detail = await request(`/api/run-repairs/${repairId}`);
    return detail.validations.every((row) => row.status !== "queued" && row.status !== "running");
  }, "repair validations to finish");
}

async function createAdoptedRepairFixture(onWorkflow) {
  const suffix = randomUUID().slice(0, 8);
  const workflow = await request("/api/workflows", "POST", {
    name: `Repair release check ${suffix}`,
    graph_json: calculatorGraph("Calculator base"),
  });
  onWorkflow(workflow);

  const run = await request("/api/runs", "POST", { workflow_id: workflow.id, input_text: "2+2" });
  await pollUntil(async () => {
    const current = await request(`/api/runs/${run.id}`);
    return ["completed", "failed", "cancelled"].includes(current.status) ? current : null;
  }, "source run to finish");

  const repair = await request("/api/run-repairs", "POST", { source_run_id: run.id });
  await request(`/api/run-repairs/${repair.id}/proposals`, "POST", {
    graph_json: calculatorGraph("Calculator candidate"),
    origin: "manual",
  });
  await request(`/api/run-repairs/${repair.id}/candidate`, "POST");

  const validationDataset = await request("/api/datasets", "POST", {
    workflow_id: workflow.id,
    name: `Validation set ${suffix}`,
  });
  await request(`/api/datasets/${validationDataset.id}/items`, "POST", {
    input_text: "3+3",
    expected_output: "6.0",
  });
  const validationDatasetDetail = await request(`/api/datasets/${validationDataset.id}`);

  await request(`/api/run-repairs/${repair.id}/validations`, "POST", {
    evaluator: "exact",
    mode: "paired",
    dataset_id: validationDataset.id,
    dataset_revision: validationDatasetDetail.revision,
    expected_output: "4.0",
  });
  await waitForTerminalValidations(repair.id);

  const preAdopt = await request(`/api/run-repairs/${repair.id}`);
  await request(`/api/run-repairs/${repair.id}/adopt`, "POST", {
    expected_draft_revision: preAdopt.base_draft_revision,
    adoption_mode: "unvalidated",
    acknowledge_unvalidated: true,
  });

  const heldOut = await request("/api/datasets", "POST", {
    workflow_id: workflow.id,
    name: `Held-out release set ${suffix}`,
  });
  await request(`/api/datasets/${heldOut.id}/items`, "POST", {
    input_text: "5+5",
    expected_output: "10.0",
  });
  await request(`/api/datasets/${heldOut.id}/items`, "POST", {
    input_text: "7+8",
    expected_output: "15.0",
  });
  const heldOutDetail = await request(`/api/datasets/${heldOut.id}`);

  const retryDataset = await request("/api/datasets", "POST", {
    workflow_id: workflow.id,
    name: `Retry release set ${suffix}`,
  });
  await request(`/api/datasets/${retryDataset.id}/items`, "POST", {
    input_text: "9+1",
    expected_output: "10.0",
  });
  const retryDatasetDetail = await request(`/api/datasets/${retryDataset.id}`);

  const emptyDataset = await request("/api/datasets", "POST", {
    workflow_id: workflow.id,
    name: `Empty release set ${suffix}`,
  });

  return { workflow, repair, heldOut: heldOutDetail, retryDataset: retryDatasetDetail, emptyDataset };
}

async function screenshot(page, panel, phase, width) {
  if (!evidence) return;
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, `${phase}-${width}.png`), animations: "disabled" });
}

async function checkViewport(browser, viewport) {
  const page = await browser.newPage({
    viewport,
    hasTouch: viewport.width === 390,
    reducedMotion: "reduce",
  });
  let createdWorkflow;
  let fixture;

  try {
    fixture = await createAdoptedRepairFixture((wf) => { createdWorkflow = wf; });
    const { workflow, repair, heldOut, retryDataset, emptyDataset } = fixture;
    const heldOutUrl = new URL(`/api/datasets/${heldOut.id}`, api).href;
    const retryUrl = new URL(`/api/datasets/${retryDataset.id}`, api).href;
    const releaseCheckUrl = new URL(`/api/run-repairs/${repair.id}/release-checks`, api).href;

    let heldOutRequests = 0;
    page.on("request", (req) => {
      if (req.method() === "GET" && req.url() === heldOutUrl) heldOutRequests++;
    });

    await page.goto(`${frontend}/workflows/${workflow.id}/repairs/${repair.id}`);
    const panel = page.locator("div.rounded.border.border-border.p-3").filter({
      has: page.getByText("Publish evaluated version", { exact: true }),
    });
    await panel.waitFor();

    const select = panel.getByLabel("Regression dataset");
    const runButton = panel.getByRole("button", { name: "Run release check", exact: true });
    assert(await runButton.isDisabled(), "Run release check should start disabled before selecting a dataset");

    // 1. Selecting an owned dataset on an adopted repair fetches its revision, shows preview, and enables Run release check.
    let releaseInitialFetch;
    const initialGate = new Promise((resolve) => { releaseInitialFetch = resolve; });
    let heldOutGated = false;
    await page.route(heldOutUrl, async (route) => {
      if (route.request().method() === "GET" && !heldOutGated) {
        heldOutGated = true;
        await initialGate;
      }
      await route.continue();
    });

    await select.selectOption(heldOut.id);
    const loadingText = panel.getByText("Loading dataset details…", { exact: true });
    await loadingText.waitFor({ timeout: 1000 }).catch(() => {});
    const sawLoading = await loadingText.isVisible();
    releaseInitialFetch();

    const preview = panel.getByText(`Evaluation data preview · dataset revision ${heldOut.revision}`, { exact: true });
    await preview.waitFor({ timeout: 3000 }).catch((cause) => {
      if (cause.name !== "TimeoutError") throw cause;
    });
    await page.unroute(heldOutUrl);
    await screenshot(page, panel, "selected", viewport.width);

    assert(heldOutRequests >= 1, `selecting a release-check dataset must request GET /api/datasets/${heldOut.id}`);
    assert(sawLoading, "selecting a release-check dataset should show loading state while fetching");
    assert(await preview.isVisible(), "Evaluation data preview with dataset revision must render");
    assert(await runButton.isEnabled(), "Run release check must be enabled once dataset revision loads");

    // 2. Dataset fetch failure shows InlineQueryError, keeps Run release check disabled, and recovers via Retry.
    await page.route(retryUrl, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 503,
            headers: { "Access-Control-Allow-Origin": new URL(frontend).origin },
            json: { detail: "Dataset temporarily unavailable" },
          })
        : route.continue()
    );

    let failures = 0;
    await Promise.all([
      page.waitForResponse((res) => res.request().method() === "GET" && res.url() === retryUrl && res.status() === 503 && ++failures === 3),
      select.selectOption(retryDataset.id),
    ]);

    const errorMsg = panel.getByText("Couldn't load dataset details", { exact: true });
    const retryBtn = panel.getByRole("button", { name: "Retry", exact: true });
    const retryingBtn = panel.getByRole("button", { name: "Retrying…", exact: true });
    await errorMsg.waitFor();
    assert(await retryBtn.isVisible(), "dataset error should offer Retry");
    assert(await runButton.isDisabled(), "Run release check must stay disabled when dataset fetch fails");
    await screenshot(page, panel, "error", viewport.width);

    const retryFailed = errorMsg.locator("..").getByRole("status").filter({ hasText: /^Retry failed\. Try again\.$/ });
    assert.equal(await retryFailed.count(), 0, "initial error should not announce a failed retry");
    await retryBtn.click();
    await retryFailed.waitFor({ state: "attached", timeout: 10_000 });
    assert(await retryBtn.isEnabled(), "Retry should remain available after a failed retry");

    await page.unroute(retryUrl);
    let releaseRetry;
    const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
    let retryGated = false;
    await page.route(retryUrl, async (route) => {
      if (route.request().method() === "GET" && !retryGated) {
        retryGated = true;
        await retryGate;
      }
      await route.continue();
    });
    try {
      await retryBtn.click();
      await retryingBtn.waitFor();
      assert(await errorMsg.isVisible(), "error should stay mounted while retrying");
      assert.equal(await retryingBtn.getAttribute("aria-disabled"), "true", "Retrying button should be aria-disabled");
    } finally {
      releaseRetry();
    }

    const retryPreview = panel.getByText(`Evaluation data preview · dataset revision ${retryDataset.revision}`, { exact: true });
    await retryPreview.waitFor();
    await page.unroute(retryUrl);
    assert.equal(await errorMsg.count(), 0, "Retry should clear the error after dataset loads");
    assert(await runButton.isEnabled(), "Run release check should enable after Retry succeeds");

    // 3. Empty dataset disables Run release check with clear notice.
    await select.selectOption(emptyDataset.id);
    await panel.getByText("This dataset has no evaluation cases.", { exact: true }).waitFor();
    assert(await runButton.isDisabled(), "Run release check must stay disabled for an empty dataset");

    // 4. Selecting held-out dataset and clicking Run release check posts its real revision.
    await select.selectOption(heldOut.id);
    await preview.waitFor();
    assert(await runButton.isEnabled(), "Run release check should re-enable for populated dataset");

    const [postReq, postRes] = await Promise.all([
      page.waitForRequest((req) => req.method() === "POST" && req.url() === releaseCheckUrl),
      page.waitForResponse((res) => res.request().method() === "POST" && res.url() === releaseCheckUrl),
      runButton.click(),
    ]);
    assert.deepEqual(postReq.postDataJSON(), {
      dataset_id: heldOut.id,
      dataset_revision: heldOut.revision,
    });
    assert.equal(postRes.status(), 201, "POST release-checks should return 201");

    await waitForTerminalValidations(repair.id);
    console.log(
      `${viewport.width}px PASS — fetched revision ${heldOut.revision}, rendered preview, handled 503 + Retry, guarded empty dataset, and started real release check`
    );
  } finally {
    try {
      if (fixture) {
        await waitForTerminalValidations(fixture.repair.id).catch(() => {});
      }
      if (createdWorkflow) {
        await request(`/api/workflows/${createdWorkflow.id}`, "DELETE");
      }
    } finally {
      await page.close();
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
