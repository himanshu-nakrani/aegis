// Run against a local frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/invalid-field-border.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const screenshotDir = process.env.SCREENSHOT_DIR;

async function withFixture(path, data, exercise) {
  const fixtures = new URL(path, api).href;
  const name = `Invalid field ${randomUUID()}`;
  let url;
  try {
    const created = await fetch(fixtures, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, ...data }),
    });
    assert.equal(created.status, 201, `create ${path} fixture`);
    url = `${fixtures}/${(await created.json()).id}`;
    await exercise(name);
  } finally {
    if (url) assert.equal((await fetch(url, { method: "DELETE" })).status, 204, `delete ${path} fixture`);
  }
}

async function invalidStyle(field) {
  return field.evaluate(async (element) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.style.transitionProperty = "none";
    element.after(probe);
    const resolveColor = (color) => {
      probe.style.color = "";
      probe.style.color = `color-mix(in srgb, ${color} 100%, transparent)`;
      return getComputedStyle(probe).color;
    };
    const result = {
      border: resolveColor(style.borderTopColor),
      destructive: resolveColor("var(--destructive)"),
      ring: resolveColor(style.getPropertyValue("--tw-ring-color")),
      destructiveRing: resolveColor("color-mix(in srgb, var(--destructive) 20%, transparent)"),
    };
    probe.remove();
    return result;
  });
}

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce", hasTouch: width === 390 });
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(30000);
    const checkColor = (label, actual, expected) => {
      const pass = actual === expected;
      console.log(`${pass ? "PASS" : "FAIL"} ${width}px ${label}: ${actual} (expected ${expected})`);
      if (!pass) process.exitCode = 1;
    };
    async function screenshot(area, name) {
      if (!screenshotDir) return;
      await page.evaluate(() => document.fonts.ready);
      await area.screenshot({ path: join(screenshotDir, `${name}-${width}.png`), animations: "disabled" });
    }
    async function keyboardFocus(field) {
      await field.press("Tab");
      await page.keyboard.press("Shift+Tab");
      assert(await field.evaluate((element) => element.matches(":focus-visible")));
    }
    async function checkInvalidField(field, label, area) {
      await field.blur();
      await page.mouse.move(0, 0);
      assert.equal(await field.getAttribute("aria-invalid"), "true", label);
      if (area) await screenshot(area, "invalid");
      const { border, destructive } = await invalidStyle(field);
      checkColor(`${label} invalid border`, border, destructive);

      await keyboardFocus(field);
      const focused = await invalidStyle(field);
      checkColor(`${label} focused invalid border`, focused.border, focused.destructive);
      checkColor(`${label} focused invalid ring`, focused.ring, focused.destructiveRing);
    }

    try {
      await withFixture("/api/knowledge", {}, async (name) => {
        await page.goto(`${frontend}/knowledge`);
        await page.getByRole("navigation", { name: "Knowledge libraries" })
          .getByRole("button", { name: new RegExp(`^${name}`) }).click();
        await page.getByRole("heading", { name, exact: true }).waitFor();
        await page.getByText("Library settings", { exact: true }).click();
        const chunkSize = page.getByRole("spinbutton", { name: "Chunk size", exact: true });
        const controls = chunkSize.locator("../..");
        assert.notEqual(await chunkSize.getAttribute("aria-invalid"), "true");
        await page.mouse.move(0, 0);
        await screenshot(controls, "valid");
        await keyboardFocus(chunkSize);
        await screenshot(controls, "valid-focused");

        await chunkSize.fill("10");
        await page.getByText("Enter a whole number from 200 to 4000.", { exact: true }).waitFor();
        assert(await page.getByRole("button", { name: "Save settings", exact: true }).isDisabled());
        await checkInvalidField(chunkSize, "Chunk size", controls);
      });

      await withFixture("/api/prompts", { template: "Summarize the conversation." }, async (name) => {
        await page.goto(`${frontend}/prompts`);
        await page.getByRole("complementary", { name: "Registry" })
          .getByRole("button", { name: new RegExp(`^${name}`) }).click();
        const template = page.locator("#prompt-editor").getByRole("textbox", { name: "Template", exact: true });
        await template.fill("");
        await page.getByText("Enter a template before publishing.", { exact: true }).waitFor();
        await checkInvalidField(template, "Prompt template");
      });
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
