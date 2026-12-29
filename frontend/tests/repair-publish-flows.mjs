// With the frontend and a local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/repair-publish-flows.mjs
// Set MODEL_STEPS=1 to also check an agent workflow. It calls the API's configured Gemini endpoint.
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
    ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text().catch(() => "")}`);
  if (response.status !== 204) return response.json();
}

function graph(...steps) {
  const nodes = [
    { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
    ...steps,
    { id: "end", data: { nodeType: "end", label: "End" } },
  ].map((node, index) => ({ ...node, position: { x: 0, y: index * 160 } }));
  return {
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: nodes[index].id, target: node.id })),
  };
}
const calculator = (label) => ({ id: "calc", data: { nodeType: "tool", toolType: "calculator", label } });
const slack = (label, message) => ({
  id: "notify", data: { nodeType: "integration", integrationType: "slack", integrationMessage: message, label },
});

async function until(read, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Publish `base`, then adopt `repaired` over it and add a held-out dataset. */
async function repairedWorkflow(track, name, base, repaired, cases, adopt = true) {
  const workflow = await request("/api/workflows", "POST", { name: `${name} ${randomUUID().slice(0, 6)}`, graph_json: base });
  track(workflow.id);
  const baseId = workflow.draft_version.id;
  await request(`/api/workflows/${workflow.id}/publish`, "POST", { version_id: baseId });
  const run = await request("/api/runs", "POST", { workflow_id: workflow.id, input_text: cases[0][0] });
  await until(async () => ["completed", "failed", "cancelled"].includes((await request(`/api/runs/${run.id}`)).status), "source run");
  const repair = await request("/api/run-repairs", "POST", { source_run_id: run.id });
  const root = `/api/run-repairs/${repair.id}`;
  await request(`${root}/proposals`, "POST", { graph_json: repaired, origin: "manual" });
  const { candidate_version_id: adoptedId } = await request(`${root}/candidate`, "POST");
  if (adopt) await request(`${root}/adopt`, "POST", {
    expected_draft_revision: repair.base_draft_revision, adoption_mode: "unvalidated", acknowledge_unvalidated: true,
  });
  const dataset = await request("/api/datasets", "POST", { workflow_id: workflow.id, name: "Held-out cases" });
  for (const [input_text, expected_output] of cases) {
    await request(`/api/datasets/${dataset.id}/items`, "POST", { input_text, expected_output });
  }
  return { id: workflow.id, repairId: repair.id, adoptedId, datasetId: dataset.id };
}

const save = (workflow, graph_json) => request(`/api/workflows/${workflow.id}/versions`, "POST", { graph_json });
const published = async (workflow) => (await request(`/api/workflows/${workflow.id}/published`)).published_version_id;

async function run(browser, viewport) {
  const wide = viewport.width > 1000;
  const created = [];
  const track = (id) => created.push(id);
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const section = page.locator("#release-check");
  const button = (name) => section.getByRole("button", { name, exact: true });
  const shot = async (name, target) => {
    if (!evidence) return;
    await target?.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(evidence, `${name}-${viewport.width}.png`), animations: "disabled" });
  };
  const openRepair = async (workflow) => {
    await page.goto(`${frontend}/workflows/${workflow.id}/repairs/${workflow.repairId}`);
    await section.waitFor();
  };
  const openCanvas = async (workflow) => {
    await page.goto(`${frontend}/workflows/${workflow.id}`);
    await page.locator(".react-flow__node").first().waitFor();
  };
  const openVersions = async () => {
    const show = page.getByRole("button", { name: "Show workflow tools" });
    if (await show.isVisible()) await show.click();
    await page.getByRole("tablist", { name: "Workflow tools" }).getByRole("tab", { name: "Versions" }).click();
  };
  const check = async (workflow) => {
    await section.getByLabel("Regression dataset").selectOption(workflow.datasetId);
    await button("Run release check").click();
  };

  try {
    if (process.env.MODEL_STEPS) {
      const agent = (label, instruction) => ({ id: "agent", data: { nodeType: "agent", label, instruction } });
      const workflow = await repairedWorkflow(
        track, "Refund assistant", graph(agent("Draft reply", "Answer the customer.")),
        graph(agent("Draft reply", "Answer using the refund policy.")),
        [["Order 1 arrived broken", "Refund approved"], ["Order 2 never arrived", "Refund approved"]],
      );
      await openCanvas(workflow);
      await page.locator("main header").getByRole("button", { name: "Publish", exact: true }).click();
      await page.getByRole("button", { name: "Go to release check" }).click();
      await section.getByText("limited to 100,000 tokens in total", { exact: false }).waitFor();
      assert((await section.boundingBox()).y < viewport.height, "the release check should be on screen");
      await check(workflow);
      await section.getByText("Release check of v2 passed", { exact: true }).waitFor();
      await shot("model-check-passed", button("Publish v2"));
      await button("Publish v2").click();
      await section.getByText("v2 is published.", { exact: false }).waitFor();
      await shot("model-published", section);
      assert.equal(await published(workflow), workflow.adoptedId);
    }

    // An edit after adoption is what gets checked and published, from every publish control.
    const edited = await repairedWorkflow(
      track, "Totals", graph(calculator("Original")), graph(calculator("Repaired")), [["3+3", "6.0"], ["5+5", "10.0"]],
    );
    await openRepair(edited);
    await check(edited);
    await button("Publish v2").waitFor();
    const v3 = await save(edited, graph(calculator("Edited later")));
    await openRepair(edited);
    await section.getByText("Current draft: v3", { exact: true }).waitFor();
    await section.getByText("The draft changed after this check. Run a new check for the current draft.", { exact: true }).waitFor();
    assert.equal(await section.getByRole("button", { name: /^Publish v/ }).count(), 0, "a stale check must not offer publishing");
    await shot("edit-stale-check", section);

    await openCanvas(edited);
    await page.locator("main header").getByRole("button", { name: "Publish", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "v3 needs a release check" });
    await dialog.waitFor();
    await shot("canvas-leads-to-check");
    await dialog.getByRole("button", { name: "Stay here" }).click();
    await dialog.waitFor({ state: "hidden" });
    await openVersions();
    await page.getByTitle(/^Publish v2 —/).click();
    await page.getByRole("dialog", { name: "v2 isn't the current draft" }).waitFor();
    await page.getByRole("button", { name: "Stay here" }).click();
    await page.getByTitle(/^Publish v3 —/).click();
    await dialog.getByRole("button", { name: "Go to release check" }).click();
    await check(edited);
    await section.getByText("Release check of v3 passed", { exact: true }).waitFor();
    await shot("edit-check-passed", button("Publish v3"));
    await openCanvas(edited);
    await openVersions();
    await page.getByTitle(/^Publish v3 —/).click();
    await page.getByRole("tabpanel", { name: "Versions" }).getByText("published", { exact: true }).waitFor();
    await until(async () => (await published(edited)) === v3.id, "version history publish");
    await shot("history-published");

    const v4 = await save(edited, graph(calculator("Edited again")));
    await openRepair(edited);
    await check(edited);
    await button("Publish v4").click();
    await section.getByText("v4 is published.", { exact: false }).waitFor();
    assert.equal(await published(edited), v4.id);

    // The frontend can deploy ahead of the backend: publishing works, and the server still enforces the check.
    const statusUrl = (url) => url.pathname.endsWith("/release-status");
    await page.route(statusUrl, (route) => route.fulfill({
      status: 404, headers: { "Access-Control-Allow-Origin": "*" }, json: { detail: "Not Found" },
    }));
    const plain = await request("/api/workflows", "POST", { name: `Plain ${randomUUID().slice(0, 6)}`, graph_json: graph(calculator("Sum")) });
    track(plain.id);
    await openCanvas(plain);
    await page.locator("main header").getByRole("button", { name: "Publish", exact: true }).click();
    await until(async () => (await published(plain)) === plain.draft_version.id, "publish without the status endpoint");
    const v5 = await save(edited, graph(calculator("Unchecked edit")));
    await openCanvas(edited);
    await page.locator("main header").getByRole("button", { name: "Publish", exact: true }).click();
    await page.getByText("A passing release check is required to publish this version.", { exact: false }).waitFor();
    assert.notEqual(await published(edited), v5.id, "the server must still refuse an unchecked draft");
    await page.unroute(statusUrl);

    // The user answers what the Slack step would send, and the check replays it.
    const chat = await repairedWorkflow(
      track, "Alerts", graph(slack("Notify team", "Alert: {{input.text}}")), graph(slack("Notify the team", "Alert: {{input.text}}")),
      [["disk full", "Slack 200"], ["cpu high", "Slack 200"]],
    );
    const chatDraft = await save(chat, graph(slack("Notify the team", "Urgent: {{input.text}}")));
    await openRepair(chat);
    await section.getByLabel("Regression dataset").selectOption(chat.datasetId);
    assert(await button("Run release check").isDisabled(), "a check needs recorded responses first");
    await button("Find requests to answer").click();
    await section.getByText("0 of 4 answered", { exact: true }).waitFor();
    await section.getByText("Urgent: disk full", { exact: true }).waitFor();
    await section.getByLabel("Response status for Notify the team, case 1", { exact: true }).fill("200");
    await section.getByRole("button", { name: "Use this response for every Notify the team request" }).first().click();
    await section.getByText("4 of 4 answered", { exact: true }).waitFor();
    const right = await section.locator("fieldset").first().evaluate((node) => node.getBoundingClientRect().right);
    assert(right <= viewport.width, "recorded responses must fit the screen");
    await shot("recorded-responses", section.getByText("Recorded responses", { exact: true }));
    await button("Run release check").click();
    await section.getByText("Release check of v3 passed", { exact: true }).waitFor();
    await shot("recorded-check-passed", button("Publish v3"));
    await button("Publish v3").click();
    await section.getByText("v3 is published.", { exact: false }).waitFor();
    assert.equal(await published(chat), chatDraft.id);

    // An email answer needs the recipient the live step would report.
    const email = (label) => ({ id: "mail", data: { nodeType: "integration", integrationType: "email", integrationBody: "{{input.text}}", label } });
    const mail = await repairedWorkflow(
      track, "Receipts", graph(email("Send")), graph(email("Send receipt")),
      [["one", "Email sent to ops+aegis@example.com"], ["two", "Email sent to ops+aegis@example.com"]],
    );
    await openRepair(mail);
    await section.getByLabel("Regression dataset").selectOption(mail.datasetId);
    await button("Find requests to answer").click();
    await section.getByLabel("Delivery result for Send receipt, case 1", { exact: true }).selectOption("sent");
    await section.getByText("0 of 2 answered", { exact: true }).waitFor();
    await section.getByLabel("Recipient for Send receipt, case 1", { exact: true }).fill("ops+aegis@example.com");
    await section.getByRole("button", { name: "Use this response for every Send receipt request" }).first().click();
    await button("Run release check").click();
    await section.getByText("Release check of v2 passed", { exact: true }).waitFor();

    // When no case reaches the recorded step, there is nothing to answer.
    const branch = (label) => {
      const base = graph({ id: "if", data: { nodeType: "if", label, ifCondition: { left: "{{input.text}}", operator: "contains", right: "urgent" } } }, slack("Notify", "{{input.text}}"));
      base.nodes.push({ id: "skip", position: { x: 300, y: 320 }, data: { nodeType: "transform", label: "Skip", template: "skipped" } });
      base.edges = [
        { id: "a", source: "trigger", target: "if" }, { id: "b", source: "if", target: "notify", data: { route: "true" } },
        { id: "c", source: "if", target: "skip", data: { route: "false" } }, { id: "d", source: "notify", target: "end" },
        { id: "e", source: "skip", target: "end" },
      ];
      return base;
    };
    const quiet = await repairedWorkflow(
      track, "Triage", branch("Is it urgent"), branch("Is it urgent?"), [["calm", "skipped"], ["quiet", "skipped"]],
    );
    await openRepair(quiet);
    await section.getByLabel("Regression dataset").selectOption(quiet.datasetId);
    await button("Find requests to answer").click();
    await section.getByText("No case reaches these steps", { exact: false }).waitFor();
    await button("Run release check").click();
    await section.getByText("Release check of v2 passed", { exact: true }).waitFor();

    // The same recorder works for validating a repair before it is adopted.
    const pending = await repairedWorkflow(
      track, "Pages", graph(slack("Page on-call", "{{input.text}}")), graph(slack("Page the on-call", "{{input.text}}")),
      [["disk full", "Slack 200"], ["cpu high", "Slack 200"]], false,
    );
    await request(`/api/run-repairs/${pending.repairId}/context`, "POST", { consent: ["input", "output"] });
    await page.goto(`${frontend}/workflows/${pending.id}/repairs/${pending.repairId}`);
    await page.getByLabel("Human expected output", { exact: false }).fill("Slack 200");
    await page.getByLabel("Regression dataset").selectOption(pending.datasetId);
    await page.getByLabel("I approve these cases", { exact: false }).check();
    assert(await page.getByRole("button", { name: "Run validation", exact: true }).isDisabled(), "validation waits for the answers");
    await page.getByRole("button", { name: "Find requests to answer" }).click();
    await page.getByText("0 of 3 answered", { exact: true }).waitFor();
    await page.getByLabel(/^Response status for Page .*on-call, case 1$/).fill("200");
    await page.getByRole("button", { name: /^Use this response for every Page/ }).first().click();
    await page.getByText("3 of 3 answered", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Run validation", exact: true }).click();
    await page.getByText("Original issue not reproduced in current base", { exact: true }).waitFor();
    await shot("validation-recorded", page.getByText("Recorded responses", { exact: true }));

    // A refused step is named, explained, and still can't be published.
    const refused = await repairedWorkflow(
      track, "Invoices", graph(calculator("Total")), graph(calculator("Total due")), [["3+3", "6.0"], ["5+5", "10.0"]],
    );
    const code = await save(refused, graph(calculator("Total due"), { id: "code", data: { nodeType: "code", label: "Format invoice", code: "print(input)" } }));
    const attempt = await request(`/api/run-repairs/${refused.repairId}/release-checks`, "POST", {
      dataset_id: refused.datasetId, dataset_revision: 2,
    });
    assert.equal(attempt.summary.reason, "unsafe_graph");
    await openRepair(refused);
    const alert = section.getByRole("alert").filter({ hasText: "These steps block a check of draft v3" });
    await alert.getByText("Format invoice", { exact: true }).waitFor();
    await section.getByLabel("Regression dataset").selectOption(refused.datasetId);
    await section.getByText("Evaluation data preview", { exact: false }).waitFor();
    assert(await button("Run release check").isDisabled(), "a refused graph can't be checked");
    assert.equal(await section.getByRole("button", { name: /^Publish v/ }).count(), 0);
    await shot("refused-check", section);
    assert.notEqual(await published(refused), code.id);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(overflow <= 0, `the repair page overflows by ${overflow}px`);
    assert.deepEqual(errors, []);
    console.log(`${viewport.width}px PASS${wide ? "" : " (phone)"}`);
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
    for (const id of created) await request(`/api/workflows/${id}`, "DELETE").catch(() => {});
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await run(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
