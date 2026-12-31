// Run with a local frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/workflow-data-delete-retry.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, errors } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotPrefix = process.env.SCREENSHOT_PREFIX;

async function request(path, method = "GET", payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return response.status === 204 ? null : response.json();
}

const graph = {
  nodes: [
    { id: "start", type: "baseNode", position: { x: 100, y: 100 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
    { id: "end", type: "baseNode", position: { x: 400, y: 100 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "start-end", source: "start", target: "end" }],
};

const memoryGraph = {
  nodes: [
    graph.nodes[0],
    ...["refunds", "shipping"].map((namespace, index) => ({
      id: namespace,
      type: "baseNode",
      position: { x: 200 + index * 100, y: 100 },
      data: {
        nodeType: "memory_store",
        label: namespace,
        memoryNamespace: namespace,
        memoryKey: "policy",
        memoryValue: "Active",
        memoryPersistent: true,
      },
    })),
    graph.nodes[1],
  ],
  edges: [["start", "refunds"], ["refunds", "shipping"], ["shipping", "end"]].map(
    ([source, target]) => ({ id: `${source}-${target}`, source, target }),
  ),
};

const focused = (locator) => locator.and(locator.page().locator(":focus"));
const refreshButton = (page) => page.getByRole("button", { name: "Refresh workflow data" });
const deleteButton = (page) => page.getByRole("button", { name: "Delete Refund policy" });
const isDeleteFor = (url) => (req) => req.method() === "DELETE" && req.url() === url;
const errorToast = (page, text) => page.locator('[data-sonner-toast][data-type="error"]').filter({ hasText: text });

async function openData(page, width, workflowPath) {
  await page.goto(`${frontend}/workflows/${workflowPath.split("/").at(-1)}`);
  if (width === 390) await page.getByRole("button", { name: "Show workflow tools" }).click();
  await page.getByRole("tab", { name: "Data", exact: true }).click();
}

async function seedDocument(workflowPath) {
  const knowledgePath = `${workflowPath}/knowledge`;
  await request(knowledgePath, "POST", {
    title: "Refund policy",
    text: "Customers can request a refund within 30 days of purchase.",
  });
  const [doc] = await request(knowledgePath);
  return doc;
}

async function seedMemory(workflowPath) {
  const { id } = await request("/api/runs", "POST", {
    workflow_id: workflowPath.split("/").at(-1),
    input_text: "Seed persisted memory",
  });
  let status;
  for (let attempt = 0; attempt < 40; attempt++) {
    ({ status } = await request(`/api/runs/${id}`));
    if (!["pending", "running"].includes(status)) break;
    await delay(250);
  }
  assert.equal(status, "completed", "memory seed run completes");
  assert.deepEqual((await request(`${workflowPath}/memory`)).namespaces, {
    refunds: { policy: "Active" },
    shipping: { policy: "Active" },
  });
}

async function run(browser, width, height, workflowPath) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  const shot = async (state) => {
    if (screenshotPrefix) {
      await page.screenshot({ path: `${screenshotPrefix}-${state}-${width}.png`, animations: "disabled" });
    }
  };
  const openerRegainedFocus = (opener) => focused(opener).waitFor({ timeout: 1000 }).then(
    () => true,
    (error) => {
      if (error instanceof errors.TimeoutError) return false;
      throw error;
    },
  );
  // Radix defers focus restoration until after unmounting its focus scope.
  const settleFocus = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)),
  ));

  try {
    const knowledgePath = `${workflowPath}/knowledge`;
    const doc = await seedDocument(workflowPath);
    const url = `${api}${knowledgePath}/${doc.id}`;
    const isDelete = isDeleteFor(url);
    let deleteRequests = 0;
    page.on("request", (req) => {
      if (isDelete(req)) deleteRequests++;
    });
    const waitForDelete = () => page.waitForResponse((response) => isDelete(response.request()));

    await openData(page, width, workflowPath);
    const opener = deleteButton(page);
    const dialog = page.getByRole("dialog", { name: "Delete document?" });
    const confirm = dialog.getByRole("button", { name: "Delete document", exact: true });
    await opener.waitFor();
    await shot("untouched");

    const outcome = {};
    await opener.press("Enter");
    await confirm.waitFor();
    await confirm.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    outcome.escapeRestoresOpener = await openerRegainedFocus(opener);

    await opener.press("Enter");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    outcome.cancelRestoresOpener = await openerRegainedFocus(opener);

    let releaseFailure;
    const held = new Promise((resolve) => { releaseFailure = resolve; });
    await page.route(url, async (route) => {
      if (!isDelete(route.request())) return route.continue();
      await held;
      return route.fulfill({
        status: 500,
        headers: { "Access-Control-Allow-Origin": frontend },
        json: { detail: "Injected document DELETE failure" },
      });
    });

    await opener.press("Enter");
    await confirm.waitFor();
    await settleFocus();
    const firstResponse = waitForDelete();
    void firstResponse.catch(() => {});
    try {
      await Promise.all([page.waitForRequest(isDelete), confirm.press("Enter")]);
      const pending = dialog.getByRole("button", { name: "Deleting document…" });
      await pending.waitFor();
      outcome.pendingFocus = await focused(pending).count() === 1;
      const duplicate = page.waitForRequest(isDelete, { timeout: 500 }).then(
        () => true,
        (error) => {
          if (error instanceof errors.TimeoutError) return false;
          throw error;
        },
      );
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      outcome.duplicateWhilePending = await duplicate;
      outcome.pendingEscapeKeepsDialogOpen = await dialog.isVisible();
    } finally {
      releaseFailure();
    }
    assert.equal((await firstResponse).status(), 500);

    const failureToasts = errorToast(page, "Failed to delete document");
    await failureToasts.first().waitFor();
    await settleFocus();
    outcome.errorToasts = await failureToasts.count();
    outcome.retryFocus = await focused(confirm).count() === 1;
    outcome.dialogOpenAfterFailure = await dialog.isVisible();
    await shot("failure");
    assert((await request(knowledgePath)).some(({ id }) => id === doc.id), "failed DELETE preserves the document");
    assert.equal(deleteRequests, 1, "one request while the first DELETE was pending");
    assert.deepEqual(outcome, {
      escapeRestoresOpener: true,
      cancelRestoresOpener: true,
      pendingFocus: true,
      duplicateWhilePending: false,
      pendingEscapeKeepsDialogOpen: true,
      errorToasts: 1,
      retryFocus: true,
      dialogOpenAfterFailure: true,
    });

    await page.unroute(url);
    const retryResponse = waitForDelete();
    await page.keyboard.press("Enter");
    assert.equal((await retryResponse).status(), 200, "focused Enter retries against the real API");
    await dialog.waitFor({ state: "hidden" });
    await opener.waitFor({ state: "detached" });
    await focused(refreshButton(page)).waitFor();
    assert(!(await request(knowledgePath)).some(({ id }) => id === doc.id), "real retry deletes the document");
    assert.equal(deleteRequests, 2, "one failed DELETE and one successful retry");
    console.log(`PASS ${width}×${height}: Escape/Cancel restore Delete; pending Enter/Escape are guarded; 500 gives one toast and preserves confirm focus; real retry 200 restores Refresh`);
  } finally {
    await page.close();
  }
}

