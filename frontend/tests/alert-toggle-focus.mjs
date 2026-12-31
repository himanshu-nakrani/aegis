// Run against a production frontend and disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/alert-toggle-focus.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [
  { width: 1440, height: 900, startsEnabled: true },
  { width: 390, height: 844, startsEnabled: false },
];

async function request(path, method, body) {
  const response = await fetch(new URL(path, api), {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

function readFocus(control) {
  return control.evaluate((element) => document.activeElement === element
    ? "switch"
    : document.activeElement?.tagName);
}

async function checkViewport(browser, { width, height, startsEnabled }) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
  let workflow;
  let rule;
  try {
    workflow = await request("/api/workflows", "POST", {
      name: `Toggle focus ${randomUUID().slice(0, 8)}`,
      graph_json: {
        nodes: [
          { id: "trigger", data: { nodeType: "trigger", triggerType: "manual", label: "Start" } },
          { id: "end", data: { nodeType: "end", label: "End" } },
        ],
        edges: [{ id: "trigger-end", source: "trigger", target: "end" }],
      },
    });
    rule = await request("/api/alerts", "POST", {
      workflow_id: workflow.id,
      metric: "failure_rate",
      operator: "gt",
      threshold: 0.5,
      window_minutes: 60,
      enabled: startsEnabled,
    });

    const ruleUrl = new URL(`/api/alerts/${rule.id}`, api).href;
    const isPatch = (request) => request.url() === ruleUrl && request.method() === "PATCH";
    let patches = 0;
    page.on("request", (request) => { if (isPatch(request)) patches++; });
    let releasePatch;
    const pending = new Promise((resolve) => { releasePatch = resolve; });
    await page.route(ruleUrl, async (route) => {
      if (isPatch(route.request())) {
        await Promise.all([pending, delay(500)]);
      }
      await route.continue();
    });

    await page.goto(`${frontend}/settings`);
    const section = page.locator("#settings-alerts");
    const namedSwitch = (checked) => section.getByRole("switch", {
      name: `failure_rate > 0.5 · 60m · workflow ${workflow.name}`,
      exact: true,
      checked,
    });
    const control = namedSwitch(startsEnabled);
    await control.waitFor();
    if (evidence) {
      await page.screenshot({ path: join(evidence, `untouched-${width}.png`), animations: "disabled" });
    }
    await control.focus();
    assert.equal(await readFocus(control), "switch", "the switch receives initial focus");

    const rulesUrl = new URL("/api/alerts", api).href;
    const isRulesGet = (request) => request.url() === rulesUrl && request.method() === "GET";
    let releaseRefetch;
    const refetchPending = new Promise((resolve) => { releaseRefetch = resolve; });
    await page.route(rulesUrl, async (route) => {
      if (isRulesGet(route.request())) await refetchPending;
      await route.continue();
    });

    const [response, , [pendingFocus, pendingDisabled]] = await Promise.all([
      page.waitForResponse((response) => isPatch(response.request())),
      page.waitForRequest(isRulesGet),
      (async () => {
        try {
          await Promise.all([page.waitForRequest(isPatch), page.keyboard.press("Space")]);
          await control.and(page.locator(':disabled, [aria-disabled="true"]')).waitFor();
          // On main, Chromium can briefly keep focus on the newly disabled button.
          await page.waitForFunction(() =>
            !document.activeElement?.matches("button:disabled"));
          const focus = await readFocus(control);
          const disabled = await control.getAttribute("aria-disabled");
          await page.keyboard.press("Space");
          return [focus, disabled];
        } finally {
          releasePatch();
        }
      })(),
    ]);

    const [rulesResponse, [refetchFocus, refetchDisabled]] = await Promise.all([
      page.waitForResponse((response) => isRulesGet(response.request())),
      (async () => {
        try {
          assert.equal(response.status(), 200, "the real backend accepted the PATCH");
          assert.equal((await response.json()).enabled, !startsEnabled, "the backend flipped the rule");
          await control.waitFor();
          const focus = await readFocus(control);
          const disabled = await control.getAttribute("aria-disabled");
          await page.keyboard.press("Space");
          return [focus, disabled];
        } finally {
          releaseRefetch();
        }
      })(),
    ]);
    assert.equal(rulesResponse.status(), 200, "the real backend returned the updated rules list");
    const updated = namedSwitch(!startsEnabled);
    await updated.waitFor();
    const settledFocus = await readFocus(updated);
    if (evidence) {
      await page.screenshot({ path: join(evidence, `after-${width}.png`), animations: "disabled" });
    }

    console.log(`${width}px: ${startsEnabled} → ${!startsEnabled}; HTTP ${response.status()}; PATCH count ${patches}; focus during PATCH: ${pendingFocus}, during refetch: ${refetchFocus}, settled: ${settledFocus}; aria-disabled during refetch: ${refetchDisabled}`);
    assert.equal(pendingFocus, "switch", "focus stays on the switch while the PATCH is pending");
    assert.equal(pendingDisabled, "true", "the pending switch is aria-disabled");
    assert.equal(patches, 1, "Space during the PATCH and during the rules refetch sends no duplicate PATCH");
    assert.equal(refetchFocus, "switch", "focus stays on the switch while the rules refetch is pending");
    assert.equal(refetchDisabled, "true", "the switch stays aria-disabled until the rules refetch finishes");
    assert.equal(settledFocus, "switch", "focus stays on the switch after success");
    assert.equal(await updated.isEnabled(), true, "the switch is enabled again after success");
    console.log(`${width}px PASS`);
  } finally {
    try {
      await page.close();
    } finally {
      try {
        if (rule) await request(`/api/alerts/${rule.id}`, "DELETE");
      } finally {
        if (workflow) await request(`/api/workflows/${workflow.id}`, "DELETE");
      }
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of viewports) {
    try {
      await checkViewport(browser, viewport);
    } catch (error) {
      console.error(`${viewport.width}px FAIL — ${error.message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
