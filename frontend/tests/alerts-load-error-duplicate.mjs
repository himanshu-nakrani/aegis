// With the frontend and a disposable local API without alert rules running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alerts-load-error-duplicate.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const alerts = new URL("/api/alerts", process.env.API_ORIGIN ?? "http://localhost:8000").href;
const evidence = process.env.EVIDENCE_DIR;
const condition = {
  workflow_id: null,
  metric: "failure_rate",
  operator: "gt",
  threshold: 0.5,
  window_minutes: 60,
  comparison: "absolute",
};
const conditionLabel = "failure_rate > 0.5 · 60m";
const isAlerts = (request, method) => request.url() === alerts && request.method() === method;

async function request(url = alerts, method = "GET", body) {
  const response = await fetch(url, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert.equal(response.status, { GET: 200, POST: 201, DELETE: 204 }[method], `${method} ${url}`);
  if (method !== "DELETE") return response.json();
}

async function screenshot(page, anchor, phase) {
  if (!evidence) return;
  await anchor.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.screenshot({
    path: join(evidence, `${phase}-${page.viewportSize().width}.png`),
    animations: "disabled",
  });
}

async function submitDraft(page, form, threshold, disabled) {
  const post = page.waitForResponse((response) => isAlerts(response.request(), "POST"), { timeout: 1500 })
    .catch((error) => {
      if (error.name !== "TimeoutError") throw error;
      return null;
    });
  await threshold.press("Enter");
  // A native disabled button stops Enter; dispatch also exercises the submit handler itself.
  if (disabled) await form.dispatchEvent("submit");
  return post;
}

async function checkViewport(browser, viewport) {
  const pageOptions = { viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" };
  const page = await browser.newPage(pageOptions);
  const section = page.locator("#settings-alerts");
  const opener = section.getByText("Create alert rule", { exact: true });
  const form = section.locator("form");
  const add = form.getByRole("button", { name: "Add rule", exact: true });
  const threshold = form.getByLabel("Threshold", { exact: true });
  const error = section.getByText("Couldn't load alert rules", { exact: true });
  const retry = error.locator("..").getByRole("button", { name: "Retry", exact: true });
  const duplicateRows = section.getByRole("switch", { name: conditionLabel, exact: true });
  let seeded;
  const posts = new Map();
  page.on("request", (candidate) => { if (isAlerts(candidate, "POST")) posts.set(candidate, undefined); });

  async function createdRule(response) {
    const rule = await response.json();
    posts.set(response.request(), rule.id);
    return rule;
  }

  try {
    seeded = await request(alerts, "POST", condition);
    if (evidence) {
      const control = await browser.newPage(pageOptions);
      try {
        await control.goto(`${frontend}/settings`);
        const controlSection = control.locator("#settings-alerts");
        await controlSection.getByRole("switch", { name: conditionLabel, exact: true }).waitFor();
        await controlSection.getByText("Create alert rule", { exact: true }).click();
        const controlAdd = controlSection.getByRole("button", { name: "Add rule", exact: true });
        assert(await controlAdd.isDisabled(), "the loaded rule blocks the identical draft");
        await screenshot(control, controlAdd, "loaded-control");
      } finally {
        await control.close();
      }
    }

    await page.route(alerts, (route) => isAlerts(route.request(), "GET")
      ? route.fulfill({ status: 503, json: { detail: "Alert rules unavailable" } })
      : route.continue());
    await page.goto(`${frontend}/settings`);
    await error.waitFor();
    assert(await retry.isVisible(), "the list failure offers Retry");
    await opener.click();
    assert.equal(await threshold.inputValue(), "0.5");
    const disabled = await add.isDisabled();
    await screenshot(page, add, "failed-read");
    const failedReadPost = await submitDraft(page, form, threshold, disabled);

    if (failedReadPost?.status() === 201) {
      const duplicate = await createdRule(failedReadPost);
      for (const [key, value] of Object.entries(condition)) assert.equal(duplicate[key], value, key);
      await page.unroute(alerts);
      await page.reload();
      await duplicateRows.nth(1).waitFor();
      assert.equal(await duplicateRows.count(), 2, "both identical rules persist after reload");
      await screenshot(page, duplicateRows.nth(1), "duplicate-persisted");
    }
    assert(disabled && posts.size === 0,
      `cold 503: Add rule ${disabled ? "disabled" : "enabled"}; ${posts.size} POST(s)` +
      (failedReadPost?.status() === 201 ? " (HTTP 201; 2 identical rules after reload)" : ""));

    await threshold.fill("0.6");
    assert(await add.isDisabled(), "a nonidentical draft is also blocked on read failure");
    assert.equal(await submitDraft(page, form, threshold, true), null);
    assert.equal(posts.size, 0);
    assert.deepEqual(await request(), [seeded], "only the seed is persisted during the read failure");
    console.log(`${viewport.width}px cold 503: Add rule disabled; Enter and forced submit sent 0 POSTs`);

    await page.unroute(alerts);
    let releaseRead;
    const retryRead = new Promise((resolve) => { releaseRead = resolve; });
    await page.route(alerts, async (route) => {
      if (isAlerts(route.request(), "GET")) await retryRead;
      await route.continue();
    });
    try {
      await retry.click();
      await error.locator("..").getByRole("button", { name: "Retrying…", exact: true }).waitFor();
      assert(await add.isDisabled(), "Add rule stays disabled until Retry returns the list");
    } finally {
      releaseRead();
    }
    await duplicateRows.waitFor();
    await error.waitFor({ state: "hidden" });
    assert.equal(await threshold.inputValue(), "0.6", "Retry preserves the edited draft");
    assert(await add.isEnabled(), "after Retry, the preserved nonidentical draft can be saved");
    await threshold.fill("0.5");
    assert(await add.isDisabled(), "an identical draft stays blocked after Retry");
    assert.equal(await submitDraft(page, form, threshold, true), null, "the recovered duplicate guard sends no POST");
    assert.equal(posts.size, 0);

    await threshold.fill("0.6");
    assert(await add.isEnabled(), "after Retry, a nonidentical draft can be saved");
    const [created] = await Promise.all([
      page.waitForResponse((response) => isAlerts(response.request(), "POST")),
      add.click(),
    ]);
    assert.equal(created.status(), 201);
    assert.equal((await createdRule(created)).threshold, 0.6);
    await section.getByRole("switch", { name: "failure_rate > 0.6 · 60m", exact: true }).waitFor();
    assert.equal(posts.size, 1);
    console.log(`${viewport.width}px PASS — Retry kept the identical draft blocked; a nonidentical draft saved (HTTP 201)`);
  } finally {
    try {
      const createdIds = await Promise.all(Array.from(posts, async ([post, id]) => {
        if (id) return id;
        const response = await post.response();
        if (response?.status() === 201) return (await response.json()).id;
      }));
      await Promise.all([seeded?.id, ...createdIds].filter(Boolean).map((id) =>
        request(`${alerts}/${id}`, "DELETE")));
    } finally {
      await page.close();
    }
  }
}

assert.deepEqual(await request(), [], "use a disposable API without existing alert rules");
if (evidence) await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await checkViewport(browser, { width, height });
    } catch (error) {
      console.error(`${width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
