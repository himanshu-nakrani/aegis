// Run against a production frontend and a disposable local API:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/credentials-delete-long-name.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const credentialsUrl = new URL("/api/credentials", process.env.API_ORIGIN ?? "http://localhost:8000");
const screenshotDir = process.env.SCREENSHOT_DIR;
const longName = "RegionalSupportOperationsTriageModelCredential".repeat(2);

if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let credentialUrl;
try {
  const listed = await fetch(credentialsUrl);
  assert.equal(listed.status, 200, "list existing credentials");
  const existing = await listed.json();
  const name = existing.some((credential) => credential.name === longName)
    ? longName + randomUUID().slice(0, 8)
    : longName;
  const title = `Delete credential “${name}”?`;
  const created = await fetch(credentialsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, type: "openai", config: { api_key: "fixture-only" } }),
  });
  assert.equal(created.status, 200, "create the credential fixture");
  const { id } = await created.json();
  credentialUrl = `${credentialsUrl.href}/${id}`;
  const now = new Date();

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "no-preference" });
    page.setDefaultTimeout(10000);
    try {
      await page.clock.setFixedTime(now);
      await page.goto(`${frontend}/credentials`);
      const opener = page.getByRole("button", { name: `Delete credential ${name}`, exact: true });
      const shot = async (state) => {
        if (!screenshotDir) return;
        await page.evaluate(() => document.fonts.ready);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: join(screenshotDir, `${state}-${width}.png`), animations: "disabled" });
      };
      await opener.waitFor();
      await shot("list");
      await opener.click();

      const dialog = page.getByRole("dialog");
      const heading = dialog.getByRole("heading");
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      const confirm = dialog.getByRole("button", { name: /^Delete credential\b/ });
      await dialog.waitFor();
      await dialog.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      await shot("dialog");
      assert(await cancel.isVisible(), "Cancel is not visible");
      assert(await confirm.isVisible(), "Delete is not visible");

      const { scrollWidth, clientWidth, dialogFits, cancelFits, confirmFits, titleFits } =
        await dialog.evaluate((element, labels) => {
          const bounds = element.getBoundingClientRect();
          const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
          const inside = (box, area) => box.left >= area.left - 1 && box.right <= area.right + 1 &&
            box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
          const fits = (box) => inside(box, bounds) && inside(box, viewport);
          const buttons = [...element.querySelectorAll("button")];
          const buttonFits = (label) => {
            const button = buttons.find((item) => item.textContent === label);
            return fits(button.getBoundingClientRect()) && button.scrollWidth <= button.clientWidth;
          };
          const titleRange = document.createRange();
          titleRange.selectNodeContents(element.querySelector("h2"));
          const titleLines = [...titleRange.getClientRects()];
          return {
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
            dialogFits: inside(bounds, viewport),
            cancelFits: buttonFits(labels.cancel),
            confirmFits: buttonFits(labels.confirm),
            titleFits: titleLines.length > 0 && titleLines.every(fits),
          };
        }, { cancel: await cancel.textContent(), confirm: await confirm.textContent() });
      const metrics = `scrollWidth=${scrollWidth}, clientWidth=${clientWidth}, Cancel fits=${cancelFits}, Delete fits=${confirmFits}`;
      assert(dialogFits && scrollWidth <= clientWidth && cancelFits && confirmFits, `dialog or actions are clipped (${metrics})`);
      assert.equal(await heading.textContent(), title, "dialog title identifies the credential");
      assert(titleFits, "the full credential name is clipped");
      assert.equal(await confirm.textContent(), "Delete credential");
      await dialog.evaluate((element) => {
        const observer = new MutationObserver(() => {
          if (element.getAttribute("data-state") !== "closed") return;
          window.credentialTitleWhileClosing = element.isConnected ? element.querySelector("h2").textContent : null;
          observer.disconnect();
        });
        observer.observe(element, { attributes: true, attributeFilter: ["data-state"] });
      });
      await cancel.click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => window.credentialTitleWhileClosing), title, "the title changes during the exit animation");
      await opener.waitFor();
      console.log(`PASS ${width}px: full name and both actions visible (${metrics}); title preserved on Cancel`);
    } catch (error) {
      console.error(`FAIL ${width}px: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  try {
    if (credentialUrl) assert((await fetch(credentialUrl, { method: "DELETE" })).ok, "delete the credential fixture");
  } finally {
    await browser.close();
  }
}
