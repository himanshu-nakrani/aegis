// Run with a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/badge-tint-classes.mjs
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
const alpha12 = Math.round(0.12 * 255);
const alpha8 = Math.round(0.08 * 255);
const suffix = randomUUID().slice(0, 8);

const passWarnGraph = {
  nodes: [
    { id: "trigger", position: { x: 0, y: 0 }, data: { nodeType: "trigger", triggerType: "manual", label: "Trigger" } },
    {
      id: "g-pass",
      position: { x: 0, y: 120 },
      data: {
        nodeType: "guardrail",
        label: "PII screen",
        rules: { guardrail_type: "rules", blocked_keywords: ["ssn-secret"], fail_behavior: "block" },
      },
    },
    {
      id: "g-warn",
      position: { x: 0, y: 240 },
      data: {
        nodeType: "guardrail",
        label: "Tone check",
        rules: { guardrail_type: "rules", blocked_keywords: ["urgent"], fail_behavior: "warn" },
      },
    },
    { id: "end", position: { x: 0, y: 360 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [
    { id: "e1", source: "trigger", target: "g-pass" },
    { id: "e2", source: "g-pass", target: "g-warn" },
    { id: "e3", source: "g-warn", target: "end" },
  ],
};

const blockGraph = {
  nodes: [
    ...passWarnGraph.nodes.slice(0, 3),
    {
      id: "g-fail",
      position: { x: 0, y: 360 },
      data: {
        nodeType: "guardrail",
        label: "Policy block",
        rules: { guardrail_type: "rules", blocked_keywords: ["urgent"], fail_behavior: "block" },
      },
    },
    { id: "end", position: { x: 0, y: 480 }, data: { nodeType: "end", label: "End" } },
  ],
  edges: [
    { id: "e1", source: "trigger", target: "g-pass" },
    { id: "e2", source: "g-pass", target: "g-warn" },
    { id: "e3", source: "g-warn", target: "g-fail" },
    { id: "e4", source: "g-fail", target: "end" },
  ],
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

async function waitForTerminalRun(runId) {
  for (let i = 0; i < 60; i++) {
    const detail = await (await request(`/api/runs/${runId}`, "GET")).json();
    if (["completed", "failed", "cancelled"].includes(detail.status)) return detail;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Run ${runId} did not reach a terminal status`);
}

async function sampleBackground(locator) {
  await locator.waitFor();
  return locator.evaluate((element) => {
    const color = getComputedStyle(element).backgroundColor;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
    return { color, r, g, b, alpha };
  });
}

async function verifyRun(browser, build, origin, viewport, runId, checks, captureName) {
  const phone = viewport.width === 390;
  const page = await browser.newPage({ viewport, hasTouch: phone, colorScheme: "dark" });
  const rows = [];
  try {
    page.setDefaultTimeout(15_000);
    await page.goto(`${origin}/runs/${runId}`);
    await page.getByRole("heading", { name: "Guardrails" }).waitFor();

    for (const check of checks) {
      const locator = check.locate(page);
      const { color, alpha } = await sampleBackground(locator);
      const matches = Math.abs(alpha - check.expectedAlpha) <= 1;
      rows.push({
        build,
        target: check.name,
        width: viewport.width,
        color,
        alpha,
        expectedAlpha: check.expectedAlpha,
        result: matches ? "PASS" : "FAIL",
      });
    }

    if (evidence && captureName) {
      await page.evaluate(() => document.fonts.ready);
      const guardrailsSection = page.locator("section", { has: page.getByRole("heading", { name: "Guardrails" }) });
      await guardrailsSection.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(evidence, `${build}-${captureName}-${viewport.width}.png`),
        animations: "disabled",
      });
    }
    return rows;
  } finally {
    await page.close();
  }
}

const passWarnChecks = [
  {
    name: "Badge success (bg-success/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) =>
      page
        .locator("section", { has: page.getByRole("heading", { name: "Guardrails" }) })
        .locator("div.rounded-md", { hasText: /^passed$/ }),
  },
  {
    name: "Badge warning (bg-warning/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) =>
      page
        .locator("section", { has: page.getByRole("heading", { name: "Guardrails" }) })
        .locator("div.rounded-md", { hasText: /^warned$/ }),
  },
  {
    name: "Guardrail passed icon (bg-success/[0.08])",
    expectedAlpha: alpha8,
    locate: (page) =>
      page
        .locator("section", { has: page.getByRole("heading", { name: "Guardrails" }) })
        .locator("div.group", { hasText: "PII screen" })
        .locator("span[aria-hidden='true']")
        .first(),
  },
  {
    name: "Chip success (bg-success/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) => page.locator('span[title="Guardrail: passed"]').first(),
  },
  {
    name: "Chip warning (bg-warning/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) => page.locator('span[title="Guardrail: warned"]').first(),
  },
];

const blockChecks = [
  {
    name: "Badge destructive (bg-destructive/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) =>
      page
        .locator("section", { has: page.getByRole("heading", { name: "Guardrails" }) })
        .locator("div.rounded-md", { hasText: /^failed$/ }),
  },
  {
    name: "Chip destructive (bg-destructive/[0.12])",
    expectedAlpha: alpha12,
    locate: (page) => page.locator('span[title="Guardrail: failed"]').first(),
  },
];

if (evidence) await mkdir(evidence, { recursive: true });
const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const createdWorkflows = [];
let runError;
try {
  const passWarnWf = await (
    await request("/api/workflows", "POST", { name: `Badge tint pass-warn ${suffix}`, graph_json: passWarnGraph })
  ).json();
  createdWorkflows.push(passWarnWf.id);
  const blockWf = await (
    await request("/api/workflows", "POST", { name: `Badge tint block ${suffix}`, graph_json: blockGraph })
  ).json();
  createdWorkflows.push(blockWf.id);

  const passWarnRun = await (
    await request("/api/runs", "POST", { workflow_id: passWarnWf.id, input_text: "urgent escalation request" })
  ).json();
  const blockRun = await (
    await request("/api/runs", "POST", { workflow_id: blockWf.id, input_text: "urgent escalation request" })
  ).json();

  const passWarnDetail = await waitForTerminalRun(passWarnRun.id);
  const blockDetail = await waitForTerminalRun(blockRun.id);
  assert.equal(passWarnDetail.status, "completed", "pass+warn run should complete");
  assert.equal(blockDetail.status, "failed", "block run should fail at Policy block");

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    for (const [build, origin] of builds) {
      results.push(...(await verifyRun(browser, build, origin, viewport, passWarnRun.id, passWarnChecks, "pass-warn")));
      results.push(...(await verifyRun(browser, build, origin, viewport, blockRun.id, blockChecks, "block")));
    }
  }
} catch (error) {
  runError = error;
  throw error;
} finally {
  try {
    const cleanup = await Promise.allSettled(
      createdWorkflows.map((id) => request(`/api/workflows/${id}`, "DELETE"))
    );
    const failed = cleanup.find((entry) => entry.status === "rejected");
    if (failed && !runError) throw failed.reason;
  } finally {
    await browser.close();
  }
}

console.table(results);
for (const { build, target, width, color, alpha, expectedAlpha, result } of results) {
  const description = `${build}: ${target} at ${width}px (${color})`;
  if (build === "main") {
    assert.equal(alpha, 0, `${description} should be transparent on main`);
  } else {
    assert.equal(
      result,
      "PASS",
      `${description} should have alpha ~${expectedAlpha} (got ${alpha})`
    );
  }
}
