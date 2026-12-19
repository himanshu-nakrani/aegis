// Run against a frontend and a disposable real API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/deploy-details-reuse-published.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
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
  if (response.status !== 204) return response.json();
}

function matches(request, method, pathname) {
  return request.method() === method && new URL(request.url()).pathname === pathname;
}

async function verify(browser, viewport, publishFrom = "versions") {
  let workflow;
  let page;
  try {
    workflow = await request(workflows, "POST", {
      name: `Deploy reuse ${viewport.width} ${crypto.randomUUID().slice(0, 8)}`,
      graph_json: graph,
    });
    const publishedPath = `${workflows}/${workflow.id}/published`;
    const deployPath = `${workflows}/${workflow.id}/deploy`;
    const publishedGets = [];
    const deployGets = [];
    page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    page.setDefaultTimeout(15_000);
    page.on("request", (request) => {
      if (matches(request, "GET", publishedPath)) publishedGets.push(request);
      if (matches(request, "GET", deployPath)) deployGets.push(request);
    });
    await page.goto(`${frontend}/workflows/${workflow.id}`);
    await page.locator(".react-flow__node").first().waitFor();
    const showTools = page.getByRole("button", { name: "Show workflow tools" });
    if (await showTools.isVisible()) await showTools.click();
    const versions = page.getByRole("tablist", { name: "Workflow tools" }).getByRole("tab", { name: "Versions" });
    const [initial] = await Promise.all([
      page.waitForResponse((response) => matches(response.request(), "GET", publishedPath)),
      versions.click(),
    ]);
    assert.equal(initial.status(), 200);
    assert.equal((await initial.json()).published_version_id, null);

    const sheet = page.getByRole("dialog", { name: "Publish & Deploy" });
    async function openDeploy() {
      await page.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Deploy details…" }).click();
    }

    await openDeploy();
    await sheet.getByText("Nothing published yet", { exact: true }).waitFor();
    await page.waitForTimeout(1_000);
    const publishedResponses = await Promise.all(publishedGets.map((request) => request.response()));
    const result = {
      viewport: `${viewport.width}x${viewport.height}`,
      publishedGets: publishedGets.length,
      publishedStatuses: publishedResponses.map((response) => response?.status()).join(", "),
      deployGets: deployGets.length,
    };
    if (evidence && publishFrom === "versions") {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(evidence, `deploy-reuse-${viewport.width}.png`), animations: "disabled" });
    }

    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await sheet.waitFor({ state: "hidden" });
    async function publishAndOpenDeploy() {
      if (publishFrom === "versions") {
        await page.getByTitle(/^Publish v1 —/).click();
        await page.getByRole("tabpanel", { name: "Versions" }).getByText("published", { exact: true }).waitFor();
        await openDeploy();
        return;
      }

      let release;
      const hold = new Promise((resolve) => { release = resolve; });
      await page.route((url) => url.pathname === publishedPath, async (route) => {
        if (route.request().method() === "GET") await hold;
        await route.continue();
      });
      try {
        await Promise.all([
          page.waitForRequest((request) => matches(request, "GET", publishedPath)),
          page.locator("main header").getByRole("button", { name: "Publish", exact: true }).click(),
        ]);
        await sheet.waitFor();
        assert.equal(
          await sheet.getByText("Nothing published yet", { exact: true }).count(),
          0,
          `${viewport.width}px header publish must not show the cached unpublished state during refresh`,
        );
        await sheet.locator('[aria-busy="true"]').waitFor();
      } finally {
        release();
      }
    }
    const [descriptor] = await Promise.all([
      page.waitForResponse((response) => matches(response.request(), "GET", deployPath)),
      publishAndOpenDeploy(),
    ]);
    assert.equal(descriptor.status(), 200);
    assert.equal((await descriptor.json()).published_version_number, 1);
    await sheet.getByText("Credentials required", { exact: true }).waitFor();
    await sheet.getByRole("tab", { name: "cURL", exact: true }).waitFor();
    return { ...result, publishFrom, localPublish: "v1 descriptor and credentials shown" };
  } finally {
    try {
      await page?.close();
    } finally {
      if (workflow) await request(`${workflows}/${workflow.id}`, "DELETE");
    }
  }
}

const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    results.push(await verify(browser, viewport));
    results.push(await verify(browser, viewport, "header"));
  }
} finally {
  await browser.close();
}

console.table(results);
for (const row of results) {
  assert.equal(row.publishedGets, 1, `${row.viewport}: Deploy details must reuse Versions' publication lookup`);
  assert.equal(row.publishedStatuses, "200", `${row.viewport}: publication lookup must succeed`);
  assert.equal(row.deployGets, 0, `${row.viewport}: no descriptor lookup before publishing`);
}
