// Start production frontends and a disposable, unauthenticated local API.
// Install playwright-core and run: CHROME_BIN="$(command -v google-chrome)" node tests/workflow-tool-tabs.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const builds = [
  ["main", process.env.MAIN_ORIGIN ?? "http://localhost:3001"],
  ["fix", process.env.FRONTEND_ORIGIN ?? "http://localhost:3000"],
].filter(([name]) => !process.env.BUILD || name === process.env.BUILD);
const samples = Number(process.env.SAMPLES ?? 5);
const screenshots = process.env.SCREENSHOT_DIR;
if (screenshots) await mkdir(screenshots, { recursive: true });
assert(builds.length > 0 && Number.isInteger(samples) && samples > 0);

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

const node = (id, x, data) => ({ id, type: "baseNode", position: { x, y: 100 }, data });
const workflow = await request("/api/workflows", "POST", {
  name: "Workflow tools benchmark",
  graph_json: {
    nodes: [
      node("start", 100, { nodeType: "trigger", triggerType: "manual", label: "Start" }),
      node("eval", 400, { nodeType: "evaluation", evalType: "regex", evalPattern: "^match$", label: "Regex Eval" }),
      node("end", 700, { nodeType: "end", label: "End" }),
    ],
    edges: [
      { id: "start-eval", source: "start", target: "eval" },
      { id: "eval-end", source: "eval", target: "end" },
    ],
  },
});
const workflowPath = `/api/workflows/${workflow.id}`;
const urls = Object.fromEntries(["knowledge", "memory", "quality", "published", "versions", "eval-history"]
  .map(name => [name, workflowPath + "/" + name]));
for (const name of ["datasets", "experiments"]) urls[name] = `/api/${name}?workflow_id=${workflow.id}`;

const endpoints = {
  Nodes: [],
  Data: ["knowledge", "memory"],
  Quality: ["quality", "datasets", "experiments", "versions"],
  Versions: ["published", "versions"],
  Compare: ["eval-history"],
};
const hidden = Object.keys(urls).sort();
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1);

async function clickAndMark(locator) {
  // Radix activates tabs on mousedown. Capture the input event in the page,
  // excluding Playwright's locator/actionability wait from the measurement.
  await locator.evaluate(element => {
    element.addEventListener("mousedown", () => performance.mark("tools-open"), { once: true, capture: true });
  });
  await locator.click();
}

async function waitForPanel(page, panelId, tab) {
  // Sample readiness in the page on animation frames rather than timing
  // Playwright's backoff intervals while it waits for a locator to appear.
  const time = await page.waitForFunction(({ panelId, tab }) => {
    const panel = panelId ? document.getElementById(panelId) : document.querySelector('[role="tabpanel"]:not([hidden])');
    if (!panel || panel.hidden) return false;
    const text = panel.textContent;
    const ready = {
      Nodes: () => panel.querySelector('[aria-label="Search nodes"]'),
      Data: () => text.includes("No knowledge documents") && text.includes("No persisted memory"),
      Quality: () => panel.querySelector('[aria-label="Dataset"]')?.textContent.includes("Benchmark examples") &&
        text.includes("No experiments yet"),
      Versions: () => [...panel.querySelectorAll("button div")].some(div => div.textContent === "current"),
      Compare: () => [...panel.querySelectorAll("button:not(:disabled)")].some(button => button.textContent.trim() === "Compare"),
    };
    return ready[tab]() && performance.now();
  }, { panelId, tab });
  return time.jsonValue();
}

