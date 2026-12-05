// With the production frontend and a disposable local API running without model credentials:
// npm install --prefix "$HOME/.cache/aegis-playwright" playwright-core
// ln -s "$HOME/.cache/aegis-playwright/node_modules/playwright-core" node_modules/playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/playground-recent-run.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const fixture = randomUUID();
const templates = Array.from({ length: 10 }, (_, i) =>
  `Summarize the support request (comparison ${i + 1}) — ${fixture}`
);

async function request(path, payload) {
  const response = await fetch(`${api}/api/playground${path}`, payload && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}

const saved = [];
for (const template of templates) {
  saved.push(await request("/run", {
    template,
    models: [
      { provider: "google", model: "gemini-2.5-flash" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
  }));
}
const savedIds = new Set(saved.map((run) => run.id));
const recentFixtures = (await request("/runs")).filter((run) => savedIds.has(run.id));
assert.equal(recentFixtures.length, templates.length, "All new fixtures are in recent history");
const [otherTemplate, pickedTemplate] = recentFixtures.slice(-2).map((run) => run.rendered_template);

function inViewport(heading) {
  const { left, right, top, bottom } = heading.getBoundingClientRect();
  return top >= 0 && bottom <= window.innerHeight &&
    heading.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const failures = [];
const pages = [];
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    await page.clock.setFixedTime(new Date(Math.max(...saved.map((run) => Date.parse(run.created_at))) + 60_000));
    await page.goto(`${frontend}/playground`);
    const recentRuns = page.getByRole("region", { name: "Recent runs" });
    const outputs = page.getByRole("region", { name: "Outputs" });
    const heading = outputs.getByRole("heading", { name: "Outputs" });
    const picked = recentRuns.getByRole("button").filter({ hasText: pickedTemplate });
    await picked.waitFor();
    if (evidence) await page.screenshot({ path: `${evidence}/initial-${viewport.width}.png` });

    await picked.evaluate((row) => row.scrollIntoView({ block: "center", behavior: "instant" }));
    assert.equal(await heading.evaluate(inViewport), false, "Outputs start out of view");
    await picked.click();
    await outputs.getByText(pickedTemplate, { exact: true }).waitFor({ state: "attached" });
    const visible = await heading.evaluate(inViewport);
    const active = await page.evaluate(() => {
      const element = document.activeElement;
      return element.id || element.tagName.toLowerCase();
    });
    const pressed = await picked.getAttribute("aria-pressed");
    const result = `${viewport.width}px: Outputs in viewport=${visible}, activeElement=${active}, row aria-pressed=${pressed}`;
    console.log(result);
    if (evidence) await page.screenshot({ path: `${evidence}/picked-${viewport.width}.png` });

    if (!visible || active !== "playground-outputs-heading" || pressed !== "true") {
      failures.push(result);
    } else {
      await page.mouse.move(0, 0);
      assert.equal(await picked.evaluate((row) => getComputedStyle(row).borderLeftColor ===
        getComputedStyle(row).color && getComputedStyle(row).borderLeftWidth === "2px"), true);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const other = recentRuns.getByRole("button").filter({ hasText: otherTemplate });
      await other.evaluate((row) => {
        row.scrollIntoView({ block: "center", behavior: "instant" });
        row.focus({ preventScroll: true });
      });
      assert.equal(await heading.evaluate(inViewport), false, "Outputs start out of view for keyboard selection");
      const scrollPositions = await page.evaluateHandle(() => {
        const positions = new Set([window.scrollY]);
        window.addEventListener("scroll", () => positions.add(window.scrollY), { passive: true });
        return positions;
      });
      await other.press("Enter");
      const headingHandle = await heading.elementHandle();
      await page.waitForFunction(inViewport, headingHandle);
      assert(await scrollPositions.evaluate((positions) => positions.size >= 3),
        "Scrolling without reduced motion moves through intermediate positions");
      assert.equal(await heading.evaluate((target) => document.activeElement === target), true);
      assert.equal(await picked.getAttribute("aria-pressed"), "false");
      assert.equal(await other.getAttribute("aria-pressed"), "true");
      pages.push({ page, recentRuns, outputs });
    }
  }
  for (const { page, recentRuns, outputs } of pages) {
    await page.getByLabel("Template", { exact: true }).fill("Start a fresh comparison");
    const run = page.waitForResponse((res) => res.url().endsWith("/api/playground/run") &&
      res.request().method() === "POST");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    assert((await run).ok(), "Fresh comparison request succeeded");
    await outputs.getByText("Start a fresh comparison", { exact: true }).waitFor({ state: "attached" });
    assert.equal(await recentRuns.locator('[aria-pressed="true"]').count(), 0);
  }
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
