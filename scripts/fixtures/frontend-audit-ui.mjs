import { routeFixtureApi } from "./ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureFileChanges, fixtureExecutionPage } from "./current-api.mjs";
import { registerUiFixtureServer } from "./ui-fixture-server.mjs";

export const deferred = () => {
  let resolve;
  const promise = new Promise(completed => { resolve = completed; });
  return { promise, resolve };
};

export async function waitFor(check) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "mock request did not arrive");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

export const catalog = {
  providers: [{ id: "test", name: "Test", methods: [], configured: true }], warning: null,
  models: ["old", "new"].map(id => ({ provider: "test", id, name: id, available: true, api: "mock", contextWindow: 1000,
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], thinkingLevelFallbacks: {} })),
};

export function registerFrontendAudit(file, { classicScrollbars = false } = {}) {
  const ui = registerUiFixtureServer(file, ["scripts/fixtures/frontend-audit.tsx"], {
    name: "frontend-audit-fixtures",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith("/__audit")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await server.transformIndexHtml(req.url, '<html><body><div id="root" style="padding:160px 32px"></div><script type="module" src="/scripts/fixtures/frontend-audit.tsx"></script></body></html>'));
      });
    },
  }, classicScrollbars ? { browserOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } } : undefined);

  async function fixture(name, handler = async () => false, reducedMotion = "reduce", autoExpandCot = undefined, clockTime = undefined) {
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion });
    await context.addInitScript(({ enabled }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      // COT cards auto-expand by default; "0" disables, "1" enables.
      if (enabled === true) localStorage.setItem("pi_n_auto_expand_cot_v1", "1");
      else if (enabled === false) localStorage.setItem("pi_n_auto_expand_cot_v1", "0");
      else localStorage.removeItem("pi_n_auto_expand_cot_v1");
    }, { enabled: autoExpandCot });
    const errors = [];
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (await handler(route, command, body)) return;
      if (command === "get_execution_output") {
        const snapshots = await page.evaluate(() => window.audit?.fixtureSnapshots?.() ?? []);
        return route.fulfill({ json: { result: fixtureExecutionPage(body, snapshots) } });
      }
      if (command === "repository_status" && body.includeBranch) {
        return route.fulfill({ json: { result: { repository: body.repository, valid: true, error: null, branchStatus: null } } });
      }
      const defaults = { provider_auth: catalog, get_file_changes: fixtureFileChanges(body),
        extension_command: { instance: "standalone", commands: [] }, pi_extensions: { globalDirectory: "mock", extensions: [] },
        list_files: { files: [] }, list_skills: { skills: [] },
        write_workspace_attachment: { name: "fixture.txt", path: "/data/attachment-inputs/00000000-0000-4000-8000-000000000001/fixture.txt" },
        delete_workspace_attachment: { success: true } };
      if (Object.hasOwn(defaults, command)) return route.fulfill({ json: { result: defaults[command] } });
      errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ status: 500, json: { error: `Unexpected API: ${command}` } });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    page.setDefaultTimeout(10_000);
    if (clockTime) await page.clock.install({ time: clockTime });
    try {
      await page.goto(`${ui.origin}/__audit?case=${name}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForFunction(() => !!window.audit);
    } catch (error) {
      await context.close();
      throw new Error(`Fixture failed: ${errors.join("; ")} ${error}`);
    }
    return { context, page, errors };
  }
  return { ui, fixture };
}
