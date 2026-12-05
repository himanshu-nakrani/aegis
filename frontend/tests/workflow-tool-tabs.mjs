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
const motions = process.env.MOTION ? [process.env.MOTION] : ["no-preference", "reduce"];
const inputs = process.env.INPUT ? [process.env.INPUT] : ["pointer", "keyboard"];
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
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return ((sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2).toFixed(1);
};

async function markActivation(locator, event) {
  await locator.evaluate((element, event) => {
    element.addEventListener(event, () => performance.mark("tools-open"), { once: true, capture: true });
  }, event);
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

async function sample(browser, build, origin, width, tab, reducedMotion, inputMethod, evidence) {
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
      if (tab === "Nodes") await markActivation(show, inputMethod === "keyboard" ? "keydown" : "mousedown");
      if (inputMethod === "keyboard") await show.press("Enter");
      else await show.click();
    }
    const elapsed = (readyAt, paths = []) => page.evaluate(({ readyAt, paths, tab, width }) => {
      const mark = performance.getEntriesByName("tools-open", "mark")[0];
      if (!mark && (tab !== "Nodes" || width === 390)) throw new Error("Missing tab activation mark");
      const responseEnds = paths.flatMap(path => performance.getEntriesByName(path, "resource").map(entry => entry.responseEnd));
      return Math.max(readyAt, ...responseEnds) - (mark?.startTime ?? 0);
    }, { readyAt, paths, tab, width });
    const nodesReadyAt = await waitForPanel(page, null, "Nodes");
    // The baseline's Quality panel starts its experiment requests only after
    // its own fetch. Don't activate another tab while the baseline is still warming.
    if (build === "main") {
      await page.waitForFunction(paths => paths.every(path => performance.getEntriesByName(path, "resource").length),
        Object.values(urls).map(path => api + path));
    }
    // On mobile, the navigation may have been idle before opening the tools.
    await delay(500);
    await page.waitForLoadState("networkidle");
    assert.deepEqual(seen(), build === "main" ? hidden : [], `${build}: GETs with Nodes selected`);
    const nodesGets = requests.length;
    const hiddenGets = requests.filter(path => Object.values(urls).includes(path)).length;
    for (const name of seen()) assert.equal(statuses.get(urls[name]), 200, name);
    if (tab === "Nodes") {
      if (evidence && screenshots) await page.screenshot({ path: join(screenshots, `nodes-${build}-${width}.png`), animations: "disabled" });
      return { ms: await elapsed(nodesReadyAt), nodesGets, hiddenGets };
    }

    const trigger = selectTab(tab);
    const panelId = await trigger.getAttribute("aria-controls");
    let previousTab = "Nodes";
    if (inputMethod === "keyboard" && (tab === "Quality" || tab === "Versions")) {
      previousTab = tab === "Quality" ? "Data" : "Compare";
      const previousId = await selectTab(previousTab).getAttribute("aria-controls");
      await selectTab("Nodes").press(tab === "Quality" ? "ArrowRight" : "End");
      await waitForPanel(page, previousId, previousTab);
    }
    if (inputMethod === "pointer") {
      await trigger.hover();
      await delay(120);
      if (build === "fix") assert.deepEqual(seen(), [], `${tab}: hovering fetched data before opening`);
    }
    const responses = build === "fix" ? endpoints[tab].map(name =>
      page.waitForResponse(response => response.url() === api + urls[name] && response.request().method() === "GET")) : [];
    // Radix activates on mousedown or on focus after the navigation key.
    await markActivation(trigger, inputMethod === "keyboard" ? "focus" : "mousedown");
    if (inputMethod === "keyboard") {
      const key = tab === "Compare" ? "End" : tab === "Versions" ? "ArrowLeft" : "ArrowRight";
      await selectTab(previousTab).press(key);
    } else {
      await trigger.click();
    }
    const active = panel(tab);
    const [readyAt] = await Promise.all([waitForPanel(page, panelId, tab), ...responses.map(async pending => {
      const response = await pending;
      assert.equal(response.status(), 200, response.url());
      assert.equal(await response.finished(), null, response.url());
    })]);
    const ms = await elapsed(readyAt, endpoints[tab].map(name => api + urls[name]));
    if (process.env.TRACE) {
      const trace = await page.evaluate(({ panelId, readyAt, api }) => {
        const start = performance.getEntriesByName("tools-open", "mark")[0].startTime;
        const resources = performance.getEntriesByType("resource")
          .filter(entry => entry.startTime >= start && (entry.name.startsWith(api + "/api/") || entry.name.includes("/_next/static/chunks/")))
          .map(entry => ({
            name: entry.name.replace(api, "").split("/_next/static/chunks/").at(-1),
            start: Math.round(entry.startTime - start),
            end: Math.round(entry.responseEnd - start),
          }));
        const content = document.getElementById(panelId).firstElementChild;
        return { ready: Math.round(readyAt - start), opacity: getComputedStyle(content).opacity, resources };
      }, { panelId, readyAt, api });
      console.log(`${width}px ${build} ${tab} trace: ${JSON.stringify(trace)}`);
    }
    if (build === "fix") assert.deepEqual(seen(), [...endpoints[tab], ...endpoints[previousTab]].sort(), `${tab}: wrong panels fetched`);

    if (tab === "Data") {
      await active.getByText("Add documents", { exact: true }).click();
      const input = active.getByRole("textbox", { name: "Title", exact: true });
      await input.fill("Keep this unsaved draft");
      if (inputMethod === "keyboard") await selectTab("Data").press("ArrowLeft");
      else await selectTab("Nodes").click();
      await panel("Nodes").waitFor();
      assert(!await input.isVisible(), "Inactive panel is still visible");
      if (inputMethod === "keyboard") await selectTab("Nodes").press("ArrowRight");
      else await selectTab("Data").click();
      await input.waitFor({ state: "visible" });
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
  for (const motion of motions) {
    for (const input of inputs) {
      for (const width of [1440, 390]) {
        for (const tab of Object.keys(endpoints)) {
          const results = Object.fromEntries(builds.map(([name]) => [name, []]));
          for (let i = 0; i < samples; i++) {
            for (const [name, origin] of i % 2 ? [...builds].reverse() : builds) {
              results[name].push(await sample(browser, name, origin, width, tab, motion, input,
                motion === "no-preference" && input === "pointer" && i === 0));
            }
          }
          for (const [name, rows] of Object.entries(results)) {
            const counts = tab === "Nodes" ? `; Nodes GETs total=${rows.map(r => r.nodesGets)} hidden=${rows.map(r => r.hiddenGets)}` : "";
            console.log(`${motion}/${input} ${width}px ${name} ${tab}: ${median(rows.map(r => r.ms))} ms (n=${samples})${counts}`);
          }
        }
      }
    }
  }
} finally {
  await browser?.close();
  await request(workflowPath, "DELETE");
}