async function runWithMemoryLoading(browser, width, height, workflowPath) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  let releaseMemory;
  const held = new Promise((resolve) => { releaseMemory = resolve; });
  try {
    const doc = await seedDocument(workflowPath);
    const memoryUrl = `${api}${workflowPath}/memory`;
    await page.route(memoryUrl, async (route) => {
      await held;
      return route.continue();
    });
    await Promise.all([
      page.waitForRequest((req) => req.method() === "GET" && req.url() === memoryUrl),
      openData(page, width, workflowPath),
    ]);
    const refresh = refreshButton(page);
    assert(await refresh.isDisabled(), "the initial memory request keeps Refresh disabled");
    await deleteButton(page).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Delete document?" });
    const isDelete = isDeleteFor(`${api}${workflowPath}/knowledge/${doc.id}`);
    const [response] = await Promise.all([
      page.waitForResponse((res) => isDelete(res.request())),
      dialog.getByRole("button", { name: "Delete document", exact: true }).press("Enter"),
    ]);
    assert.equal(response.status(), 200);
    await dialog.waitFor({ state: "hidden" });
    await deleteButton(page).waitFor({ state: "detached" });
    await focused(page.getByRole("region", { name: "Workflow data summary" })).waitFor({ timeout: 1500 });
    assert(await refresh.isDisabled(), "focus reaches the summary before Refresh becomes enabled");
    console.log(`PASS ${width}×${height}: delete 200 focuses the Data summary while Refresh is disabled`);
  } finally {
    releaseMemory();
    await page.close();
  }
}

