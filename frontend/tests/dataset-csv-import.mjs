// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/dataset-csv-import.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;
if (screenshots) await mkdir(screenshots, { recursive: true });

const badCsv = "wrong_column\nnot-valid\n";
const goodCsv = "input\nValid support example\n";
const validationMessage =
  "Nothing imported. Row 1: Headers must include input; optional columns: expected_output, metadata";

async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

async function checkWidth(browser, width) {
  const workflow = await request("/api/workflows", {
    name: "CSV import regression",
    graph_json: {
      nodes: [
        {
          id: "trigger",
          type: "baseNode",
          position: { x: 100, y: 100 },
          data: { nodeType: "trigger", triggerType: "manual", label: "Start" },
        },
        { id: "end", type: "baseNode", position: { x: 400, y: 100 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
    },
  });
  const support = await request("/api/datasets", { workflow_id: workflow.id, name: "Support examples" });
  const finance = await request("/api/datasets", { workflow_id: workflow.id, name: "Finance examples" });
  const importUrl = `${api}/api/datasets/${support.id}/import-csv`;
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 1000 },
    reducedMotion: "reduce",
    hasTouch: width === 390,
  });
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(`${frontend}/workflows/${workflow.id}`);
    if (width === 390) await page.getByRole("button", { name: "Show workflow tools" }).click();
    await page.getByRole("tab", { name: "Quality" }).click();

    const select = page.getByRole("combobox", { name: "Dataset", exact: true });
    const input = page.getByLabel("Import dataset CSV", { exact: true });
    const error = page.getByRole("alert").filter({ hasText: validationMessage });
    const selectDataset = async name => {
      await select.click();
      await page.getByRole("option", { name: new RegExp(`^${name} `) }).click();
      assert.match(await select.innerText(), new RegExp(`^${name} `));
    };
    const upload = text => input.setInputFiles({
      name: "examples.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(text),
    });
    const waitForImport = () => page.waitForResponse(response =>
      response.url() === importUrl && response.request().method() === "POST"
    );

    await selectDataset("Support examples");
    const invalid = waitForImport();
    await upload(badCsv);
    assert.equal((await invalid).status(), 422);
    await error.waitFor();
    assert.equal((await request(`/api/datasets/${support.id}`)).items.length, 0);
    await selectDataset("Finance examples");
    const isolatedAfterSwitch = !(await error.isVisible());
    if (screenshots) {
      await input.evaluate(element => element.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: join(screenshots, `finance-${width}.png`), animations: "disabled" });
    }
    await selectDataset("Support examples");
    await error.waitFor();

    // Fetch the real 422 but only deliver it after switching datasets.
    let releaseResponse;
    const holdResponse = new Promise(resolve => { releaseResponse = resolve; });
    await page.route(importUrl, async route => {
      const response = await route.fetch();
      await holdResponse;
      await route.fulfill({ response });
    }, { times: 1 });
    const started = page.waitForRequest(request => request.url() === importUrl && request.method() === "POST");
    const lateError = waitForImport();
    await upload(badCsv);
    try {
      await started;
      await selectDataset("Finance examples");
      assert(await input.isDisabled());
    } finally {
      releaseResponse();
    }
    assert.equal((await lateError).status(), 422);
    await page.waitForFunction(() => !document.querySelector('[aria-label="Import dataset CSV"]').disabled);
    const isolatedAfterLateResponse = !(await error.isVisible());
    await selectDataset("Support examples");
    await error.waitFor();

    const valid = waitForImport();
    await upload(goodCsv);
    const response = await valid;
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), { imported: 1 });
    await page.getByText("Valid support example", { exact: true }).waitFor();
    assert(!(await error.isVisible()));
    assert.deepEqual((await request(`/api/datasets/${support.id}`)).items.map(item => item.input_text), [
      "Valid support example",
    ]);
    assert.equal((await request(`/api/datasets/${finance.id}`)).items.length, 0);

    console.log(
      `${width}px: source 422 visible and restored; valid CSV 200, 1 Support item and 0 Finance items; ` +
      `Finance after switch: ${isolatedAfterSwitch ? "clean" : "stale error"}; ` +
      `Finance after late 422: ${isolatedAfterLateResponse ? "clean" : "stale error"}`
    );
    assert(isolatedAfterSwitch && isolatedAfterLateResponse, "CSV import error leaked into Finance examples");
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const width of [1440, 390]) {
    try {
      await checkWidth(browser, width);
      console.log(`PASS ${width}px`);
    } catch (error) {
      console.error(`FAIL ${width}px: ${error}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
