// Run against a production frontend and a disposable, unauthenticated local API.
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/deploy-badge-nowrap.mjs
// Optionally set MAIN_ORIGIN=http://localhost:3001 for a before/after comparison.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const builds = [
  ...(process.env.MAIN_ORIGIN ? [["main", process.env.MAIN_ORIGIN]] : []),
  ["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"],
];
const evidence = process.env.EVIDENCE_DIR;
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

async function verify(browser, workflowId, build, origin, viewport, state) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  try {
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}/workflows/${workflowId}`);
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Publish & Deploy" });
    const badge = dialog.getByText(state === "missing" ? "Credentials required" : "Live v1", { exact: true });
    await badge.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));

    const result = await badge.evaluate((element, expectedPath) => {
      const badgeBox = element.getBoundingClientRect();
      const path = element.nextElementSibling;
      const pathBox = path.getBoundingClientRect();
      const sheet = element.closest('[role="dialog"]').getBoundingClientRect();
      const pathStyle = getComputedStyle(path);
      const text = [...element.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
      const range = document.createRange();
      range.selectNodeContents(text);

      return {
        height: badgeBox.height,
        lines: range.getClientRects().length,
        ellipsis: path.textContent === expectedPath && path.clientWidth > 0 &&
          path.scrollWidth > path.clientWidth && pathStyle.textOverflow === "ellipsis" &&
          pathStyle.overflowX === "hidden" && pathStyle.whiteSpace === "nowrap",
        fits: badgeBox.left >= sheet.left && badgeBox.right <= pathBox.left && pathBox.right <= sheet.right,
      };
    }, `POST /v1/workflows/${workflowId}/invoke`);

    if (evidence) {
      const path = join(evidence, `${build}-${state}-${viewport.width}.png`);
      const row = badge.locator("..");
      if (state === "live") {
        await row.screenshot({ path, animations: "disabled" });
      } else {
        const sheet = await dialog.boundingBox();
        const clip = viewport.width === 1440
          ? { x: sheet.x, y: sheet.y, width: sheet.width, height: 200 }
          : undefined;
        if (!clip) await page.getByText("Published v1", { exact: true }).waitFor({ state: "hidden" });
        await page.screenshot({ path, clip, animations: "disabled" });
      }
    }

    const { height, lines, ellipsis, fits } = result;
    return {
      build,
      viewport: `${viewport.width}x${viewport.height}`,
      state,
      height,
      lines,
      ellipsis,
      fits,
      result: height === 24 && lines === 1 && ellipsis && fits ? "PASS" : "FAIL",
    };
  } finally {
    await page.close();
  }
}

if (evidence) await mkdir(evidence, { recursive: true });
const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let workflow;
try {
  workflow = await (await request(workflows, "POST", { name: "Intake review", graph_json: graph })).json();
  for (const state of ["missing", "live"]) {
    if (state === "live") {
      const response = await request(`${workflows}/${workflow.id}/deploy/credentials/invoke_key`, "POST");
      await response.body.cancel();
    }
    for (const [build, origin] of builds) {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        results.push(await verify(browser, workflow.id, build, origin, viewport, state));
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
for (const row of results) {
  if (row.build === "main") {
    assert(row.lines > 1 && row.ellipsis && row.fits, `Expected the ${row.state} badge to wrap on main at ${row.viewport}`);
  } else {
    assert.equal(row.result, "PASS", `${row.build} ${row.state} at ${row.viewport}`);
  }
}
