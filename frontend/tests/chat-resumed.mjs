// With a production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/chat-resumed.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://127.0.0.1:8000";
const artifacts = process.env.ARTIFACT_DIR;
const first = "Please resend the tracking link.";
const followUp = "Is it the same link?";

async function post(path, body) {
  const response = await fetch(api + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert(response.ok, `POST ${path}: ${response.status}`);
  return response.json();
}

async function screenshot(page, name) {
  if (!artifacts) return;
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  await page.screenshot({ path: join(artifacts, `${name}.png`), animations: "disabled" });
}

async function exercise(browser, chatPath, token, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390 });
  try {
    const fresh = page.getByText("Send a message to start the conversation.", { exact: true });
    const resumed = page.getByText("Conversation resumed", { exact: true });
    const context = page.getByText("Earlier messages aren’t shown here, but the workflow can still use their context. Send a message to continue.", { exact: true });
    const reset = page.getByRole("button", { name: "New conversation" });
    const message = page.getByRole("textbox", { name: "Message" });
    const openLink = async () => {
      await page.goto(`${frontend}${chatPath}?token=${encodeURIComponent(token)}`).catch(() => {
        throw new Error("Could not open hosted chat");
      });
      await page.waitForURL(url => url.searchParams.get("restored") === "1");
    };
    const send = async (input, output) => {
      await message.fill(input);
      await message.press("Enter");
      await page.getByText(output, { exact: true }).waitFor();
      await reset.click({ trial: true });
    };
    const rejectedSend = async () => {
      const notice = "Test: invoke temporarily unavailable";
      await page.route("**/api/chat/invoke", route => route.fulfill({ status: 502, json: { error: notice } }), { times: 1 });
      await send("This message will be rejected.", notice);
    };

    await openLink();
    await page.reload();
    await fresh.waitFor();
    await screenshot(page, `fresh-${width}`);

    await rejectedSend();
    await page.reload();
    await fresh.or(resumed).waitFor();
    const rejectedFirstIsFresh = await fresh.isVisible();
    await send(first, `|${first}`);

    await page.reload();
    await fresh.or(resumed).waitFor();
    await screenshot(page, `reloaded-${width}`);
    const accurateLabel = await resumed.isVisible() && await context.isVisible() && !(await fresh.isVisible());
    assert.equal(await page.getByText(first, { exact: false }).count(), 0, "Prior chat text should not render after reload");
    await send(followUp, `|${first}|${followUp}`);
    await screenshot(page, `continued-${width}`);

    await rejectedSend();
    await page.reload();
    await fresh.or(resumed).waitFor();
    const rejectedLaterStillResumes = await resumed.isVisible();

    await reset.click();
    await fresh.waitFor();
    await screenshot(page, `reset-${width}`);
    await page.reload();
    await fresh.waitFor();
    await send(followUp, `|${followUp}`);

    const exchangeRequest = page.waitForRequest("**/api/chat/session");
    let releaseExchange;
    const heldExchange = new Promise(resolve => { releaseExchange = resolve; });
    await page.route("**/api/chat/session", async route => {
      await heldExchange;
      await route.continue();
    }, { times: 1 });
    const reopening = openLink();
    let noPromptWhileActivating;
    try {
      await exchangeRequest;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      noPromptWhileActivating = !(await fresh.or(resumed).isVisible());
    } finally {
      releaseExchange();
      await reopening;
    }
    await page.reload();
    await fresh.or(resumed).waitFor();
    const exchangedSessionIsFresh = await fresh.isVisible();
    await send(followUp, `|${followUp}`);

    console.log(`${width}px | ${accurateLabel ? "PASS" : "FAIL"} resumed label | PASS hidden history | PASS retained context | PASS fresh reset after reload`);
    console.log(`${width}px | ${rejectedFirstIsFresh ? "PASS" : "FAIL"} rejected first send stays fresh | ${rejectedLaterStillResumes ? "PASS" : "FAIL"} rejected later send retains marker | ${noPromptWhileActivating ? "PASS" : "FAIL"} no prompt during activation | ${exchangedSessionIsFresh ? "PASS" : "FAIL"} fresh token exchange stays fresh`);
    return accurateLabel && rejectedFirstIsFresh && rejectedLaterStillResumes && noPromptWhileActivating && exchangedSessionIsFresh;
  } finally {
    await page.context().close();
  }
}

let workflowId;
let browser;
try {
  if (artifacts) await mkdir(artifacts, { recursive: true });
  const workflow = await post("/api/workflows", {
    name: "Hosted chat resume check",
    graph_json: {
      nodes: [
        { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
        { id: "transform", position: { x: 200, y: 0 }, data: { nodeType: "transform", label: "Echo context", template: "{{session.last_output}}|{{input.text}}" } },
        { id: "end", position: { x: 400, y: 0 }, data: { nodeType: "end", label: "End" } },
      ],
      edges: [
        { id: "trigger-transform", source: "trigger", target: "transform" },
        { id: "transform-end", source: "transform", target: "end" },
      ],
    },
  });
  workflowId = workflow.id;
  await post(`/api/workflows/${workflowId}/publish`, { version_id: workflow.latest_version.id });
  const { deployment_id, secret } = await post(`/api/workflows/${workflowId}/deploy/credentials/chat_token`);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const desktop = await exercise(browser, `/chat/${deployment_id}`, secret, 1440, 900);
  const mobile = await exercise(browser, `/chat/${deployment_id}`, secret, 390, 844);
  if (!desktop || !mobile) process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    if (workflowId) {
      const response = await fetch(`${api}/api/workflows/${workflowId}`, { method: "DELETE" });
      assert(response.ok, `Workflow cleanup failed: ${response.status}`);
    }
  }
}
