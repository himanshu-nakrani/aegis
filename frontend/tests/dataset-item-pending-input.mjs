// Run against a production frontend and a disposable, unauthenticated local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/dataset-item-pending-input.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

async function request(path, method, body) {
  const response = await fetch(api + path, {
    method,
    ...(body && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function checkWidth(browser, viewport) {
  const { width, height } = viewport;
  const label = `${width}×${height}`;
  const page = await browser.newPage({ viewport, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  let workflow;
  let testFailed = false;
  let release = () => {};
  const released = new Promise((resolve) => { release = resolve; });

  try {
    const suffix = randomUUID().slice(0, 8);
    workflow = await request("/api/workflows", "POST", {
      name: `Dataset input check ${suffix}`,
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
      name: `Regression inputs ${suffix}`,
    });
    await request(`/api/datasets/${dataset.id}/items`, "POST", {
      input_text: "Seeded example",
    });

    const itemsPathname = `/api/datasets/${dataset.id}/items`;
    const isAddItemPost = (req) =>
      req.method() === "POST" && new URL(req.url()).pathname === itemsPathname;

    let heldFirst = false;
    let finishFirstFetch;
    const firstFetched = new Promise((resolve) => { finishFirstFetch = resolve; });

    await page.route((url) => url.pathname === itemsPathname, async (route) => {
      if (!isAddItemPost(route.request()) || heldFirst) {
        await route.continue();
        return;
      }
      heldFirst = true;
      try {
        const response = await route.fetch({ timeout: 15_000 });
        finishFirstFetch({ status: response.status(), payload: route.request().postDataJSON() });
        await released;
        await route.fulfill({ response });
      } catch (error) {
        finishFirstFetch({ error });
        await route.abort();
      }
    });

    await page.goto(`${frontend}/workflows/${workflow.id}`);
    const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
    const quality = page.getByRole("tab", { name: "Quality", exact: true });
    await show.or(quality).filter({ visible: true }).first().waitFor();
    if (await show.isVisible()) await show.click();
    await quality.click();

    const datasetPicker = page.getByRole("combobox", { name: "Dataset", exact: true });
    await datasetPicker.click();
    await page.getByRole("option", { name: `${dataset.name} (1)`, exact: true }).click();
    await page.getByText(`${dataset.name} · 1 examples`, { exact: true }).waitFor();

    const input = page.getByRole("textbox", { name: "Add test input", exact: true });
    const addButton = page.getByRole("button", { name: "Add", exact: true });
    const addingButton = page.getByRole("button", { name: "Adding…", exact: true });

    const capture = async (state) => {
      if (!evidence) return;
      await input.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(evidence, `dataset-item-${width}-${state}.png`), animations: "disabled" });
    };

    // 1. Submit "First example" and hold its real HTTP 201 response.
    await input.fill("First example");
    const [held] = await Promise.all([
      firstFetched,
      page.waitForRequest(isAddItemPost, { timeout: 15_000 }),
      input.press("Enter"),
    ]);
    if (held.error) throw held.error;
    assert.equal(held.status, 201);
    assert.deepEqual(held.payload, { input_text: "First example" });
    assert(await addingButton.isVisible() && await addingButton.isDisabled(), "Adding… button should be disabled while saving");

    // 2. Type the next scenario into the still-editable input while the first save is in flight.
    const nextScenario = "Unsaved next scenario";
    await input.fill(nextScenario);
    assert.equal(await input.inputValue(), nextScenario, "input should accept typing while previous item is saving");
    await capture("pending");

    // 3. Release the held 201 response and wait for the UI to settle.
    const delivered = page.waitForResponse((res) => isAddItemPost(res.request()));
    release();
    assert.equal((await delivered).status(), 201);
    await datasetPicker.getByText(`${dataset.name} (2)`, { exact: true }).waitFor();
    await page.getByText(`${dataset.name} · 2 examples`, { exact: true }).waitFor();
    await page.getByText("First example", { exact: true }).waitFor();
    await addButton.waitFor();
    await page.getByText("Item added", { exact: true }).waitFor({ state: "hidden" }).catch(() => {});

    const valueAfterRelease = await input.inputValue();
    await capture("after-release");
    assert.equal(
      valueAfterRelease,
      nextScenario,
      `Expected next draft ${JSON.stringify(nextScenario)} to survive save completion, got ${JSON.stringify(valueAfterRelease)}`
    );
    assert(await addButton.isEnabled(), "Add button should be enabled for the preserved next draft");

    // 4. Submitting the preserved next draft without further typing must save it and clear the field.
    const [secondAdded] = await Promise.all([
      page.waitForResponse((res) => isAddItemPost(res.request())),
      input.press("Enter"),
    ]);
    assert.equal(secondAdded.status(), 201);
    await datasetPicker.getByText(`${dataset.name} (3)`, { exact: true }).waitFor();
    await page.getByText(`${dataset.name} · 3 examples`, { exact: true }).waitFor();
    await page.getByText(nextScenario, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "", "untouched submitted draft must clear after saving");

    // 5. Submitting a draft with surrounding whitespace without further typing must also clear.
    await input.fill("  Trimmed example  ");
    const [thirdAdded] = await Promise.all([
      page.waitForResponse((res) => isAddItemPost(res.request())),
      input.press("Enter"),
    ]);
    assert.equal(thirdAdded.status(), 201);
    await datasetPicker.getByText(`${dataset.name} (4)`, { exact: true }).waitFor();
    await page.getByText(`${dataset.name} · 4 examples`, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "", "untouched whitespace-padded draft must clear after saving");

    const detail = await request(`/api/datasets/${dataset.id}`, "GET");
    const texts = detail.items.map((item) => item.input_text).sort();
    assert.deepEqual(
      texts,
      ["First example", "Seeded example", "Trimmed example", "Unsaved next scenario"],
      "API must persist all four dataset items"
    );
    console.log(`PASS ${label}: next draft preserved across held HTTP 201, then saved and cleared cleanly`);
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    release();
    try {
      try {
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      } finally {
        if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
      }
    } catch (error) {
      if (!testFailed) throw error;
      console.error(`${label} cleanup also failed:`, error);
    }
  }
}

let browser;
try {
  if (evidence) await mkdir(evidence, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of viewports) {
    try {
      await checkWidth(browser, viewport);
    } catch (error) {
      console.error(`FAIL ${viewport.width}×${viewport.height}: ${error}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser?.close();
}