async function runMemoryClear(browser, width, height, workflowPath, namespace) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  try {
    await seedMemory(workflowPath);
    const memoryPath = `${workflowPath}/memory`;
    const url = `${api}${memoryPath}${namespace ? `?namespace=${namespace}` : ""}`;
    const isDelete = isDeleteFor(url);
    await page.route(url, (route) => isDelete(route.request()) ? route.fulfill({
      status: 500,
      headers: { "Access-Control-Allow-Origin": frontend },
      json: { detail: "Injected memory DELETE failure" },
    }) : route.continue());

    await openData(page, width, workflowPath);
    const opener = namespace
      ? page.getByText(namespace, { exact: true }).and(page.getByRole("tabpanel", { name: "Data" }).locator("span"))
        .locator("..").getByRole("button", { name: "Clear", exact: true })
      : page.getByRole("button", { name: "Clear all memory", exact: true });
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: namespace ? `Clear namespace "${namespace}"?` : "Clear all memory?" });
    const confirm = dialog.getByRole("button", { name: "Clear", exact: true });
    const [failed] = await Promise.all([
      page.waitForResponse((res) => isDelete(res.request())),
      confirm.press("Enter"),
    ]);
    assert.equal(failed.status(), 500);
    const failureToasts = errorToast(page, "Failed to clear memory");
    await failureToasts.first().waitFor();
    await focused(confirm).waitFor({ timeout: 1500 });
    assert.equal(await failureToasts.count(), 1);
    assert.equal((await request(memoryPath)).entries.length, 2, "failed clear preserves both namespaces");

    await page.unroute(url);
    const [retried] = await Promise.all([
      page.waitForResponse((res) => isDelete(res.request())),
      page.keyboard.press("Enter"),
    ]);
    assert.equal(retried.status(), 200);
    await dialog.waitFor({ state: "hidden" });
    await focused(refreshButton(page)).waitFor();
    assert.deepEqual((await request(memoryPath)).namespaces, namespace ? { shipping: { policy: "Active" } } : {});
    console.log(`PASS ${width}×${height}: ${namespace ? "namespace clear" : "clear all"} 500 gives one toast and keeps confirm focused; real retry 200 restores Refresh`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const [name, fixture, scenario, namespace] of [
      ["delete retry", graph, run],
      ["delete with memory loading", graph, runWithMemoryLoading],
      ["namespace clear", memoryGraph, runMemoryClear, "refunds"],
      ["clear all", memoryGraph, runMemoryClear],
    ]) {
      let workflowPath;
      try {
        const workflow = await request("/api/workflows", "POST", {
          name: `Workflow Data delete ${randomUUID().slice(0, 8)}`,
          graph_json: fixture,
        });
        workflowPath = `/api/workflows/${workflow.id}`;
        await scenario(browser, width, height, workflowPath, namespace);
      } catch (error) {
        console.error(`FAIL ${width}×${height} ${name}: ${error.message}`);
        process.exitCode = 1;
      } finally {
        if (workflowPath) await request(workflowPath, "DELETE");
      }
    }
  }
} finally {
  await browser.close();
}
