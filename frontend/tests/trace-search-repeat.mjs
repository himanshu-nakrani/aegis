// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/trace-search-repeat.mjs
// Set FRONTEND_ORIGIN / API_ORIGIN to target other servers, WIDTH for the viewport.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const width = Number(process.env.WIDTH ?? 1440);

async function ingestLlmCall(model) {
  const now = BigInt(Date.now()) * 1_000_000n;
  const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  const response = await fetch(`${api}/v1/ingest/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: "trace-search-repeat" } }] },
        scopeSpans: [{
          spans: [{
            traceId: hex(32),
            spanId: hex(16),
            name: "chat",
            startTimeUnixNano: String(now),
            endTimeUnixNano: String(now + 120_000_000n),
            attributes: [
              { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
              { key: "gen_ai.request.model", value: { stringValue: model } },
            ],
          }],
        }],
      }],
    }),
  });
  assert.equal(response.status, 201, await response.text());
}
const ingest = async (model, count) => {
  for (let i = 0; i < count; i++) await ingestLlmCall(model);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const results = [];
try {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  let searchRequests = 0;
  page.on("request", (r) => {
    if (r.url().startsWith(`${api}/api/observability/spans`)) searchRequests++;
  });
  const hits = page.getByText(/^\d+ hits$/);
  const range = page.getByText(/^\d+–\d+ of \d+$/);
  const modelInput = page.getByLabel("Model", { exact: true });
  const search = modelInput
    .locator("xpath=ancestor::div[.//button[normalize-space()='Search']][1]")
    .getByRole("button", { name: "Search", exact: true });
  const settle = async () => {
    await delay(1500);
    await search.click({ trial: true });
  };
  const searchFor = async (model) => {
    await modelInput.fill(model);
    await search.click();
    await settle();
  };
  const record = async (scenario, expected) => {
    const actual = `${await hits.textContent()} · ${await range.textContent()}`;
    results.push({ scenario, expected, actual, pass: actual === expected });
  };

  await page.goto(`${frontend}/observability?view=traces`, { waitUntil: "load" });
  await modelInput.waitFor();

  // Cache-dependent cases only prove the fix while the cached page is still fresh
  // (QueryProvider staleTime is 30s); past that, main would refetch too.
  const assertCacheFresh = (since) =>
    assert(Date.now() - since < 30_000, "cached page expired before the check");

  const runId = Date.now();
  const repeatModel = `repeat-${runId}`;
  await ingest(repeatModel, 2);
  const repeatCachedAt = Date.now();
  await searchFor(repeatModel);
  await record("First search", "2 hits · 1–2 of 2");

  await ingest(repeatModel, 2);
  const before = searchRequests;
  await search.click();
  await settle();
  await record("Repeat Search, same filters, page 1", "4 hits · 1–4 of 4");
  results.at(-1).requests = searchRequests - before;
  await page.screenshot({ path: process.env.SHOT ?? `trace-search-repeat-${width}.png` });

  const otherModel = `other-${runId}`;
  await ingest(otherModel, 1);
  await searchFor(otherModel);
  await record("Changed filters", "1 hits · 1–1 of 1");

  await ingest(repeatModel, 1);
  assertCacheFresh(repeatCachedAt);
  await searchFor(repeatModel);
  await record("Back to earlier filters", "5 hits · 1–5 of 5");

  const pagedModel = `paged-${runId}`;
  await ingest(pagedModel, 51);
  const firstPageCachedAt = Date.now();
  await searchFor(pagedModel);
  await page.getByRole("button", { name: "Next page" }).click();
  await settle();
  await record("Paged to page 2", "51 hits · 51–51 of 51");
  await ingest(pagedModel, 1);
  assertCacheFresh(firstPageCachedAt);
  await search.click();
  await settle();
  await record("Repeat Search from page 2", "52 hits · 1–50 of 52");
} finally {
  await browser.close();
}
console.log(JSON.stringify({ frontend, width, results }));
assert(results.every((r) => r.pass), "trace search showed stale results");
