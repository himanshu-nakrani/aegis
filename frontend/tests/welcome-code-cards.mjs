// With the production frontend and a local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/welcome-code-cards.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const viewports = [{ width: 390, height: 844 }, { width: 1440, height: 900 }];
const cards = [
  { section: "ship", copyLabel: "Copy invoke.sh" },
  { section: "start", copyLabel: "Copy setup commands" },
];

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const failures = [];
try {
  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    try {
      const response = await page.goto(`${frontend}/welcome`);
      assert(response?.ok(), "Welcome page loads");
      const databaseOk = await page.evaluate(async (origin) => {
        const health = await fetch(`${origin}/health`);
        return health.ok && (await health.json()).database_ok === true;
      }, api);
      assert(databaseOk, "Real API is healthy and reachable from the frontend origin");
      await page.evaluate(() => document.fonts.ready);

      for (const { section, copyLabel } of cards) {
        const area = page.locator(`#${section}`);
        const pre = area.locator("pre");
        const copy = area.getByRole("button", { name: copyLabel, exact: true });
        const card = area.locator("div").filter({
          has: page.locator("pre"),
        }).filter({
          has: page.getByRole("button", { name: copyLabel, exact: true }),
        }).last();
        await pre.scrollIntoViewIfNeeded();
        await card.evaluate(async (el) => {
          await document.fonts.ready;
          window.scrollTo({
            left: 0,
            top: window.scrollY + el.getBoundingClientRect().top - 136,
            behavior: "instant",
          });
        });
        const { right, pageWidth } = await card.evaluate((el) => ({
          right: el.getBoundingClientRect().right,
          pageWidth: document.documentElement.scrollWidth,
        }));
        const copyRight = await copy.evaluate((el) => el.getBoundingClientRect().right);
        const { scrollWidth, clientWidth, scrollLeft } = await pre.evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
          const result = {
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            scrollLeft: el.scrollLeft,
          };
          el.scrollLeft = 0;
          return result;
        });
        const fits = right <= viewport.width && copyRight <= viewport.width && pageWidth <= viewport.width;
        const scrolls = scrollWidth > clientWidth && scrollLeft > 0;
        const pass = fits && (viewport.width !== 390 || scrolls);
        const result = `${viewport.width}px ${section}: ${pass ? "PASS" : "FAIL"} — card right=${Math.round(right)}, copy right=${Math.round(copyRight)}, document width=${pageWidth}, pre scroll/client=${scrollWidth}/${clientWidth}, pre scroll left=${scrollLeft}`;
        console.log(result);
        if (!pass) failures.push(result);
        if (evidence) {
          await page.screenshot({
            path: `${evidence}/${section}-${viewport.width}.png`,
            animations: "disabled",
          });
        }
      }
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
assert.equal(failures.length, 0, failures.join("\n"));
