// With the production frontend and a disposable local API running:
// npm install --no-save --package-lock=false playwright-core
// CHROME_BIN="$(command -v google-chrome)" node tests/credentials-count-title.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const evidence = process.env.EVIDENCE_DIR;
const failures = [];

async function request(path = "", options) {
  const response = await fetch(`${api}/api/credentials${path}`, options);
  assert(response.ok, `${options?.method ?? "GET"} ${path}: HTTP ${response.status}`);
  return response;
}

const credentials = await (await request()).json();
assert(credentials.every(({ type }) => type === "mcp"), "Use an API with no saved provider or integration credentials");
const existingNames = new Set(credentials.map(({ name }) => name));
let credentialName = "Notifications";
for (let suffix = 2; existingNames.has(credentialName); suffix++) {
  credentialName = `Notifications ${suffix}`;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
let credential;
try {
  for (const count of [0, 1]) {
    if (count) {
      credential = await (await request("", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: credentialName, type: "slack", config: {} }),
      })).json();
    }
    const now = new Date();
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390, reducedMotion: "reduce" });
      await page.clock.setFixedTime(now);
      await page.goto(`${frontend}/credentials`);
      const heading = page.getByRole("heading", { name: /^Saved credentials/ });
      const card = heading.locator("xpath=ancestor::section");
      await card.getByText(count ? credentialName : "No credentials yet", { exact: true }).waitFor();
      const addButton = card.getByRole("button", { name: "Add credential", exact: true });
      const title = (await heading.innerText()).replace(/\s+/g, " ").trim();
      const actions = (await addButton.locator("..").innerText()).replace(/\s+/g, " ").trim();
      const pass = title === `Saved credentials · ${count}` && actions === "Add credential";
      const result = `${viewport.width}px, ${count} saved: ${pass ? "PASS" : "FAIL"} — heading=${JSON.stringify(title)}, actions=${JSON.stringify(actions)}`;
      console.log(result);
      if (!pass) failures.push(result);
      if (evidence) {
        await page.screenshot({ path: `${evidence}/${count}-${viewport.width}.png`, animations: "disabled" });
      }
      await addButton.click();
      await page.getByRole("heading", { name: "New credential", exact: true }).waitFor();
      await page.close();
    }
  }
} finally {
  await browser.close();
  if (credential) await request(`/${credential.id}`, { method: "DELETE" });
}
assert.equal(failures.length, 0, failures.join("\n"));
