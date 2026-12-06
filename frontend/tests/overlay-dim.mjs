// Run with a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/overlay-dim.mjs
// Set MAIN_ORIGIN=http://localhost:3001 to also verify the transparent baseline.
// Optional: FRONTEND_ORIGIN, API_ORIGIN, EVIDENCE_DIR.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const builds = [
  ...(process.env.MAIN_ORIGIN ? [["main", process.env.MAIN_ORIGIN]] : []),
  ["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"],
];
const evidence = process.env.EVIDENCE_DIR;
const scrimAlpha = Math.round(0.72 * 255);
const workflowName = `Intake review ${randomUUID().slice(0, 8)}`;
const workflows = "/api/workflows";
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
  return response;
}

const scenarios = [
  {
    name: "confirm",
    slot: "dialog-overlay",
    dialog: "Delete workflow?",
    async open(page) {
      await page.getByRole("button", { name: `Actions for ${workflowName}` }).click();
      await page.getByRole("menuitem", { name: "Delete workflow" }).click();
    },
  },
  {
    name: "palette",
    slot: "dialog-overlay",
    dialog: "Aegis command center",
    async open(page, phone) {
      await page.getByRole("button", { name: phone ? "Search" : "Search workspace", exact: true }).click();
    },
  },
  {
    name: "drawer",
    slot: "sheet-overlay",
    dialog: "Aegis",
    phoneOnly: true,
    async open(page) {
      await page.getByRole("button", { name: "Open navigation" }).click();
    },
  },
];

async function verify(browser, build, origin, viewport, scenario) {
  const phone = viewport.width === 390;
  const page = await browser.newPage({ viewport, hasTouch: phone, colorScheme: "dark" });
  try {
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await page.getByRole("link", { name: workflowName }).waitFor();
    await scenario.open(page, phone);
    await page.getByRole("dialog", { name: scenario.dialog, exact: true }).waitFor();

    const overlay = page.locator(`[data-slot="${scenario.slot}"]`);
    await overlay.waitFor();
    const { color, alpha } = await overlay.evaluate((element) => {
      const color = getComputedStyle(element).backgroundColor;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return { color, alpha: context.getImageData(0, 0, 1, 1).data[3] };
    });

    if (evidence) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(evidence, `${build}-${scenario.name}-${viewport.width}.png`),
        animations: "disabled",
      });
    }

    const matchesScrim = Math.abs(alpha - scrimAlpha) <= 1;
    return { build, scenario: scenario.name, width: viewport.width, color, alpha, result: matchesScrim ? "PASS" : "FAIL" };
  } finally {
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflow;
try {
  workflow = await (await request(workflows, "POST", { name: workflowName, graph_json: graph })).json();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    for (const scenario of scenarios) {
      if (scenario.phoneOnly && viewport.width !== 390) continue;
      for (const [build, origin] of builds) {
        results.push(await verify(browser, build, origin, viewport, scenario));
      }
    }
  }
} finally {
  try {
    if (workflow) await request(`${workflows}/${workflow.id}`, "DELETE");
  } finally {
    await browser.close();
  }
}

console.table(results);
for (const { build, scenario, width, color, alpha, result } of results) {
  const description = `${build}: ${scenario} at ${width}px (${color})`;
  if (build === "main") {
    assert.equal(alpha, 0, `${description} should be transparent`);
  } else {
    assert.equal(result, "PASS", `${description} should be approximately 72% opaque`);
  }
}
