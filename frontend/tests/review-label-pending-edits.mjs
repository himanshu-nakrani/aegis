// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/review-label-pending-edits.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshots = process.env.SCREENSHOT_DIR;

async function request(path, method = "GET", body) {
  const response = await fetch(api + path, {
    method,
    signal: AbortSignal.timeout(15_000),
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
  if (response.status !== 204) return response.json();
}

async function checkReview(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  let workflowId;
  try {
    const token = randomUUID().slice(0, 8);
    const workflowName = `Refund review ${token}`;
    const input = "How much of this order should we refund?";
    const run = await request("/v1/ingest/runs", "POST", {
      workflow_name: workflowName, status: "completed", input,
      output: "Refund the entire order.",
    });
    workflowId = run.workflow_id;
    const { task } = await request("/api/annotation/enqueue", "POST", { run_id: run.run_id });
    const dataset = await request("/api/datasets", "POST", { workflow_id: workflowId, name: `Refund decisions ${token}` });
    const labelPath = `/api/annotation/${task.id}/label`;
    const isLabelPath = (url) => url.pathname === labelPath;
    const isLabel = (request) => request.method() === "POST" && isLabelPath(new URL(request.url()));
    const queuePath = `/api/annotation/queue?run_id=${run.run_id}`;
    const row = page.getByRole("listitem").filter({ has: page.getByText(`[external] ${workflowName}`, { exact: true }) });
    const notes = row.getByRole("textbox", { name: "Review notes" });
    const expected = row.getByRole("textbox", { name: "Expected output" });
    const category = row.getByRole("textbox", { name: "Label category" });
    const rating = row.getByRole("combobox", { name: "Quality rating" });
    const target = row.getByRole("combobox", { name: "Target dataset" });
    const save = row.getByRole("button", { name: "Save label", exact: true });
    const saving = row.getByRole("button", { name: "Saving…", exact: true });
    const textFields = [notes, expected, category];
    const readOnly = (field) => field.evaluate((element) => element.readOnly);

    async function capture(state, anchor) {
      if (!screenshots) return;
      await page.mouse.move(0, 0);
      await page.evaluate(() => {
        const field = document.activeElement;
        if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === "text")) {
          field.setSelectionRange(field.value.length, field.value.length);
        }
        field?.blur();
      });
      if (anchor) await anchor.evaluate((element) => element.scrollIntoView({ block: "center" }));
      else await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(screenshots, `${width}x${height}-${state}.png`), animations: "disabled" });
    }

    async function dismissToast(toast) {
      await page.getByRole("button", { name: "Close toast" }).click();
      await toast.waitFor({ state: "hidden" });
    }

    async function saveWithResponseHeld(expectedStatus, inspect) {
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      let fetched;
      let fetchFailed;
      const ready = new Promise((resolve, reject) => { fetched = resolve; fetchFailed = reject; });
      await page.route(isLabelPath, async (route) => {
        if (!isLabel(route.request())) return route.continue();
        try {
          const response = await route.fetch({ timeout: 15_000 });
          fetched({ payload: route.request().postDataJSON(), status: response.status() });
          await released;
          await route.fulfill({ response });
        } catch (error) {
          fetchFailed(error);
          await route.abort();
        }
      });
      try {
        const [held] = await Promise.all([ready, page.waitForRequest(isLabel), save.click()]);
        assert.equal(held.status, expectedStatus, "real label response held");
        await saving.waitFor();
        await inspect(held.payload);
        const delivered = page.waitForResponse((response) => isLabel(response.request()));
        release();
        assert.equal((await delivered).status(), expectedStatus);
      } finally {
        release();
        await page.unrouteAll({ behavior: "wait" });
      }
    }

    await page.goto(`${frontend}/observability?view=review`);
    await row.getByRole("button", { name: "Label", exact: true }).click();

    let pendingEmptyOutput;
    const invalidNotes = "x".repeat(4001);
    await notes.fill(invalidNotes);
    await saveWithResponseHeld(422, async (payload) => {
      assert.deepEqual(payload, { notes: invalidNotes }, "blank optional fields are omitted");
      await expected.pressSequentially("An edit to a blank expected output");
      pendingEmptyOutput = await expected.inputValue();
    });
    const errorToast = page.getByText(/body\.notes: .*4000/);
    await errorToast.waitFor();
    await save.waitFor();
    assert.equal(await notes.inputValue(), invalidNotes, "failed save preserves the submitted note");
    assert.deepEqual(await Promise.all(textFields.map(readOnly)), [false, false, false], "failure unlocks text fields");
    assert.equal(await rating.isEnabled(), true, "failure unlocks the rating");
    assert.equal(await target.isEnabled(), true, "failure unlocks the dataset");
    assert.equal((await request(`${queuePath}&status=pending`)).items[0]?.id, task.id, "failed save leaves the task pending");
    await dismissToast(errorToast);

    const submitted = {
      notes: "Initial reviewer note",
      expected_output: "Refund the shipping charge only.",
      category: "refund_scope",
      rating: 3,
      dataset_id: dataset.id,
    };
    await notes.fill(submitted.notes);
    await expected.fill(submitted.expected_output);
    await category.fill(submitted.category);
    await rating.click();
    await page.getByRole("option", { name: "3 / 5", exact: true }).click();
    await target.click();
    await page.getByRole("option", { name: `${dataset.name} (0)`, exact: true }).click();

    let locked;
    let pending;
    await saveWithResponseHeld(200, async (payload) => {
      assert.deepEqual(payload, submitted, "request submits the initial draft");
      locked = await Promise.all([
        ...textFields.map(readOnly), target.isDisabled(), rating.isDisabled(),
        saving.isDisabled(), row.getByRole("button", { name: "Cancel", exact: true }).isDisabled(),
      ]);
      for (const [field, revision] of [
        [notes, "Revised: refund the shipping charge only"],
        [expected, "Refund the entire order."],
        [category, "refund_total"],
      ]) {
        await field.press("ControlOrMeta+a");
        await field.pressSequentially(revision);
      }
      pending = await Promise.all(textFields.map((field) => field.inputValue()));
      await capture("pending", row);
    });

    const successToast = page.getByText(`Label saved to ${dataset.name}`, { exact: true });
    await successToast.waitFor();
    await row.waitFor({ state: "hidden" });
    await capture("saved");
    const { items: [saved] } = await request(`${queuePath}&status=labeled`);
    assert.equal(saved?.id, task.id);
    assert.deepEqual([saved.notes, saved.expected_output, saved.category, saved.rating], [
      submitted.notes, submitted.expected_output, submitted.category, submitted.rating,
    ], "labeled queue contains the submitted values");
    const savedDataset = await request(`/api/datasets/${dataset.id}`);
    assert.equal(savedDataset.items.find((item) => item.id === saved.dataset_item_id)?.expected_output, submitted.expected_output);
    if (screenshots) {
      await dismissToast(successToast);
      await capture("idle");
    }

    assert.equal(pending[0], saved.notes, "save discarded a note edit accepted while pending");
    assert.deepEqual(pending.slice(1), [saved.expected_output, saved.category], "pending fields should reject keystrokes");
    assert.deepEqual(locked, [true, true, true, true, true, true, true], "every label field and form action is locked while saving");
    assert.equal(pendingEmptyOutput, "", "empty expected output should also reject keystrokes while saving");
    console.log(`PASS ${width}×${height}: real HTTP 200 held, edits blocked, label and dataset verified; HTTP 422 unlocks the draft`);
  } finally {
    try {
      await page.close();
    } finally {
      if (workflowId) await request(`/api/workflows/${workflowId}`, "DELETE");
    }
  }
}

if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await checkReview(browser, width, height);
    } catch (error) {
      console.error(`FAIL ${width}×${height}:`, error);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
