// Run with a local frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/workflow-data-delete-retry.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

async function run(browser, width, height, workflowPath) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", hasTouch: width === 390 });
  page.setDefaultTimeout(10_000);
  const shot = async (state) => {
    if (screenshotPrefix) {
      await page.screenshot({ path: `${screenshotPrefix}-${state}-${width}.png`, animations: "disabled" });
    }
  };
  const focused = (locator) => locator.and(page.locator(":focus"));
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
    await request(knowledgePath, "POST", {
      title: "Refund policy",
      text: "Customers can request a refund within 30 days of purchase.",
    });
    const [doc] = await request(knowledgePath);
    const url = `${api}${knowledgePath}/${doc.id}`;
    const isDelete = (req) => req.method() === "DELETE" && req.url() === url;
    let deleteRequests = 0;
    page.on("request", (req) => {
      if (isDelete(req)) deleteRequests++;
    });
    const waitForDelete = () => page.waitForResponse((response) => isDelete(response.request()));

    await page.goto(`${frontend}/workflows/${workflowPath.split("/").at(-1)}`);
    if (width === 390) await page.getByRole("button", { name: "Show workflow tools" }).click();
    await page.getByRole("tab", { name: "Data", exact: true }).click();
    const opener = page.getByRole("button", { name: "Delete Refund policy" });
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

    const failureToasts = page.locator('[data-sonner-toast][data-type="error"]').filter({
      hasText: "Failed to delete document",
    });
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
    await focused(page.getByRole("button", { name: "Refresh workflow data" })).waitFor();
    assert(!(await request(knowledgePath)).some(({ id }) => id === doc.id), "real retry deletes the document");
    assert.equal(deleteRequests, 2, "one failed DELETE and one successful retry");
    console.log(`PASS ${width}×${height}: Escape/Cancel restore Delete; pending Enter/Escape are guarded; 500 gives one toast and preserves confirm focus; real retry 200 restores Refresh`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflowPath;
try {
  const workflow = await request("/api/workflows", "POST", {
    name: `Workflow Data delete ${randomUUID().slice(0, 8)}`,
    graph_json: graph,
  });
  workflowPath = `/api/workflows/${workflow.id}`;
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await run(browser, width, height, workflowPath);
    } catch (error) {
      console.error(`FAIL ${width}×${height}: ${error.message}`);
      process.exitCode = 1;
      // Main leaves the first document intact, so do not share it with the next viewport.
      for (const { id } of await request(`${workflowPath}/knowledge`)) {
        await request(`${workflowPath}/knowledge/${id}`, "DELETE");
      }
    }
  }
} finally {
  try {
    if (workflowPath) await request(workflowPath, "DELETE");
  } finally {
    await browser.close();
  }
}
