import { chromium } from "@playwright/test";

// Live polling can keep the network busy. Wait for the selected fixture's
// sidebar control to become actionable, not for all requests to stop.
export async function openFixtureRun(page, origin, runId) {
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.locator(`[data-run-id="${runId}"]`).click();
}

export function browserLaunchOptions(extra = {}) {
  return {
    channel: process.env.PI_N_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : "chromium"),
    headless: true,
    ...extra,
  };
}

/**
 * Reuses the shared Playwright browser server started by `scripts/run-ui-tests.mjs`
 * when running multi-file UI suites (so Chromium is woken up once total), and falls
 * back to launching a single local browser when a test file is run directly.
 * Launch options cannot change a running server. Use shared: false for tests
 * that require their own Chromium process flags.
 */
export async function connectOrLaunchBrowser({ shared = true, ...extra } = {}) {
  const wsEndpoint = process.env.PI_N_TEST_BROWSER_WS_ENDPOINT;
  if (shared && wsEndpoint) {
    return chromium.connect(wsEndpoint);
  }
  return chromium.launch(browserLaunchOptions(extra));
}
