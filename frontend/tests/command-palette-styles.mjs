// Start a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/command-palette-styles.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const workflowsPath = "/api/workflows";
const graph = {
  nodes: [
    { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
    { id: "end", position: { x: 0, y: 150 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
};

async function request(path, method, payload) {
  const response = await fetch(api + path, {
    method,
    ...(payload && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

async function measure(browser, viewport, workflows) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  try {
    for (const { id } of workflows) {
      await page.goto(`${frontend}/workflows/${id}`);
      await page.waitForFunction((id) =>
        JSON.parse(localStorage.getItem("aegis:recent-workflows") ?? "[]").some((workflow) => workflow.id === id),
      id);
    }

    await page.goto(frontend);
    await page.getByRole("link", { name: new RegExp(workflows[0].name) }).first().waitFor();
    await page.keyboard.press("Control+k");

    const palette = page.getByRole("dialog", { name: "Aegis command center" });
    const field = palette.getByPlaceholder("Search navigation, workflows, templates…");
    for (const { name } of workflows) {
      await palette.getByRole("option", { name, exact: true }).waitFor();
    }

    const labels = ["Navigate", "Recent workflows"];
    const headings = await Promise.all(labels.map((label) =>
      palette.locator("[cmdk-group-heading]").filter({ hasText: new RegExp(`^${label}$`) }).evaluate((element) => {
        const style = getComputedStyle(element);
        const { paddingTop, paddingRight, paddingBottom, paddingLeft, textTransform, color, fontSize, fontWeight, letterSpacing } = style;
        return { paddingTop, paddingRight, paddingBottom, paddingLeft, textTransform, color, fontSize, fontWeight, letterSpacing };
      }),
    ));
    const { gap, subtleColor } = await field.evaluate((input) => {
      const icon = input.parentElement.querySelector('[data-slot="input-group-addon"] svg');
      const placeholderLeft = input.getBoundingClientRect().left + parseFloat(getComputedStyle(input).paddingLeft);
      return {
        gap: Math.round(placeholderLeft - icon.getBoundingClientRect().right),
        subtleColor: getComputedStyle(icon).color,
      };
    });

    if (evidence) {
      await page.screenshot({ path: join(evidence, `palette-${viewport.width}.png`), animations: "disabled" });
    }

    await field.fill("New workflow");
    const action = palette.getByRole("option", { name: /^New workflow/ });
    await action.locator('[data-slot="command-shortcut"]').waitFor();
    const checkHidden = await action.locator(":scope > svg").evaluate((icon) => getComputedStyle(icon).display === "none");

    console.log(JSON.stringify({
      width: viewport.width,
      headings: Object.fromEntries(labels.map((label, i) => [label, headings[i]])),
      gap,
      checkHidden,
    }));
    return { width: viewport.width, headings, gap, subtleColor, checkHidden };
  } finally {
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const measurements = [];
const workflows = [];
let browser;
try {
  for (const name of ["Intake review", "Daily briefing"]) {
    workflows.push(await request(workflowsPath, "POST", { name, graph_json: graph }));
  }
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    measurements.push(await measure(browser, viewport, workflows));
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all(workflows.map(({ id }) => request(`${workflowsPath}/${id}`, "DELETE")));
  }
}

for (const { width, headings, gap, subtleColor, checkHidden } of measurements) {
  const expectedHeading = {
    paddingTop: "8px",
    paddingRight: "8px",
    paddingBottom: "6px",
    paddingLeft: "8px",
    textTransform: "uppercase",
    color: subtleColor,
    fontSize: "12px",
    fontWeight: "600",
    letterSpacing: "0.96px",
  };
  assert.deepEqual(headings, [expectedHeading, expectedHeading], `${width}px: group headings`);
  assert.equal(gap, 8, `${width}px: search icon-to-placeholder gap`);
  assert(checkHidden, `${width}px: shortcut row should not reserve space for the check icon`);
}
