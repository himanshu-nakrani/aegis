// With a production frontend and a disposable local SQLite API running:
// npm install --no-save --package-lock=false playwright-core
// AEGIS_SQLITE_DB=/path/to/api.db CHROME_BIN="$(command -v google-chrome)" node tests/trust-zero-counts.mjs
// Optional: FRONTEND_ORIGIN, API_ORIGIN, BASELINE_ORIGIN, SCREENSHOT_DIR.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const database = process.env.AEGIS_SQLITE_DB;
const screenshots = process.env.SCREENSHOT_DIR;
const builds = [["fix", frontend]];
if (process.env.BASELINE_ORIGIN) builds.unshift(["main", process.env.BASELINE_ORIGIN]);
assert(database, "Set AEGIS_SQLITE_DB to the API's disposable SQLite database");

async function request(path, method = "GET", body) {
  const response = await fetch(api + path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
  if (response.status !== 204) return response.json();
}

// Eval verdicts and guardrail blocks only come from real LLM runs, so the
// ingested runs get them written straight into their stored metrics.
function setMetrics(runId, metrics) {
  execFileSync("python3", ["-c", `
import json, sqlite3, sys, uuid
db = sqlite3.connect(sys.argv[1])
row = db.execute("select metrics_json from workflow_runs where id = ?", (uuid.UUID(sys.argv[2]).hex,)).fetchone()
assert row, "run not found"
db.execute("update workflow_runs set metrics_json = ? where id = ?",
           (json.dumps({**json.loads(row[0] or "{}"), **json.loads(sys.argv[3])}), uuid.UUID(sys.argv[2]).hex))
db.commit()
`, database, runId, JSON.stringify(metrics)]);
}

const plain = { eval_aggregate: null, eval_passed: null, guardrail_blocked: false, guardrail_events: [] };
const failedEval = { eval_aggregate: 0.2, eval_passed: false };
const passedEval = { eval_aggregate: 0.9, eval_passed: true };
const event = (status) => ({ status, guardrail: "pii", message: `${status} verdict` });
const scenarios = [
  {
    name: "zero",
    runs: [plain, plain],
    expect: { pass: [0, "text-subtle"], fail: [0, "text-subtle"], blocked: ["0 blocked runs", "text-subtle"] },
  },
  {
    name: "one",
    runs: [{ ...plain, ...failedEval, guardrail_blocked: true, guardrail_events: [event("failed")] }, plain],
    expect: {
      pass: [0, "text-subtle"], fail: [1, "text-destructive"], blocked: ["1 blocked run", "text-destructive"],
      verdicts: [["0 passed", "text-subtle"], ["0 warned", "text-subtle"], ["1 failed", "text-destructive"]],
    },
  },
  {
    // Every count nonzero: the fix must render exactly what main renders.
    name: "busy",
    runs: [
      { ...plain, ...passedEval, guardrail_blocked: true, guardrail_events: [event("passed"), event("warned")] },
      { ...plain, ...failedEval, guardrail_blocked: true, guardrail_events: [event("failed")] },
    ],
    expect: {
      pass: [1, "text-success"], fail: [1, "text-destructive"], blocked: ["2 blocked runs", "text-destructive"],
      verdicts: [["1 passed", "text-success"], ["1 warned", "text-warning"], ["1 failed", "text-destructive"]],
    },
    identical: true,
  },
];

async function colorOf(page, className) {
  return page.evaluate((cls) => {
    const probe = document.createElement("span");
    probe.className = cls;
    document.body.append(probe);
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, className);
}

async function check(browser, [build, origin], viewport, scenario, time) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  try {
    await page.clock.setFixedTime(time);
    await page.goto(`${origin}/observability?view=trust`);
    const quality = page.locator("section").filter({ hasText: "LLM-judge evaluation" });
    const safety = page.locator("section").filter({ hasText: "Guardrail verdicts" });
    const { pass, fail, blocked, verdicts = [] } = scenario.expect;
    const checks = [
      [quality.getByText(`${pass[0]} pass`, { exact: true }), pass[1]],
      [quality.getByText(`${fail[0]} fail`, { exact: true }), fail[1]],
      [safety.getByText(/^\d+ blocked runs?$/), blocked[1], blocked[0]],
      ...verdicts.map(([text, tone]) => [safety.getByText(text, { exact: true }), tone]),
    ];
    await checks[0][0].waitFor();
    await page.evaluate(() => document.fonts.ready);
    const problems = [];
    for (const [locator, tone, text] of checks) {
      const actualText = (await locator.textContent()).trim();
      if (text && actualText !== text) problems.push(`${JSON.stringify(actualText)} should read ${JSON.stringify(text)}`);
      const color = await locator.evaluate((el) => getComputedStyle(el).color);
      if (color !== (await colorOf(page, tone))) problems.push(`${JSON.stringify(actualText)} should be ${tone}`);
    }
    const pillars = quality.locator("..");
    await pillars.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.mouse.move(0, 0);
    const image = await pillars.screenshot({ animations: "disabled" });
    if (screenshots) {
      await page.screenshot({ path: join(screenshots, `${build}-${scenario.name}-${viewport.width}.png`), animations: "disabled" });
      await pillars.screenshot({ path: join(screenshots, `${build}-${scenario.name}-${viewport.width}-cards.png`), animations: "disabled" });
    }
    return { problems, image };
  } finally {
    await page.close();
  }
}

const before = await request("/api/observability/trust");
assert(
  before.eval_evaluated === 0 && before.guardrail_blocked_runs === 0 && before.guardrail_events.total === 0,
  "Use a disposable API with no eval scores or guardrail events",
);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const workflowIds = new Set();
const failures = [];
try {
  const runIds = [];
  for (let i = 0; i < 2; i++) {
    const run = await request("/v1/ingest/runs", "POST", {
      workflow_name: `Trust counts ${randomUUID().slice(0, 8)}`, input: "Summarize the ticket", output: "Summary", latency_ms: 900,
    });
    workflowIds.add(run.workflow_id);
    runIds.push(run.run_id);
  }
  const time = new Date();
  for (const scenario of scenarios) {
    scenario.runs.forEach((metrics, i) => setMetrics(runIds[i], metrics));
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const images = {};
      for (const build of builds) {
        const { problems, image } = await check(browser, build, viewport, scenario, time);
        images[build[0]] = image;
        const result = `${build[0]} ${viewport.width}px ${scenario.name}: ${problems.length ? `FAIL — ${problems.join("; ")}` : "PASS"}`;
        console.log(result);
        if (build[0] === "fix" && problems.length) failures.push(result);
      }
      if (scenario.identical && images.main) {
        const same = images.main.equals(images.fix);
        console.log(`main vs fix ${viewport.width}px ${scenario.name} cards: ${same ? "pixel-identical" : "DIFFERENT"}`);
        if (!same) failures.push(`${viewport.width}px ${scenario.name}: fix changed the all-nonzero cards`);
      }
    }
  }
} finally {
  await browser.close();
  const cleanup = await Promise.allSettled([...workflowIds].map((id) => request(`/api/workflows/${id}`, "DELETE")));
  const leftovers = cleanup.filter(({ status }) => status === "rejected").map(({ reason }) => reason.message);
  assert.equal(leftovers.length, 0, `Cleanup failed:\n${leftovers.join("\n")}`);
}
assert.equal(failures.length, 0, failures.join("\n"));
