// With a production frontend and a disposable local API running:
// Install playwright-core separately and link it into frontend/node_modules.
// CHROME_BIN="$(command -v google-chrome)" node tests/saved-policy-delete-focus.mjs
// FRONTEND_ORIGIN and API_ORIGIN default to localhost:3000 and localhost:8000.
// Set SCREENSHOT_PREFIX to capture the tested states.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, errors } from "playwright-core";

const frontend = process.env.FRONTEND_ORIGIN ?? "http://localhost:3000";
const api = process.env.API_ORIGIN ?? "http://localhost:8000";
const policiesUrl = `${api}/api/guardrail-policies`;
const failureMessage = "Policy service temporarily unavailable";

async function listPolicies() {
  const response = await fetch(policiesUrl);
  assert.equal(response.status, 200);
  return response.json();
}

async function createPolicy(name) {
  const response = await fetch(policiesUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, rules_json: { guardrail_type: "rules", mode: "output" } }),
  });
  assert.equal(response.status, 201);
  return response.json();
}

function readFocus(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    return el.getAttribute("aria-label") || el.textContent.trim().slice(0, 80) || el.tagName;
  });
}

async function expectFocus(locator, page, expected) {
  try {
    await locator.and(page.locator(":focus")).waitFor({ timeout: 1000 });
  } catch {
    const actual = await page.evaluate(() =>
      document.activeElement === document.body ? "BODY" : document.activeElement.outerHTML
    );
    assert.fail(`expected focus on ${expected}, got ${actual}`);
  }
}

async function run(browser, width, height) {
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: width === 390,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  const fixtures = [];
  const suffix = randomUUID().slice(0, 8);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "Delete policy?" });
  const savePolicy = button("Save policy");
  const shot = async (state) => {
    if (!process.env.SCREENSHOT_PREFIX) return;
    await page.screenshot({
      path: `${process.env.SCREENSHOT_PREFIX}-${state}-${width}.png`,
      animations: "disabled",
    });
  };
  const check = async (name, scenario) => {
    try {
      const result = await scenario();
      console.log(`${width}px PASS: ${name} — ${result}`);
    } catch (error) {
      console.error(`${width}px FAIL: ${name} — ${error.message}`);
      process.exitCode = 1;
    }
  };
  const openDelete = async (policy) => {
    const opener = button(`Delete policy ${policy.name}`);
    await opener.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    return opener;
  };
  const confirm = async (policy, status, pressEnter) => {
    const confirmLabel = `Delete '${policy.name}'`;
    const [response] = await Promise.all([
      page.waitForResponse((result) =>
        result.url() === `${policiesUrl}/${policy.id}` && result.request().method() === "DELETE"
      ),
      pressEnter
        ? page.keyboard.press("Enter")
        : dialog.getByRole("button", { name: confirmLabel, exact: true }).press("Enter"),
    ]);
    assert.equal(response.status(), status, "DELETE response status");
  };
  const expectRemoved = async (policy) => {
    await dialog.waitFor({ state: "hidden" });
    await button(`Delete policy ${policy.name}`).waitFor({ state: "detached" });
    assert(!(await listPolicies()).some(({ id }) => id === policy.id), "policy removed from API");
  };

  try {
    const retryPolicy = await createPolicy(`Retry policy ${suffix}`);
    fixtures.push(retryPolicy);
    const policy = await createPolicy(`Focus policy ${suffix}`);
    fixtures.push(policy);
    await page.goto(`${frontend}/guardrails`);
    await button(`Delete policy ${policy.name}`).waitFor();
    await shot("untouched");

    for (const dismiss of ["Escape", "Cancel"]) {
      await check(dismiss, async () => {
        const opener = await openDelete(policy);
        if (dismiss === "Escape") {
          await page.keyboard.press("Escape");
        } else {
          await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
        }
        await dialog.waitFor({ state: "hidden" });
        try {
          await expectFocus(opener, page, "the delete opener");
        } finally {
          await shot(dismiss.toLowerCase());
        }
        return readFocus(page);
      });
    }

    await check("successful delete", async () => {
      await openDelete(policy);
      await confirm(policy, 204);
      await expectRemoved(policy);
      try {
        await expectFocus(savePolicy, page, "Save policy");
      } finally {
        await shot("success");
      }
      return readFocus(page);
    });

    await check("failed delete and retry", async () => {
      const url = `${policiesUrl}/${retryPolicy.id}`;
      const isDelete = (request) => request.url() === url && request.method() === "DELETE";
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      await page.route(url, async (route) => {
        if (!isDelete(route.request())) return route.continue();
        await held;
        return route.fulfill({
          status: 503,
          headers: { "Access-Control-Allow-Origin": frontend },
          json: { detail: failureMessage },
        });
      });
      await openDelete(retryPolicy);
      const firstRequest = page.waitForRequest(isDelete);
      const firstDelete = confirm(retryPolicy, 503);
      try {
        await check("pending delete blocks duplicate Enter", async () => {
          await firstRequest;
          const pendingButton = dialog.getByRole("button", { name: "Deleting policy…", exact: true });
          await pendingButton.waitFor();
          const secondRequest = page.waitForRequest(isDelete, { timeout: 500 }).then(
            () => true,
            (error) => {
              if (error instanceof errors.TimeoutError) return false;
              throw error;
            }
          );
          await page.keyboard.press("Enter");
          assert.equal(await secondRequest, false, "second Enter sent a duplicate DELETE while the first was pending");
          assert.equal(await pendingButton.getAttribute("aria-disabled"), "true", "pending confirm is aria-disabled");
          await expectFocus(pendingButton, page, "the pending confirm button");
          return "one DELETE; focus stays on the aria-disabled confirm button";
        });
      } finally {
        release();
        await firstDelete;
      }
      await page.getByText(failureMessage, { exact: true }).waitFor();
      const openDialog = dialog.and(page.locator('[data-state="open"]'));
      const retryButton = openDialog.getByRole("button", { name: `Delete '${retryPolicy.name}'`, exact: true });
      try {
        assert(await openDialog.isVisible(), "dialog closed after DELETE 503");
        assert((await listPolicies()).some(({ id }) => id === retryPolicy.id), "failed DELETE preserves policy");
        await expectFocus(retryButton, page, "the enabled retry button");
      } finally {
        await shot("error");
      }
      const errorFocus = await readFocus(page);
      await page.unroute(url);
      await confirm(retryPolicy, 204, true);
      await expectRemoved(retryPolicy);
      await expectFocus(savePolicy, page, "Save policy");
      return `503 → focus on ${errorFocus} → retry 204 → ${await readFocus(page)}`;
    });
  } finally {
    try {
      await page.close();
    } finally {
      await Promise.all(fixtures.map(async ({ id }) => {
        const response = await fetch(`${policiesUrl}/${id}`, { method: "DELETE" });
        assert([204, 404].includes(response.status), `fixture cleanup: ${response.status}`);
      }));
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    try {
      await run(browser, width, height);
    } catch (error) {
      console.error(`${width}px ERROR:`, error);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
