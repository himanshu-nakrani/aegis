// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/template-name.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const templates = `${api}/api/templates`;
const financeName = "Finance intake";
const supportName = "Support handoff";
const customName = "Custom intake starter";

async function request(path, payload) {
  const response = await fetch(api + path, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}

const graph_json = {
  nodes: [
    { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
    { id: "end", data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
};
const existing = await request("/api/workflows");
const seed = (name) => existing.find((workflow) => workflow.name === name)
  ?? request("/api/workflows", { name, graph_json });
await seed(financeName);
const support = await seed(supportName);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const failures = [];
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    await page.goto(`${frontend}/templates`);
    const dialog = page.getByRole("dialog", { name: "Publish a template" });
    const name = dialog.getByRole("textbox", { name: "Template name" });
    const publish = dialog.getByRole("button", { name: "Publish template", exact: true });
    const open = () => page.getByRole("button", { name: "Publish a template", exact: true }).click();
    async function choose(workflowName) {
      await dialog.getByRole("combobox", { name: "Workflow" }).click();
      await page.getByRole("option", { name: workflowName, exact: true }).click();
    }

    for (const expected of [supportName, customName]) {
      await open();
      await choose(financeName);
      assert.equal(await name.inputValue(), financeName, "New dialog starts with a fresh suggestion");
      if (expected === customName) await name.fill(customName);
      await choose(supportName);
      const field = await name.inputValue();
      if (evidence && expected === supportName) {
        await page.screenshot({ path: `${evidence}/template-name-${viewport.width}.png`, animations: "disabled" });
      }
      const posted = page.waitForResponse((res) => res.url() === templates && res.request().method() === "POST");
      await publish.click();
      const response = await posted;
      const sent = response.request().postDataJSON();
      assert.equal(sent.workflow_id, support.id);
      assert.equal(response.status(), 200);
      const { id } = await response.json();
      const stored = (await request("/api/templates")).find((template) => template.id === id)?.name;
      const pass = [field, sent.name, stored].every((value) => value === expected);
      const result = `${viewport.width}px ${expected === customName ? "edited" : "untouched"}: ${pass ? "PASS" : "FAIL"} — field=${JSON.stringify(field)}, POST=${JSON.stringify(sent.name)} (HTTP ${response.status()}), stored=${JSON.stringify(stored)}; expected ${JSON.stringify(expected)}`;
      console.log(result);
      if (!pass) failures.push(result);
      await dialog.waitFor({ state: "hidden" });
    }

    await open();
    await choose(financeName);
    assert.equal(await name.inputValue(), financeName, "Edited name resets after publishing");
    await name.fill(" ");
    assert(await publish.isDisabled(), "A blank name cannot be submitted");
    await choose(supportName);
    assert.equal(await name.inputValue(), supportName, "Selecting a workflow refills a blank name");
    await page.close();
  }
} finally {
  await browser.close();
}
assert.equal(failures.length, 0, failures.join("\n"));