async function sample(browser, build, origin, width, tab, reducedMotion = "no-preference", evidence = false) {
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 }, reducedMotion });
  page.setDefaultTimeout(10_000);
  const requests = [];
  const statuses = new Map();
  page.on("request", request => {
    if (request.url().startsWith(api + "/api/") && request.method() === "GET") requests.push(request.url().slice(api.length));
  });
  page.on("response", response => {
    if (response.url().startsWith(api + "/api/") && response.request().method() === "GET") {
      statuses.set(response.url().slice(api.length), response.status());
    }
  });
  const seen = () => hidden.filter(name => requests.includes(urls[name]));
  const selectTab = name => page.getByRole("tab", { name, exact: true });
  const panel = name => page.getByRole("tabpanel", { name, exact: true });
  try {
    await page.goto(`${origin}/workflows/${workflow.id}`, { waitUntil: "commit" });
    if (width === 390) {
      const show = page.getByRole("button", { name: "Show workflow tools", exact: true });
      await show.waitFor();
      await page.waitForLoadState("networkidle");
      assert.deepEqual(seen(), [], `${build}: hidden requests fired before tools opened`);
      if (tab === "Nodes") await clickAndMark(show);
      else await show.click();
    }
    const elapsed = (readyAt, paths = []) => page.evaluate(({ readyAt, paths }) => {
      const start = performance.getEntriesByName("tools-open", "mark")[0]?.startTime ?? 0;
      const responseEnds = paths.flatMap(path => performance.getEntriesByName(path, "resource").map(entry => entry.responseEnd));
      return Math.max(readyAt, ...responseEnds) - start;
    }, { readyAt, paths });
    const nodesMs = await elapsed(await waitForPanel(page, null, "Nodes"));
    // On mobile, the navigation may already be idle before opening the tools.
    // Give dynamically imported panels time to start requests in either build.
    await delay(500);
    await page.waitForLoadState("networkidle");
    assert.deepEqual(seen(), build === "main" ? hidden : [], `${build}: GETs with Nodes selected`);
    const nodesGets = requests.length;
    const hiddenGets = requests.filter(path => Object.values(urls).includes(path)).length;
    for (const name of seen()) assert.equal(statuses.get(urls[name]), 200, name);
    if (tab === "Nodes") {
      if (evidence && screenshots) await page.screenshot({ path: join(screenshots, `nodes-${build}-${width}.png`), animations: "disabled" });
      return { ms: nodesMs, nodesGets, hiddenGets };
    }

    const responses = build === "fix" ? endpoints[tab].map(name =>
      page.waitForResponse(response => response.url() === api + urls[name] && response.request().method() === "GET")) : [];
    const trigger = selectTab(tab);
    const panelId = await trigger.getAttribute("aria-controls");
    await clickAndMark(trigger);
    const active = panel(tab);
    const [readyAt] = await Promise.all([waitForPanel(page, panelId, tab), ...responses.map(async pending => {
      const response = await pending;
      assert.equal(response.status(), 200, response.url());
      assert.equal(await response.finished(), null, response.url());
    })]);
    const ms = await elapsed(readyAt, endpoints[tab].map(name => api + urls[name]));
    await page.waitForLoadState("networkidle");
    if (build === "fix") assert.deepEqual(seen(), [...endpoints[tab]].sort(), `${tab}: wrong panels fetched`);

    if (tab === "Data") {
      await active.getByText("Add documents", { exact: true }).click();
      const input = active.getByRole("textbox", { name: "Title", exact: true });
      await input.fill("Keep this unsaved draft");
      await selectTab("Nodes").click();
      assert(!await input.isVisible(), "Inactive panel is still visible");
      await selectTab("Data").click();
      assert.equal(await input.inputValue(), "Keep this unsaved draft");
      assert.equal(requests.filter(path => path === urls.knowledge).length, 1, "Data remounted");
    }
    return { ms, nodesGets, hiddenGets };
  } finally {
    await page.close();
  }
}

let browser;
try {
  await request("/api/datasets", "POST", { workflow_id: workflow.id, name: "Benchmark examples" });
  for (const input_text of ["match", "different"]) {
    const { id } = await request("/api/runs", "POST", { workflow_id: workflow.id, input_text });
    for (let attempt = 0; attempt < 40; attempt++) {
      const { status } = await request(`/api/runs/${id}`);
      if (status === "completed") break;
      assert(["pending", "running"].includes(status), `Fixture run ${id} ended as ${status}`);
      await delay(250);
    }
  }
  assert.equal((await request(workflowPath + "/eval-history")).length, 2, "Expected two real evaluated runs");
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  for (const width of [1440, 390]) {
    for (const tab of Object.keys(endpoints)) {
      const results = Object.fromEntries(builds.map(([name]) => [name, []]));
      for (let i = 0; i < samples; i++) {
        for (const [name, origin] of i % 2 ? [...builds].reverse() : builds) {
          results[name].push(await sample(browser, name, origin, width, tab, "no-preference", i === 0));
        }
      }
      for (const [name, rows] of Object.entries(results)) {
        const counts = tab === "Nodes" ? `; Nodes GETs total=${rows.map(r => r.nodesGets)} hidden=${rows.map(r => r.hiddenGets)}` : "";
        console.log(`${width}px ${name} ${tab}: ${median(rows.map(r => r.ms))} ms (n=${samples})${counts}`);
      }
    }
    for (const [name, origin] of builds.filter(([build]) => build === "fix")) {
      await sample(browser, name, origin, width, "Data", "reduce");
      console.log(`${width}px fix: reduced-motion Data stays hidden and retains draft on return`);
    }
  }
} finally {
  await browser?.close();
  await request(workflowPath, "DELETE");
}
