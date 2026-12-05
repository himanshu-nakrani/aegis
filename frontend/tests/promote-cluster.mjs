// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/promote-cluster.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, WIDTHS (comma-separated), SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
const widths = (process.env.WIDTHS ?? "1440,390").split(",").map(Number);

async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

async function seed(workflow, datasetName, signature) {
  const input = `${workflow} failed input`;
  const run = await request("/v1/ingest/runs", {
    workflow_name: workflow, input, status: "failed", output: signature,
  });
  const dataset = await request("/api/datasets", { workflow_id: run.workflow_id, name: datasetName });
  const { name } = await request(`/api/workflows/${run.workflow_id}`);
  return { workflow: name, workflowId: run.workflow_id, input, runId: run.run_id, datasetId: dataset.id, datasetName };
}

const captureUrl = (id) => `${api}/api/datasets/${id}/capture`;
const isCapture = (response) => response.url().endsWith("/capture") && response.request().method() === "POST";

async function check(width) {
  const suffix = randomUUID().slice(0, 8).replace(/\d/g, digit => String.fromCharCode(103 + Number(digit)));
  const signature = `Promotion regression ${suffix}`;
  const billing = await seed(`Billing ${suffix}`, "Failure examples", signature);
  const shipping = await seed(`Shipping ${suffix}`, "Shipping dataset", signature);
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  try {
    await page.goto(`${frontend}/observability?view=triage`);
    await page.getByText("Failure analysis", { exact: true }).click();
    const cluster = page.getByRole("listitem").filter({ has: page.locator(`[title="${signature}"]`) });
    await cluster.getByRole("button", { name: "Promote cluster" }).click();

    const workflow = cluster.getByRole("combobox", { name: "Cluster workflow" });
    const dataset = cluster.getByRole("combobox", { name: "Cluster dataset target" });
    const promote = cluster.getByRole("button", { name: "Promote 1 runs", exact: true });
    async function select(picker, name) {
      if ((await picker.innerText()).trim() === name) return;
      await picker.click();
      await page.getByRole("option", { name, exact: true }).click();
    }
    await select(workflow, `${shipping.workflow} (1)`);
    await promote.click({ trial: true });

    // The unchanged selection can still create and select the default dataset.
    const happyResponse = page.waitForResponse(isCapture);
    await promote.click();
    assert.equal((await happyResponse).status(), 200);
    await cluster.getByText("Failure examples · 1 examples", { exact: true }).waitFor();
    await cluster.getByText(shipping.input, { exact: true }).waitFor();
    assert.equal((await dataset.innerText()).trim(), "Failure examples");
    console.log(`PASS ${width}px: unchanged selection creates and displays its examples`);

    await select(dataset, shipping.datasetName);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(captureUrl(shipping.datasetId), async route => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.continue();
    });
    const posting = page.waitForRequest(r => r.url() === captureUrl(shipping.datasetId) && r.method() === "POST");
    await promote.click();
    await posting;
    await select(workflow, `${billing.workflow} (1)`);
    await dataset.click();
    await page.getByRole("option", { name: billing.datasetName, exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await workflow.waitFor();
    const unlocked = await cluster.locator("button").filter({ hasText: /^Promot(e 1 runs|ing…)$/ }).isEnabled();
    const shippingResponse = page.waitForResponse(isCapture);
    release();
    assert.equal((await shippingResponse).status(), 200);
    await promote.click({ trial: true });

    const datasetLabel = (await dataset.innerText()).trim();
    if (datasetLabel !== "Failure examples (create if needed)") {
      await cluster.getByText(shipping.input, { exact: true }).waitFor();
    }
    const staleExamples = await cluster.getByText(shipping.input, { exact: true }).isVisible();
    if (screenshots) await page.screenshot({ path: join(screenshots, `${width}-late-result.png`) });

    const billingResponse = page.waitForResponse(isCapture);
    await promote.click();
    const response = await billingResponse;
    const payload = await response.json();
    if (response.ok()) {
      await cluster.getByText(billing.input, { exact: true }).waitFor();
    } else {
      await page.getByText(payload.detail, { exact: true }).last().waitFor();
    }
    if (screenshots) await page.screenshot({ path: join(screenshots, `${width}-billing-result.png`) });
    console.log(`${width}px: Billing unlocked while Shipping pending=${unlocked}; late dataset=${JSON.stringify(datasetLabel)}; Shipping examples visible=${staleExamples}; next POST=${response.status()} ${JSON.stringify(payload)}`);
    assert.deepEqual(response.request().postDataJSON().run_ids, [billing.runId]);
    assert.deepEqual((await request(`/api/datasets/${shipping.datasetId}`)).items.map(item => item.tags.source_run), [shipping.runId]);
    assert.equal(datasetLabel, "Failure examples (create if needed)");
    assert(!staleExamples, "Shipping's examples should not be shown under Billing");
    assert.equal(response.url(), captureUrl(billing.datasetId));
    assert.equal(response.status(), 200);
    assert.equal(payload.added, 1);
    assert(unlocked, "Shipping's in-flight request should not block Billing");
    console.log(`PASS ${width}px: late promotion stays on its original selection`);

    // A detached default creation blocks a duplicate, but not an explicit dataset.
    const createSignature = `Default creation regression ${suffix}`;
    await seed(`Exchanges ${suffix}`, "Exchanges dataset", createSignature);
    const fresh = await seed(`Returns ${suffix}`, "Returns dataset", createSignature);
    await page.reload();
    await page.getByText("Failure analysis", { exact: true }).click();
    const freshCluster = page.getByRole("listitem").filter({ has: page.locator(`[title="${createSignature}"]`) });
    await freshCluster.getByRole("button", { name: "Promote cluster" }).click();
    await select(freshCluster.getByRole("combobox", { name: "Cluster workflow" }), `${fresh.workflow} (1)`);
    const freshDataset = freshCluster.getByRole("combobox", { name: "Cluster dataset target" });
    const freshPromote = freshCluster.getByRole("button", { name: "Promote 1 runs", exact: true });
    const datasetsUrl = `${api}/api/datasets`;
    const isDatasetCreation = r => r.url() === datasetsUrl && r.method() === "POST";
    let releaseCreate;
    const heldCreate = new Promise(resolve => { releaseCreate = resolve; });
    await page.route(datasetsUrl, async route => {
      if (isDatasetCreation(route.request())) await heldCreate;
      await route.continue();
    });
    const creating = page.waitForRequest(isDatasetCreation);
    await freshPromote.click();
    await creating;
    await select(freshDataset, fresh.datasetName);
    const explicitCapture = page.waitForResponse(isCapture);
    await freshPromote.click();
    const explicitResponse = await explicitCapture;
    assert.equal(explicitResponse.url(), captureUrl(fresh.datasetId));
    assert.equal(explicitResponse.status(), 200);
    await select(freshDataset, "Failure examples (create if needed)");
    assert(await freshCluster.locator("button").filter({ hasText: /^Promot(e 1 runs|ing…)$/ }).isDisabled());
    const firstCapture = page.waitForResponse(isCapture);
    releaseCreate();
    assert.equal((await firstCapture).status(), 200);
    await freshPromote.click({ trial: true });
    const secondCapture = page.waitForResponse(isCapture);
    await freshPromote.click();
    const reused = await secondCapture;
    assert.equal(reused.url(), (await firstCapture).url());
    assert.equal((await reused.json()).skipped, 1);
    const freshDatasets = await request(`/api/datasets?workflow_id=${fresh.workflowId}`);
    assert.equal(freshDatasets.filter(item => item.name === "Failure examples").length, 1);
    console.log(`PASS ${width}px: returning to the default while creation is pending does not create a duplicate`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const width of widths) {
    try {
      await check(width);
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${width}px:`, error);
    }
  }
} finally {
  await browser.close();
}
