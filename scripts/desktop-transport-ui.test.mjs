import { emptyMcpCatalog } from "./fixtures/ui-api.mjs";
import { directSnapshot, failedReviewSnapshot } from "./fixtures/wire-snapshot.ts";
import { fixtureFileChanges, fixtureSummaries } from "./fixtures/current-api.mjs";
import { executionFixture } from "./fixtures/execution.ts";
import { completed, fixtureDirectConfig, homeFixture, runFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

let server;
let browser;
let origin;

const repository = "/desktop-transport-project";
const config = {
  repository,
  model: "test/model",
  thinkingLevel: "off",
  maxParallel: 2,
  maxFeedback: 3,
  autoApprove: false,
};
const info = { path: repository, name: "DesktopTransport", branch: "main", clean: true, head: "" };
const empty = homeFixture();

const opening = directSnapshot("run-desktop-1");
const goal = "Desktop transport conversation";
const fast = {
  ...opening,
  ...runFixture(opening.runId, 2, { direct: "none", turnOutcome: completed(2) }),
  events: [...opening.events, { type: "settled", sequence: 2, timestamp: 2 }],
  config: fixtureDirectConfig(config),
  phase: "completed",
  originalGoal: goal,
  graph: { nodes: [{ id: "task", task: goal }], edges: [] },
  nodes: { task: { status: "completed", revision: 1, head: null, instruction: "", error: null, canResume: false } },
};
const bootstrap = {
  config,
  snapshot: fast,
  runs: [fast.runId],
  conversations: [{
    runId: fast.runId,
    repository,
    title: fast.originalGoal,
    phase: fast.phase,
    planType: "serial",
    hasActiveExecutions: false,
  }],
  repositoryInfo: info,
  dataPath: "/mock/desktop-data",
  envOverrides: {},
};
const catalog = {
  providers: [{ id: "test", name: "Test", methods: [{ id: "api_key", name: "API Key" }], configured: true, authType: "api_key" }],
  warning: null,
  models: [{
    provider: "test",
    id: "model",
    name: "Test Model",
    api: "mock",
    contextWindow: 1000,
    available: true,
    thinkingLevels: ["off", "high"],
    thinkingLevelFallbacks: {},
  }],
};

before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-desktop-transport",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});

after(async () => {
  await browser?.close();
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

async function setupContext({
  tauriMode = false,
  run = fast,
  supportsEvents = true,
  platformOverride = null,
  initialBackendResult = null,
  initialHostPreflight = null,
  recheckHostPreflight = null,
  autostartConfig = null,
  saveConfigError = null,
  probeBeforeSave = false,
  initialWindowShowFailures = 0,
  gitRetryFixture = false,
  reducedMotion = "reduce",
  viewport = { width: 1440, height: 960 },
  deviceScaleFactor = 1,
} = {}) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
    locale: "en-US",
    reducedMotion,
  });

  await context.addInitScript(({ tauriMode, platformOverride, initialBackendResult, repository, autostartConfig, initialWindowShowFailures, gitRetryFixture }) => {
    if (platformOverride) {
      Object.defineProperty(navigator, "platform", { value: platformOverride.platform, configurable: true });
      Object.defineProperty(navigator, "userAgent", { value: platformOverride.userAgent, configurable: true });
      Object.defineProperty(navigator, "userAgentData", {
        value: { platform: platformOverride.uaPlatform },
        configurable: true,
      });
    }
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{
      id: repository,
      path: repository,
      name: "DesktopTransport",
      lastOpened: 1,
    }]));

    const eventSources = [];
    class SpyEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      constructor(url) {
        this.url = url;
        this.readyState = SpyEventSource.CONNECTING;
        this.closed = false;
        this.onopen = null;
        this.onerror = null;
        this._listeners = new Map();
        eventSources.push(this);
        setTimeout(() => {
          if (this.closed) return;
          this.readyState = SpyEventSource.OPEN;
          this.onopen?.({});
        }, 0);
      }
      addEventListener(type, listener) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(listener);
      }
      close() {
        this.closed = true;
        this.readyState = SpyEventSource.CLOSED;
      }
    }
    window.EventSource = SpyEventSource;
    window.__TEST_EVENT_SOURCES__ = eventSources;

    if (tauriMode) {
      const invokedCommands = [];
      let pendingResolvers = [];
      let gitRetried = false;
      let nextMode = initialBackendResult;
      const autostartState = {
        enabled: Boolean(autostartConfig?.initialEnabled),
        failEnable: autostartConfig?.failEnable ?? null,
        failDisable: autostartConfig?.failDisable ?? null,
        failRead: autostartConfig?.failRead ?? null,
        holdRead: Boolean(autostartConfig?.holdRead),
        pendingReads: [],
        calls: { is_enabled: 0, enable: 0, disable: 0 },
      };
      window.__TEST_TAURI__ = {
        invokedCommands,
        badges: [],
        notifications: [],
        autostart: autostartState,
        keepAwake: { enabled: false, failRead: false, failWrite: false },
        setAutostart(patch) {
          Object.assign(autostartState, patch);
        },
        resolveAutostartReads(value) {
          const items = autostartState.pendingReads;
          autostartState.pendingReads = [];
          for (const item of items) item.resolve(value ?? autostartState.enabled);
        },
        setNextResult(spec) {
          nextMode = spec;
        },
        resolvePending(url) {
          const items = pendingResolvers;
          pendingResolvers = [];
          for (const item of items) item.resolve(url);
        },
        rejectPending(message) {
          const items = pendingResolvers;
          pendingResolvers = [];
          for (const item of items) item.reject(message);
        },
      };
      window.isTauri = true;
      const windowState = {
        fullscreen: false,
        maximized: false,
        calls: [],
        themes: [],
        backgrounds: {},
        shownShells: [],
        showAttempts: 0,
        showFailuresRemaining: initialWindowShowFailures,
      };
      window.__TEST_WINDOW__ = {
        state: windowState,
        setFullscreen(value) {
          windowState.fullscreen = Boolean(value);
          window.dispatchEvent(new Event("resize"));
        },
      };
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main", windowLabel: "main" },
        },
        invoke(cmd, args) {
          invokedCommands.push(cmd);
          if (gitRetryFixture && cmd === "git_bootstrap_status") return Promise.resolve(gitRetried
            ? { phase: "ready", gitPath: "git.exe" } : { phase: "failed", error: "offline" });
          if (gitRetryFixture && cmd === "retry_git_bootstrap") {
            gitRetried = true;
            return Promise.resolve({ phase: "downloading" });
          }
          if (cmd === "plugin:app|version") return Promise.resolve("2.0.0");
          if (cmd === "plugin:updater|check") return window.__TEST_TAURI__.checkUpdate?.() ?? Promise.resolve(null);
          const keepAwake = window.__TEST_TAURI__.keepAwake;
          if (cmd === "keep_awake_status") {
            if (keepAwake.failRead) return Promise.reject("Status temporarily unavailable");
            return Promise.resolve({ enabled: keepAwake.enabled, active: keepAwake.enabled });
          }
          if (cmd === "set_keep_awake") {
            if (keepAwake.failWrite) return Promise.reject("Power request failed");
            keepAwake.enabled = args.enabled;
            return Promise.resolve();
          }
          if (cmd === "plugin:window|set_background_color" || cmd === "plugin:webview|set_webview_background_color") {
            const layer = cmd.startsWith("plugin:window|") ? "window" : "webview";
            windowState.backgrounds[layer] = args.value.toLowerCase();
            return Promise.resolve(null);
          }
          if (cmd === "plugin:window|set_badge_count" || cmd === "plugin:window|set_overlay_icon") {
            window.__TEST_TAURI__.badges.push(args.value);
            return Promise.resolve(null);
          }
          if (cmd === "plugin:window|set_theme") {
            windowState.themes.push(args.value);
            if (windowState.failTheme) return Promise.reject("Native theme unavailable");
            return window.__TEST_WINDOW__.pendingTheme?.promise ?? Promise.resolve(null);
          }
          if (cmd === "plugin:window|show") {
            windowState.showAttempts += 1;
            if (windowState.showFailuresRemaining > 0) {
              windowState.showFailuresRemaining -= 1;
              return Promise.reject("Window IPC temporarily unavailable");
            }
            windowState.shownShells.push({
              shellMounted: Boolean(document.querySelector(".app-shell.is-tauri-windows")),
              titlebarMounted: Boolean(document.querySelector(".desktop-titlebar.is-windows")),
              inset: getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim(),
            });
            return Promise.resolve(null);
          }
          if (cmd === "plugin:window|is_fullscreen") {
            return Promise.resolve(windowState.fullscreen);
          }
          if (cmd === "plugin:window|is_maximized") {
            return Promise.resolve(windowState.maximized);
          }
          if (cmd === "plugin:window|minimize") {
            windowState.calls.push("minimize");
            return Promise.resolve(null);
          }
          if (cmd === "plugin:window|toggle_maximize") {
            windowState.calls.push("toggle_maximize");
            windowState.maximized = !windowState.maximized;
            return Promise.resolve(null);
          }
          if (cmd === "plugin:window|close") {
            windowState.calls.push("close");
            return Promise.resolve(null);
          }
          if (autostartConfig && cmd === "plugin:autostart|is_enabled") {
            autostartState.calls.is_enabled += 1;
            if (autostartState.holdRead) {
              return new Promise((resolve, reject) => {
                autostartState.pendingReads.push({ resolve, reject });
              });
            }
            if (autostartState.failRead) return Promise.reject(autostartState.failRead);
            return Promise.resolve(autostartState.enabled);
          }
          if (autostartConfig && cmd === "plugin:autostart|enable") {
            autostartState.calls.enable += 1;
            if (autostartState.failEnable) return Promise.reject(autostartState.failEnable);
            autostartState.enabled = true;
            return Promise.resolve(null);
          }
          if (autostartConfig && cmd === "plugin:autostart|disable") {
            autostartState.calls.disable += 1;
            if (autostartState.failDisable) return Promise.reject(autostartState.failDisable);
            autostartState.enabled = false;
            return Promise.resolve(null);
          }
          if (cmd === "send_desktop_notification") {
            window.__TEST_TAURI__.notifications.push(args);
            return Promise.resolve(true);
          }
          if (cmd === "take_pending_notification_click") {
            return Promise.resolve(null);
          }
          if (cmd !== "backend_url") {
            return Promise.reject(`Unexpected IPC command: ${cmd}`);
          }
          if (nextMode?.kind === "pending") {
            return new Promise((resolve, reject) => {
              pendingResolvers.push({ resolve, reject });
            });
          }
          if (nextMode?.kind === "queue") {
            const entry = nextMode.items.length > 1 ? nextMode.items.shift() : nextMode.items[0];
            return entry.ok ? Promise.resolve(entry.value) : Promise.reject(entry.error);
          }
          if (nextMode?.kind === "error") {
            return Promise.reject(nextMode.error);
          }
          return Promise.resolve(nextMode?.value ?? "http://127.0.0.1:45123");
        },
      };
    }
  }, { tauriMode, platformOverride, initialBackendResult, repository, autostartConfig, initialWindowShowFailures, gitRetryFixture });

  const startup = run === fast ? bootstrap : { ...bootstrap, snapshot: run,
    runs: [run.runId], conversations: fixtureSummaries([run]) };
  const requests = [];
  const pageErrors = [];
  const epochs = new Map();
  // Page-specific notification routes and the default routes share one
  // sidecar per origin. Different instance IDs would simulate a restart.
  const epochFor = origin => {
    if (!epochs.has(origin)) epochs.set(origin, crypto.randomUUID());
    return epochs.get(origin);
  };

  await context.route("**/api/*", async route => {
    const req = route.request();
    const url = req.url();
    const reqOrigin = req.headers()["origin"] || "*";
    const corsHeaders = {
      "Access-Control-Allow-Origin": reqOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Pi-N-Request-Id, X-Pi-N-Operation",
      "Access-Control-Expose-Headers": "X-Pi-N-Events, X-Pi-N-Instance, X-Pi-N-Request-Id, X-Pi-N-Replayed",
    };
    if (req.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    if (supportsEvents) corsHeaders["X-Pi-N-Events"] = "1";
    const parsed = new URL(url);
    const epoch = epochFor(parsed.origin);
    corsHeaders["X-Pi-N-Instance"] = epoch;
    corsHeaders["X-Pi-N-Request-Id"] = req.headers()["x-pi-n-request-id"] ?? crypto.randomUUID();
    corsHeaders["X-Pi-N-Replayed"] = "0";
    const command = parsed.pathname.slice(5);
    // Simulate startup behind a proxy that strips the instance header on
    // ordinary reads. Even a resolved desktop port cannot sign the first save.
    if (probeBeforeSave && command !== "operation_epoch" && command !== "save_config") {
      delete corsHeaders["X-Pi-N-Instance"];
    }
    requests.push({ url, origin: parsed.origin, pathname: parsed.pathname, command });
    if (command === "operation_epoch") {
      assert.equal(req.headers()["x-pi-n-operation"], undefined);
      return route.fulfill({ headers: corsHeaders, json: { result: null } });
    }
    if (command === "save_config" && saveConfigError) {
      assert.equal(req.headers()["x-pi-n-operation"]?.split(":")[0], epoch);
      await route.fulfill({
        status: 500,
        headers: corsHeaders,
        json: { error: saveConfigError },
      });
      return;
    }
    const defaults = {
      bootstrap: initialHostPreflight ? { ...startup, hostPreflight: initialHostPreflight } : startup,
      host_preflight: recheckHostPreflight ?? { gitAvailable: true, gitPath: "/usr/bin/git", platform: "macos", xcodeCltMissing: false },
      history: run,
      snapshot: run,
      load_run: run,
      snapshot_if_changed: { version: "v1", snapshot: run, activity: [] },
      get_file_changes: command === "get_file_changes" && fixtureFileChanges(req.postDataJSON()),
      get_planning_output: command === "get_planning_output" && { planningId: req.postDataJSON().planningId,
        role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
      repository_status: { repository, valid: true, error: null },
      list_plannings: [],
      list_files: { files: [] },
      list_skills: { skills: [] },
      provider_auth: catalog,
      pi_extensions: command === "pi_extensions" && req.postDataJSON().operation === "mcp_catalog"
        ? emptyMcpCatalog : { globalDirectory: "/mock/extensions", extensions: [] },
      extension_command: { instance: "standalone", commands: [] },
    };
    await route.fulfill({
      status: 200,
      headers: corsHeaders,
      json: { result: defaults[command] ?? null },
    });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.setDefaultNavigationTimeout(20_000);
  page.on("pageerror", error => pageErrors.push(String(error)));

  return { context, page, requests, pageErrors, epochFor };
}

async function sectionGaps(page) {
  const { size, gaps, textGap } = await page.locator(".sidebar").evaluate(sidebar => {
    const rect = selector => sidebar.querySelector(selector).getBoundingClientRect();
    const logo = rect(".brand-mark");
    return {
      size: [logo.width, logo.height],
      textGap: rect(".projects-label .sidebar-section-title").top - logo.bottom,
      gaps: [logo.top - sidebar.getBoundingClientRect().top,
        rect(".projects-label").top - logo.bottom,
        rect(".runs-label").top - rect(".projects-list").bottom],
    };
  });
  assert.deepEqual(size, [23, 19], "all clients use the same sidebar logo size");
  assert.equal(textGap, gaps[1] + 8, "the Workspace line starts 8px inside its header");
  return gaps;
}

async function waitForRequestCommands(requests, names, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!names.every(name => requests.some(request => request.command === name))) {
    if (Date.now() >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

for (const tauriMode of [false, true]) {
  for (const reason of [undefined, "missing_workspace"]) {
    test(`${tauriMode ? "injected WebView" : "browser"} failed review decision: ${reason ?? "eligible"}`, async () => {
      const run = failedReviewSnapshot(!!reason);
      const { context, page, requests, pageErrors } = await setupContext({ tauriMode, run });
      try {
        await page.goto(origin, { waitUntil: "domcontentloaded" });
        await page.locator(`[data-run-id="${run.runId}"]`).click();
        const retry = page.getByRole("button", { name: "Continue this agent (without adding a message)" });
        await page.locator(".pane-bottom-chat").first().waitFor();
        if (reason) assert.equal(await retry.count(), 0);
        else await retry.waitFor();
        assert.equal(await page.getByText("Review incomplete", { exact: true }).count(), 0);
        assert.equal(await page.locator(".planning-error-notice").count(), 0);
        assert.equal(await page.getByText("missing_workspace").count(), 0);
        assert.equal(requests.find(r => r.command === "bootstrap").origin, tauriMode ? "http://127.0.0.1:45123" : origin);
        if (reason) {
          // Read raw sidecar replies through the actual browser/IPC-selected
          // connection. A malformed refresh must not replace the rendered denial.
          const read = () => page.evaluate(async id => {
            const { runQueries } = await import("/src/services/backend/runs.ts");
            try { return (await runQueries.snapshotForRun(id)).runId; } catch { return null; }
          }, run.runId);
          assert.equal(await read(), run.runId);
          run.capabilities.version--;
          assert.equal(await read(), null);
          assert.equal(await retry.count(), 0);
        }
        assert.equal(requests.some(r => ["control", "plan_goal_stream", "start_direct"].includes(r.command)), false);
        assert.deepEqual(pageErrors, []);
      } finally { await context.close(); }
    });
  }

  test(`${tauriMode ? "desktop IPC" : "browser"} first Settings write probes its instance and never repeats a failed save`, async () => {
    const port = "http://127.0.0.1:45128";
    const { context, page, requests, pageErrors } = await setupContext({
      tauriMode, initialBackendResult: { kind: "ok", value: port },
      probeBeforeSave: true, saveConfigError: "First write refused",
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(".save-config-btn").click();
      await page.locator(".settings-save-error", { hasText: "First write refused" }).waitFor();
      assert.deepEqual(requests.filter(r => ["operation_epoch", "save_config", "operation_status"].includes(r.command))
        .map(r => [r.origin, r.command]), [[tauriMode ? port : origin, "operation_epoch"], [tauriMode ? port : origin, "save_config"]]);
      assert.deepEqual(pageErrors, []);
    } finally { await context.close(); }
  });
}

test("browser mode keeps relative /api URLs, SSE path, localStorage settings, and zero desktop status UI", async () => {
  const { context, page, requests, pageErrors } = await setupContext({ tauriMode: false });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.some(es => es.readyState === 1));

    // No desktop readiness UI or desktop Tauri titlebar chrome in ordinary browser mode.
    assert.equal(await page.locator('[data-testid="desktop-backend-status"]').count(), 0);
    assert.equal(await page.locator(".app-shell.is-tauri-macos").count(), 0);
    assert.equal(await page.locator(".app-shell.is-tauri-windows").count(), 0);
    assert.equal(await page.locator(".desktop-titlebar").count(), 0);
    assert.deepEqual(await sectionGaps(page), [20, 10, 12]);
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim()),
      "0px",
    );

    // Open Settings to trigger provider_auth and pi_extensions calls.
    await page.getByRole("button", { name: "Settings" }).click();
    await page.waitForFunction(() => true);
    await page.waitForSelector(".modal-content, [role='dialog']");
    await waitForRequestCommands(requests, ["bootstrap", "provider_auth", "pi_extensions"]);
    await page.waitForTimeout(150);

    // Confirm browser-mode Settings surfaces unavailable notices for both desktop-only cards
    // (Launch at login & Software Update) without Tauri globals or interactive desktop toggles.
    assert.equal(await page.evaluate(() => Boolean(window.isTauri || window.__TAURI_INTERNALS__ || window.__TAURI__)), false);
    assert.equal(await page.locator('[data-testid="autostart-toggle"]').count(), 0);
    assert.equal(await page.locator('[data-testid="keep-awake-toggle"]').count(), 0);
    assert.equal(await page.locator(".autostart-settings .autostart-settings-browser").count(), 1);
    assert.match(await page.locator(".autostart-settings").textContent() || "", /Launch at login is available in the Pi\^n desktop app/);
    assert.match(await page.locator(".update-settings").textContent() || "", /In-app updates are available in the Pi\^n desktop app/);

    const commands = new Set(requests.map(r => r.command));
    assert.ok(commands.has("bootstrap"), "bootstrap ran");
    assert.ok(commands.has("provider_auth"), "provider_auth ran");
    assert.ok(commands.has("pi_extensions"), "pi_extensions ran");
    assert.ok(requests.every(r => r.origin === origin), `expected all browser requests on ${origin}, got ${requests.map(r => r.url).join(", ")}`);

    const eventSourceUrls = await page.evaluate(() => window.__TEST_EVENT_SOURCES__.map(es => es.url));
    assert.deepEqual(eventSourceUrls, ["/api/events"]);

    const storedDataPath = await page.evaluate(() => localStorage.getItem("pi_n_data_path"));
    assert.equal(storedDataPath, "/mock/desktop-data");
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

for (const platformOverride of [
  { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  { platform: "MacIntel", uaPlatform: "macOS", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
]) {
  test(`${platformOverride.uaPlatform} startup stays quiet while awaiting backend_url, routes all requests and SSE to dynamic port, and preserves localStorage`, async () => {
    const dynamicOrigin = "http://127.0.0.1:45123";
    const { context, page, requests, pageErrors } = await setupContext({
      tauriMode: true,
      platformOverride,
      initialBackendResult: { kind: "pending" },
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });

      const statusBanner = page.locator('[data-testid="desktop-backend-status"]');
      await page.waitForFunction(() => window.__TEST_TAURI__.invokedCommands.includes("backend_url"));
      await page.locator(".desktop-titlebar").waitFor({ state: "visible" });
      if (platformOverride.uaPlatform === "Windows") {
        // A pending backend must not strand the initially hidden Windows shell.
        await page.waitForFunction(() => window.__TEST_WINDOW__.state.shownShells.length === 1);
        assert.deepEqual(await page.evaluate(() => window.__TEST_WINDOW__.state.shownShells), [{
          shellMounted: true,
          titlebarMounted: true,
          inset: "32px",
        }]);
      } else {
        assert.deepEqual(await page.evaluate(() => window.__TEST_WINDOW__.state.shownShells), []);
      }

      // Before backend_url resolves, zero /api requests or EventSource connections may fire.
      await page.waitForTimeout(150);
      assert.equal(await statusBanner.count(), 0, "pending backend connection must not show a loading banner");
      assert.equal(requests.length, 0);
      assert.equal(await page.evaluate(() => window.__TEST_EVENT_SOURCES__.length), 0);

      // Resolve narrow backend_url IPC.
      await page.evaluate(url => window.__TEST_TAURI__.resolvePending(url), dynamicOrigin);
      await statusBanner.waitFor({ state: "hidden" });
      await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.some(es => es.readyState === 1));

      const nonPluginCommands = await page.evaluate(
        () => window.__TEST_TAURI__.invokedCommands.filter(
          cmd => !cmd.startsWith("plugin:") && cmd !== "take_pending_notification_click",
        ),
      );
      assert.deepEqual(nonPluginCommands, ["backend_url"]);

      // Open Settings to verify provider_auth and pi_extensions also hit the dynamic backend.
      await page.getByRole("button", { name: "Settings" }).click();
      await page.waitForSelector(".modal-content, [role='dialog']");
      await waitForRequestCommands(requests, ["bootstrap", "provider_auth", "pi_extensions"]);
      await page.waitForTimeout(150);

      const commands = new Set(requests.map(r => r.command));
      assert.ok(commands.has("bootstrap"), "bootstrap ran against dynamic backend");
      assert.ok(commands.has("provider_auth"), "provider_auth ran against dynamic backend");
      assert.ok(commands.has("pi_extensions"), "pi_extensions ran against dynamic backend");
      assert.ok(
        requests.every(r => r.origin === dynamicOrigin),
        `expected all Tauri requests on ${dynamicOrigin}, got ${requests.map(r => r.url).join(", ")}`,
      );

      const backendUrlCalls = await page.evaluate(
        () => window.__TEST_TAURI__.invokedCommands.filter(cmd => cmd === "backend_url"),
      );
      assert.deepEqual(backendUrlCalls, ["backend_url"]);

      const eventSourceUrls = await page.evaluate(() => window.__TEST_EVENT_SOURCES__.map(es => es.url));
      assert.deepEqual(eventSourceUrls, [`${dynamicOrigin}/api/events`]);

      const storedDataPath = await page.evaluate(() => localStorage.getItem("pi_n_data_path"));
      assert.equal(storedDataPath, "/mock/desktop-data");
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });
}

for (const nextPort of [45123, 45124]) {
  test(`desktop bootstrap restores the active Direct after reconnect to ${nextPort}`, async () => {
    const run = { ...fast, ...runFixture("active-direct", 2, { ...workerActivity, direct: "none" }), phase: "running",
      planType: "serial", graph: { nodes: [{ id: "task", task: "active" }], edges: [] },
      nodes: { task: { status: "running", revision: 1, head: null, instruction: "", error: null, canResume: false } },
      executions: [executionFixture({ status: "running", completedAt: null })],
      events: [...opening.events,
        { type: "started", timestamp: 2, sequence: 2, execution_id: "exec-1" }] };
    const { page, context, pageErrors } = await setupContext({ tauriMode: true, run,
      platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      initialBackendResult: { kind: "queue", items: [45123, nextPort].map(port => ({ ok: true, value: `http://127.0.0.1:${port}` })) } });
    try {
      const ports = [];
      await page.route("**/api/bootstrap", route => {
        if (route.request().method() !== "POST") return route.fallback();
        ports.push(Number(new URL(route.request().url()).port));
        return ports.length === 1 ? route.abort("connectionreset") : route.fallback();
      });
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.locator('[data-run-id="active-direct"][aria-current="true"]').first().waitFor();
      assert.deepEqual(ports, [45123, nextPort]);
      assert.deepEqual(pageErrors, []);
    } finally { await context.close(); }
  });
}

test("Windows login waits quietly through slow sidecar startup before bootstrapping", async () => {
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    initialBackendResult: { kind: "pending" },
  });
  try {
    await context.addInitScript(() => {
      window.__PI_N_WINDOWS_AUTOSTART__ = true;
      window.__PI_N_START_HIDDEN__ = true;
    });
    await page.clock.install();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_TAURI__.invokedCommands.includes("backend_url"));
    await page.clock.fastForward(50_000);
    assert.equal(requests.length, 0, "do not send HTTP requests before the sidecar signals readiness");
    assert.equal(await page.locator(".floating-error-banner-container .workbench-module-status").count(), 0);
    assert.equal(await page.evaluate(() => window.__TEST_WINDOW__.state.showAttempts), 0, "login launch stays in the tray");

    const dynamicOrigin = "http://127.0.0.1:45129";
    await page.evaluate(url => window.__TEST_TAURI__.resolvePending(url), dynamicOrigin);
    await page.waitForFunction(() => localStorage.getItem("pi_n_data_path") === "/mock/desktop-data");
    assert.ok(requests.some(r => r.origin === dynamicOrigin && r.command === "bootstrap"));
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("visible desktop animations keep running after blur and resume when shown", async () => {
  const { context, page } = await setupContext({
    tauriMode: true, initialBackendResult: { kind: "pending" }, reducedMotion: "no-preference",
  });
  try {
    await page.goto(origin);
    await page.waitForFunction(() => window.__TEST_TAURI__.invokedCommands.includes("backend_url"));
    const skeleton = page.locator(".sidebar-skeleton-item").first();
    const playState = () => skeleton.evaluate(el => getComputedStyle(el, "::after").animationPlayState);
    const setHidden = hidden => page.evaluate(hidden => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);

    await page.evaluate(() => {
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
    });
    assert.equal(await playState(), "running");
    await setHidden(true);
    assert.equal(await playState(), "paused");
    await setHidden(false);
    assert.equal(await playState(), "running");
  } finally {
    await context.close();
  }
});

test("Windows coalesces titlebar resize bursts without macOS transition probes", async () => {
  const { context, page } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    initialBackendResult: { kind: "pending" },
  });
  try {
    await page.goto(origin);
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.shownShells.length === 1);
    await page.waitForTimeout(100);
    const calls = await page.evaluate(async () => {
      const invoked = window.__TEST_TAURI__.invokedCommands;
      const from = invoked.length;
      for (let i = 0; i < 100; i++) window.dispatchEvent(new Event("resize"));
      await new Promise(resolve => setTimeout(resolve, 1100));
      return invoked.slice(from).filter(cmd => cmd === "plugin:window|is_fullscreen" || cmd === "plugin:window|is_maximized");
    });
    assert.deepEqual(calls, ["plugin:window|is_fullscreen", "plugin:window|is_maximized"]);
  } finally { await context.close(); }
});

test("Windows startup retries transient window IPC failures with animations enabled while backend IPC remains pending", async () => {
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    initialBackendResult: { kind: "pending" },
    initialWindowShowFailures: 2,
    reducedMotion: "no-preference",
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.shownShells.length === 1);
    assert.deepEqual(await page.evaluate(() => ({
      attempts: window.__TEST_WINDOW__.state.showAttempts,
      shells: window.__TEST_WINDOW__.state.shownShells,
    })), { attempts: 3, shells: [{ shellMounted: true, titlebarMounted: true, inset: "32px" }] });
    assert.equal(requests.length, 0, "window reveal must not depend on backend IPC");
    assert.equal(await page.locator('[data-testid="desktop-backend-status"]').count(), 0);

    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("resize"));
    });
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => window.__TEST_WINDOW__.state.showAttempts), 3, "successful reveal stops retries even after window events");
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("Windows startup stops retrying persistent window IPC failures without unhandled rejections", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    initialWindowShowFailures: 99,
  });
  const diagnostics = [];
  page.on("console", message => {
    if (message.type() === "error" && message.text().includes("Failed to show the Pi^n window")) diagnostics.push(message.text());
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.showAttempts === 3);
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => window.__TEST_WINDOW__.state.showAttempts), 3);
    assert.equal(diagnostics.length, 1, "failure is diagnosed once; native watchdog handles the fallback");
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

for (const [name, platform, uaPlatform, radius] of [
  ["Windows", "Win32", "Windows", "8px"],
  ["macOS", "MacIntel", "macOS", "11px"],
  ["Linux", "Linux x86_64", "Linux", "8px"],
  ["browser on macOS", "MacIntel", "macOS", "11px"],
  ["browser on Windows", "Win32", "Windows", "8px"],
  ["browser on Linux", "Linux x86_64", "Linux", "8px"],
]) {
  test(`${name} keeps compact corners on cards, dialogs and conversation find when the sidebar folds`, async () => {
    const { context, page } = await setupContext({
      tauriMode: !name.startsWith("browser"),
      platformOverride: { platform, uaPlatform, userAgent: `Mozilla/5.0 (${platform})` },
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const card = page.locator('[data-run-id="run-desktop-1"]').first();
      await card.waitFor();
      assert.equal(await card.evaluate(el => getComputedStyle(el).borderRadius), radius);
      await page.locator(".sidebar-bottom-btn").click();
      const modal = page.locator(".settings-modal");
      assert.equal(await modal.evaluate(el => getComputedStyle(el).getPropertyValue("--radius-compact").trim()), radius);
      await page.locator(".settings-cancel-btn").click();
      await modal.waitFor({ state: "detached" });
      await card.click();
      await page.locator(".initial-query-scroll").waitFor();
      await page.keyboard.press(name === "macOS" ? "Meta+f" : "Control+f");
      const findRadius = () => page.locator(".conversation-find").evaluate(el => getComputedStyle(el).borderRadius);
      assert.equal(await page.locator(".main").evaluate(el => getComputedStyle(el).borderTopLeftRadius), radius);
      assert.equal(await findRadius(), radius);
      await page.locator(".sidebar-resizer").dragTo(page.locator(".app-shell"), { targetPosition: { x: 0, y: 200 } });
      await page.locator(".sidebar-expand").waitFor();
      assert.equal(await page.locator(".main").evaluate(el => getComputedStyle(el).borderTopLeftRadius), "0px");
      assert.equal(await findRadius(), radius);
      assert.equal(await card.evaluate(el => getComputedStyle(el).borderRadius), radius);
    } finally { await context.close(); }
  });
}

for (const [name, platform, uaPlatform] of [
  ["Windows", "Win32", "Windows"],
  ["browser on Windows", "Win32", "Windows"],
  ["browser on macOS", "MacIntel", "macOS"],
]) {
  test(`${name} fades only the bottom of the conversation`, async () => {
    const { context, page } = await setupContext({
      tauriMode: name === "Windows",
      platformOverride: { platform, uaPlatform, userAgent: `Mozilla/5.0 (${platform})` },
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.locator('[data-run-id="run-desktop-1"]').first().click();
      const scroller = page.locator(".initial-query-scroll.conversation-ready");
      const edge = await scroller.evaluate(scroll => {
        const fade = getComputedStyle(scroll.parentElement, "::after");
        const bottomFade = getComputedStyle(scroll.parentElement, "::before");
        return {
          top: scroll.getBoundingClientRect().top, padding: getComputedStyle(scroll).paddingTop,
          bottom: {
            bottom: bottomFade.bottom, height: bottomFade.height, blur: bottomFade.backdropFilter,
            mirrored: bottomFade.maskImage.includes("to top"), pointerEvents: bottomFade.pointerEvents,
          },
          topFade: fade.content,
        };
      });
      assert.deepEqual(edge, {
        top: name === "Windows" ? 33 : 0, // 32px titlebar + 1px workbench border
        padding: "24px", topFade: "none",
        bottom: { bottom: "0px", height: "20px", blur: "blur(4px)", mirrored: true, pointerEvents: "none" },
      });
      await scroller.evaluate(scroll => {
        scroll.querySelector(".chat-messages-stream").style.minHeight = "150vh";
        scroll.scrollTop = 24;
      });
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll").scrollTop > 0);
      assert.equal(await scroller.evaluate(scroll => getComputedStyle(scroll.parentElement, "::after").content), "none");
    } finally { await context.close(); }
  });
}

test("Windows layout focus does not leave a full-workbench frame after Enter", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.some(es => es.readyState === 1));
    await page.locator('[data-run-id="run-desktop-1"]').first().click();
    await page.locator(".initial-query-scroll").waitFor();
    const scroll = page.locator(".initial-query-scroll");
    await scroll.evaluate(element => {
      element.tabIndex = -1;
      element.focus();
    });
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "BODY");
    assert.equal(await page.locator(".main").evaluate(element => getComputedStyle(element).outlineStyle), "none");
    assert.equal(await page.locator(".workbench").evaluate(element => getComputedStyle(element).outlineStyle), "none");

    // Non-native focusable controls inside <main> (e.g. card headers with
    // role="button", MarkdownImageStack, resizer separators) must still
    // receive Enter without being prevented or blurred by <main>.
    const customEnter = await scroll.evaluate(element => {
      const widget = document.createElement("div");
      widget.setAttribute("role", "button");
      widget.tabIndex = 0;
      widget.textContent = "Custom interactive widget";
      const result = { received: false, defaultPrevented: true };
      widget.addEventListener("keydown", event => {
        if (event.key === "Enter") {
          result.received = true;
          result.defaultPrevented = event.defaultPrevented;
        }
      });
      element.appendChild(widget);
      widget.focus();
      window.__customWidget = { widget, result };
      return document.activeElement === widget;
    });
    assert.equal(customEnter, true);
    await page.keyboard.press("Enter");
    const afterWidgetEnter = await page.evaluate(() => {
      const { widget, result } = window.__customWidget;
      const stillFocused = document.activeElement === widget;
      widget.remove();
      delete window.__customWidget;
      return { ...result, stillFocused };
    });
    assert.deepEqual(afterWidgetEnter, { received: true, defaultPrevented: false, stillFocused: true });
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("desktop Retry replaces the automatic bootstrap backoff before the first successful load", async () => {
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true, initialBackendResult: { kind: "error", error: { kind: "not_ready", message: "backend initializing" } },
  });
  try {
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1_000);
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const banner = page.getByTestId("desktop-backend-status");
    await banner.waitFor();
    assert.equal(requests.length, 0);
    await page.evaluate(() => window.__TEST_TAURI__.setNextResult({ kind: "pending" }));
    await banner.getByRole("button", { name: "Retry" }).click();
    await banner.waitFor({ state: "hidden" });
    // Advance through the abandoned bootstrap's delay while Retry still owns IPC.
    await page.clock.fastForward(1_000);
    assert.equal(requests.length, 0);
    const first = "http://127.0.0.1:45130";
    await page.evaluate(url => window.__TEST_TAURI__.resolvePending(url), first);
    await page.waitForFunction(() => localStorage.getItem("pi_n_data_path") === "/mock/desktop-data");
    await page.clock.runFor(100);
    assert.deepEqual(requests.filter(r => r.command === "bootstrap").map(r => r.origin), [first]);
    assert.equal(await page.evaluate(() => window.__TEST_TAURI__.invokedCommands.filter(cmd => cmd === "backend_url").length), 2);
    assert.deepEqual(await page.evaluate(() => window.__TEST_EVENT_SOURCES__.map(es => es.url)), [first + "/api/events"]);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("Tauri mode surfaces closed backend feedback with Retry recovery and reconnects SSE to a rotated backend URL", async () => {
  const firstOrigin = "http://127.0.0.1:45124";
  const rotatedOrigin = "http://127.0.0.1:45125";
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "Win32", uaPlatform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    initialBackendResult: {
      kind: "error",
      error: { kind: "closed", message: "Pi^n backend exited before becoming ready (exit status: 1)." },
    },
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });

    const statusBanner = page.locator('[data-testid="desktop-backend-status"]');
    await statusBanner.waitFor({ state: "visible" });
    assert.equal(await statusBanner.getAttribute("data-phase"), "error");
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.shownShells.length === 1);
    const errorText = await statusBanner.textContent() || "";
    assert.match(errorText, /The desktop backend stopped running: Pi\^n backend exited before becoming ready/);
    assert.doesNotMatch(errorText, /npm run backend/);
    // No duplicate generic floating error banner for the same desktop readiness failure.
    assert.equal(
      await page.locator(".floating-error-banner").count(),
      0,
      `unexpected floating error banner: ${await page.locator(".floating-error-banner").allTextContents()}`,
    );

    // Recover via Retry button once backend_url starts resolving.
    await page.evaluate(url => window.__TEST_TAURI__.setNextResult({ kind: "ok", value: url }), firstOrigin);
    await statusBanner.getByRole("button", { name: "Retry" }).click();
    await statusBanner.waitFor({ state: "hidden" });
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.some(es => es.readyState === 1));

    assert.ok(requests.some(r => r.origin === firstOrigin && r.command === "bootstrap"));
    assert.deepEqual(
      await page.evaluate(() => window.__TEST_EVENT_SOURCES__.map(es => es.url)),
      [`${firstOrigin}/api/events`],
    );

    // Simulate mid-session SSE disconnect while backend_url transiently rejects once then rotates ports.
    await page.evaluate(nextUrl => {
      window.__TEST_TAURI__.setNextResult({
        kind: "queue",
        items: [
          { ok: false, error: { kind: "not_ready", message: "backend restarting" } },
          { ok: true, value: nextUrl },
        ],
      });
      const current = window.__TEST_EVENT_SOURCES__.at(-1);
      current.readyState = 0; // CONNECTING (as WebKit/WebView2 emits on TCP drop)
      current.onerror?.({});
    }, rotatedOrigin);

    await page.waitForFunction(
      expected => window.__TEST_EVENT_SOURCES__.some(es => es.url === expected && es.readyState === 1),
      `${rotatedOrigin}/api/events`,
      { timeout: 6_000 },
    );

    const esSummary = await page.evaluate(() => window.__TEST_EVENT_SOURCES__.map(es => ({
      url: es.url,
      closed: es.closed,
      readyState: es.readyState,
    })));
    assert.deepEqual(esSummary, [
      { url: `${firstOrigin}/api/events`, closed: true, readyState: 2 },
      { url: `${rotatedOrigin}/api/events`, closed: false, readyState: 1 },
    ]);
    assert.equal(await statusBanner.count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("desktop Retry alone does not advertise SSE on a polling-only backend", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true, initialBackendResult: { kind: "ok", value: origin }, supportsEvents: false,
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    assert.equal(await page.evaluate(() => window.__TEST_EVENT_SOURCES__.length), 0);
    await page.route("**/api/snapshot", route => route.abort(), { times: 1 });
    await page.evaluate(() => window.__TEST_TAURI__.setNextResult({ kind: "error", error: { kind: "closed", message: "backend already shut down" } }));
    const card = page.locator(`[data-run-id="${fast.runId}"]`);
    await card.click();
    const banner = page.getByTestId("desktop-backend-status");
    await banner.waitFor();
    await page.evaluate(value => window.__TEST_TAURI__.setNextResult({ kind: "ok", value }), origin);
    await banner.getByRole("button", { name: "Retry" }).click();
    await banner.waitFor({ state: "hidden" });
    const loaded = page.waitForResponse("**/api/snapshot");
    await card.click();
    await loaded;
    assert.equal(await page.evaluate(() => window.__TEST_EVENT_SOURCES__.length), 0);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("desktop Retry refreshes the model catalog even when the old response arrives last on the same port", async () => {
  const { context, page, requests, pageErrors, epochFor } = await setupContext({
    tauriMode: true, initialBackendResult: { kind: "ok", value: origin },
    initialHostPreflight: { gitAvailable: true, platform: "windows" },
  });
  const held = Promise.withResolvers();
  let reads = 0;
  try {
    await page.route("**/api/provider_auth", async route => {
      const old = ++reads === 1;
      if (old) await held.promise;
      await route.fulfill({ headers: { "X-Pi-N-Instance": epochFor(origin) }, json: { result: {
        ...catalog, models: [{ ...catalog.models[0], name: old ? "Retired Model" : "Current Model" }],
      } } });
    });
    const first = page.waitForRequest("**/api/provider_auth");
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const pending = await first;
    const composer = page.locator("textarea").first();
    await composer.fill("unsent draft");
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.at(-1)?.readyState === 1);
    await page.evaluate(() => {
      window.__TEST_TAURI__.setNextResult({ kind: "error", error: { kind: "closed", message: "backend already shut down" } });
      window.__TEST_EVENT_SOURCES__.at(-1).onerror({});
    });
    const retry = page.getByTestId("desktop-backend-status").getByRole("button", { name: "Retry" });
    await retry.waitFor();
    await page.evaluate(value => window.__TEST_TAURI__.setNextResult({ kind: "ok", value }), origin);
    const recheck = page.waitForResponse("**/api/host_preflight");
    await retry.click();
    await recheck;
    await page.getByTestId("composer-model-selector").getByText("Current Model", { exact: true }).waitFor();
    held.resolve();
    await (await pending.response())?.finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.locator(".prompt-box-model-trigger-name").innerText(), "Current Model");
    assert.equal(await composer.inputValue(), "unsent draft");
    assert.equal(reads, 2);
    assert.equal(requests.filter(r => r.command === "bootstrap").length, 1);
    assert.deepEqual(pageErrors, []);
  } finally { held.resolve(); await context.close(); }
});

test("desktop Retry after bootstrap retires pending notification output and keeps fresh SSE callbacks", async () => {
  const { context, page, pageErrors, epochFor } = await setupContext({
    tauriMode: true, initialBackendResult: { kind: "ok", value: origin },
    platformOverride: { platform: "MacIntel", uaPlatform: "macOS", userAgent: "Mozilla/5.0 (Macintosh)" },
  });
  const blocked = Promise.withResolvers();
  const { runId } = fast;
  let sequence = 2, bootstraps = 0;
  const headers = { "X-Pi-N-Events": "1", "X-Pi-N-Instance": epochFor(origin) };
  try {
    await page.route("**/api/bootstrap", route => {
      bootstraps++;
      return route.fulfill({ headers, json: { result: { ...bootstrap, snapshot: empty,
        conversations: [{ ...bootstrap.conversations[0], phase: "running", live: true, hasActiveExecutions: true }] } } });
    });
    await page.route("**/api/conversation_revisions", route => route.fulfill({ headers, json: { result: [sequence] } }));
    await page.route("**/api/snapshot_if_changed", route => {
      const id = "task-" + (sequence - 1);
      const snapshot = { ...fast,
        ...runFixture(runId, sequence, { direct: "none", turnOutcome: completed(sequence, {
          sequence, source: { kind: "execution", executionId: id },
        }) }),
        events: [...opening.events, { type: "finished", execution_id: id, sequence, timestamp: sequence }],
        executions: [executionFixture({ id, node: "task", status: "completed", startedAt: 0, completedAt: sequence, output: "" })] };
      return route.fulfill({ headers, json: { result: { version: String(sequence), snapshot, activity: [] } } });
    });
    await page.route("**/api/get_execution_output", async route => {
      const { executionId } = route.request().postDataJSON();
      if (executionId === "task-1") await blocked.promise;
      const content = JSON.stringify({ type: "message_end", message: { role: "assistant",
        content: [{ type: "text", text: executionId }] } }) + "\n";
      await route.fulfill({ headers, json: { result: { runId, executionId, content, startOffset: 0,
        nextOffset: content.length, totalBytes: content.length, complete: true, status: "completed" } } });
    });
    const first = page.waitForRequest("**/api/get_execution_output");
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const held = await first;
    await page.evaluate(() => {
      window.__TEST_TAURI__.setNextResult({ kind: "error", error: { kind: "closed", message: "backend already shut down" } });
      window.__TEST_EVENT_SOURCES__.at(-1).onerror({});
    });
    const retry = page.getByTestId("desktop-backend-status").getByRole("button", { name: "Retry" });
    await retry.waitFor();
    await page.evaluate(value => window.__TEST_TAURI__.setNextResult({ kind: "ok", value }), origin);
    await retry.click();
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.at(1)?.readyState === 1);
    blocked.resolve();
    await (await held.response())?.finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.deepEqual(await page.evaluate(() => window.__TEST_TAURI__.notifications), []);
    sequence++;
    await page.evaluate(runId => {
      const source = window.__TEST_EVENT_SOURCES__[1];
      for (const listener of source._listeners.get("snapshot_changed")) {
        listener({ data: JSON.stringify({ runId, version: "3" }) });
      }
    }, runId);
    await page.waitForFunction(() => window.__TEST_TAURI__.notifications.some(item => item.title === "task-2"));
    assert.deepEqual(await page.evaluate(() => window.__TEST_TAURI__.notifications.map(item => item.title)), ["task-2"]);
    assert.equal(await page.evaluate(() => window.__TEST_TAURI__.badges.at(-1)), 1,
      "two background replies in the same conversation contribute one Dock badge across reconnect");
    assert.equal(bootstraps, 1, "post-bootstrap Retry must not reinitialize the workspace");
    assert.deepEqual(pageErrors, []);
  } finally { blocked.resolve(); await context.close(); }
});

test("retrying Git provisioning resumes status reads and rechecks the current backend", async () => {
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true,
    gitRetryFixture: true,
    initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45129" },
    initialHostPreflight: { gitAvailable: false, platform: "windows" },
    recheckHostPreflight: { gitAvailable: true, gitPath: "git.exe", platform: "windows" },
  });
  try {
    await page.goto(origin);
    const banner = page.getByTestId("host-preflight-status");
    await banner.getByRole("button", { name: "Retry download" }).click();
    await banner.waitFor({ state: "hidden" });
    assert.equal(requests.filter(r => r.command === "host_preflight").length, 1);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("first launch displays actionable Git / Xcode Command Line Tools diagnostic when host Git is absent and clears after Re-check", async () => {
  const { context, page, requests, pageErrors } = await setupContext({
    tauriMode: true,
    initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45126" },
    initialHostPreflight: {
      gitAvailable: false,
      gitError: "Git is required by Pi^n, but macOS /usr/bin/git is an uninstalled Xcode Command Line Tools shim; run `xcode-select --install` or install Git from https://git-scm.com/download/mac.",
      xcodeCltMissing: true,
      platform: "macos",
    },
    recheckHostPreflight: {
      gitAvailable: true,
      gitPath: "/opt/homebrew/bin/git",
      xcodeCltMissing: false,
      platform: "macos",
    },
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const preflightBanner = page.locator('[data-testid="host-preflight-status"]');
    await preflightBanner.waitFor({ state: "visible" });
    const text = await preflightBanner.textContent() || "";
    assert.match(text, /xcode-select --install/);
    assert.match(text, /Xcode Command Line Tools/);

    await preflightBanner.getByRole("button", { name: "Re-check" }).click();
    await preflightBanner.waitFor({ state: "hidden" });
    assert.ok(requests.some(r => r.command === "host_preflight"));
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("macOS split toolbar shares the titlebar with window dragging without shrinking controls", async () => {
  const run = failedReviewSnapshot();
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true, run,
    platformOverride: { platform: "MacIntel", uaPlatform: "macOS", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(`[data-run-id="${run.runId}"]`).click();
    const trigger = page.getByTestId("workspace-changes-trigger");
    await trigger.click();
    const close = page.getByTestId("workspace-changes-close");
    const toolbar = await page.locator(".changes-pane-toolbar").boundingBox();
    const isDragRegion = (x, y) => page.evaluate(([x, y]) =>
      !!document.elementFromPoint(x, y)?.closest("[data-tauri-drag-region]"), [x, y]);
    const button = await close.boundingBox();
    const headerBottom = toolbar.y + toolbar.height;
    assert.equal(toolbar.y, 12);
    assert.equal(headerBottom, 56);
    assert.equal(button.height, 32);
    assert.ok(Math.abs(button.y + button.height / 2 - headerBottom / 2) <= 1,
      "center controls between the window edge and divider, including the drag strip");
    assert.equal(await isDragRegion(toolbar.x + 20, 11), true, "draggable through the full 12px strip");
    assert.equal(await isDragRegion(button.x + 16, 12.5), false, "the drag strip stops at the close button");
    assert.equal(await isDragRegion(toolbar.x - 20, 24), true, "full drag strip above the conversation");
    const splitter = page.locator(".workbench-resizer");
    await splitter.press("Home");
    assert.ok((await page.locator(".changes-pane-toolbar").boundingBox()).x < toolbar.x);
    await page.getByTestId("right-pane-tab-graph").click({ position: { x: 12, y: 1 } });
    await trigger.click();
    await close.click({ position: { x: 16, y: 1 } });
    await close.waitFor({ state: "hidden" });
    const graphToolbar = page.locator(".graph-view-layer .graph-toolbar");
    assert.equal((await graphToolbar.boundingBox()).height, toolbar.height);
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await page.locator(".desktop-titlebar").waitFor({ state: "hidden" });
    assert.equal((await graphToolbar.boundingBox()).height, 52, "fullscreen restores the standard toolbar");
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(false));
    await page.locator(".desktop-titlebar").waitFor();
    await trigger.click();
    await close.click({ position: { x: 16, y: 1 } });
    await splitter.press("Enter");
    await splitter.waitFor({ state: "detached" });
    assert.equal(await isDragRegion(toolbar.x + 20, 24), true, "closing the pane restores the drag strip");
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("macOS sidebar clears traffic lights and preserves typing focus and full width across fullscreen", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: { platform: "MacIntel", uaPlatform: "macOS", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const input = page.locator(".landing-composer textarea");
    const resizer = page.getByRole("separator", { name: "Resize sidebar" });
    const expand = page.getByRole("button", { name: "Expand sidebar" });
    const bar = page.locator(".desktop-titlebar.is-macos");
    const sidebarWidth = () => page.locator(".sidebar").evaluate(el => el.getBoundingClientRect().width);
    const centerY = locator => locator.evaluate(el => {
      const { y, height } = el.getBoundingClientRect();
      return y + height / 2;
    });
    await input.fill("Keep this draft");
    const leftEdges = await page.locator(".sidebar .brand-mark, .sidebar .sidebar-section-title")
      .evaluateAll(items => items.map(item => item.getBoundingClientRect().left));
    assert.deepEqual(leftEdges, [16, 16, 16], "logo and titles align with the native red light's left edge");
    const logo = page.locator(".sidebar .brand-mark");
    const workspaceCenter = await centerY(page.locator(".sidebar .projects-label"));
    const midpoint = (19 + workspaceCenter) / 2;
    assert.equal(await centerY(logo), midpoint, "logo sits halfway between the traffic lights and Workspace");
    assert.equal(await resizer.getAttribute("aria-keyshortcuts"), null);
    await page.keyboard.press("Control+Meta+s");
    assert.equal(await resizer.isVisible(), true, "the old keyboard shortcut no longer toggles the sidebar");
    await resizer.dragTo(page.locator(".app-shell"), { targetPosition: { x: 0, y: 200 } });
    await expand.waitFor();
    assert.equal(await sidebarWidth(), 0);
    assert.equal(await bar.evaluate(el => getComputedStyle(el, "::before").width), "86px", "only the traffic lights retain their backing");
    assert.equal((await page.locator(".landing-page-grid").boundingBox()).x, 0);
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await bar.waitFor({ state: "hidden" });
    assert.equal(await sidebarWidth(), 0);
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(false));
    await bar.waitFor();
    assert.equal(await sidebarWidth(), 0);
    await expand.click();
    await resizer.waitFor();
    assert.equal(await input.inputValue(), "Keep this draft");
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    const conversation = page.locator('[data-run-id="run-desktop-1"]').first();
    await conversation.click();
    await page.locator(".conversation-pane").waitFor();
    const strip = await page.locator(".app-shell").evaluate(shell => {
      const chrome = getComputedStyle(shell.querySelector(".main"));
      return { continuous: chrome.backgroundColor === getComputedStyle(shell.querySelector(".conversation-pane")).backgroundColor,
        corners: [chrome.borderTopLeftRadius, chrome.borderBottomLeftRadius] };
    });
    assert.deepEqual(strip, { continuous: true, corners: ["11px", "11px"] });
    const firstRowInsets = () => page.locator(".initial-query-scroll.conversation-ready .chat-bubble-user").first().evaluate(bubble => {
      const barBottom = document.querySelector(".desktop-titlebar.is-macos")?.getBoundingClientRect().bottom ?? 0;
      const logo = document.querySelector(".sidebar .brand-mark");
      return [logo, bubble].map(el => el.getBoundingClientRect().top - barBottom);
    });
    assert.deepEqual(await firstRowInsets(), [20, 12], "the first message starts 8px above the logo below the native titlebar");
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await bar.waitFor({ state: "hidden" });
    assert.deepEqual(await firstRowInsets(), [24, 24], "fullscreen measures from the window edge");
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(false));
    await bar.waitFor();
    assert.deepEqual(await firstRowInsets(), [20, 12], "leaving fullscreen restores both top edges");
    const edge = await page.locator(".initial-query-scroll").evaluate(scroll => {
      const fade = getComputedStyle(scroll.parentElement, "::after");
      const bar = document.querySelector(".macos-titlebar-drag-region");
      const barBottom = bar.getBoundingClientRect().bottom;
      const line = document.createElement("div");
      line.textContent = "Scrolling conversation";
      line.style.height = "150vh";
      scroll.prepend(line);
      scroll.scrollTop = line.getBoundingClientRect().top - barBottom + 10;
      const hits = document.elementsFromPoint(line.getBoundingClientRect().left + 5, barBottom - 5);
      const underTitlebar = hits[0] === bar && hits.includes(line);
      line.remove();
      return {
        underTitlebar, top: scroll.getBoundingClientRect().top,
        dragBottom: barBottom, fadeHeight: fade.height,
        blur: fade.backdropFilter, gradient: fade.maskImage.includes("linear-gradient"), pointerEvents: fade.pointerEvents,
      };
    });
    assert.deepEqual(edge, { underTitlebar: true, top: 0, dragBottom: 26, fadeHeight: "39px", blur: "blur(2px)", gradient: true, pointerEvents: "none" });
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("macOS Tauri renders a transparent overlay titlebar over full-bleed background, Windows renders a borderless strip, both collapse in fullscreen, and modals stay below the safe area", async () => {
  const macTitlebarHeight = 26;
  const mac = await setupContext({
    tauriMode: true,
    platformOverride: {
      platform: "MacIntel",
      uaPlatform: "macOS",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    },
    initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45127" },
  });
  try {
    await mac.page.goto(origin, { waitUntil: "domcontentloaded" });
    await mac.page.locator(".app-shell.is-tauri-macos").waitFor({ state: "visible" });
    const titlebar = mac.page.locator(".desktop-titlebar.is-macos");
    await titlebar.waitFor({ state: "visible" });
    await mac.page.locator(".desktop-titlebar-drag-region.macos-titlebar-drag-region[data-tauri-drag-region]").waitFor({ state: "visible" });
    assert.equal(await mac.page.locator(".desktop-window-controls").count(), 0);
    assert.deepEqual(await sectionGaps(mac.page), [46, 11, 12]);

    const macLayout = await mac.page.evaluate(() => {
      const bar = document.querySelector(".desktop-titlebar");
      const bgStage = document.querySelector(".landing-background");
      const grid = document.querySelector(".landing-page-grid");
      const appShell = document.querySelector(".app-shell");
      const sidebar = document.querySelector(".sidebar");
      const main = document.querySelector(".main");
      const landingScreen = document.querySelector(".landing-screen");
      const titleContainer = document.querySelector(".landing-title-container");
      const titleRect = titleContainer?.getBoundingClientRect();
      const barCs = bar ? getComputedStyle(bar) : null;
      const topCenterHit = document.elementFromPoint(Math.floor(window.innerWidth / 2), bar.getBoundingClientRect().height / 2);
      const parseGridCenterY = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const period = Number.parseFloat(cs.backgroundSize.split(",")[3]?.trim().split(/\s+/)[1] ?? "0");
        const layerY = cs.backgroundPositionY.split(",")[3]?.trim() ?? "";
        const calcMatch = layerY.match(/calc\(([-0-9.]+)%\s*([+-])\s*([-0-9.]+)px\)/);
        if (calcMatch) {
          const pct = Number.parseFloat(calcMatch[1]) / 100;
          const sign = calcMatch[2] === "-" ? -1 : 1;
          const px = Number.parseFloat(calcMatch[3]) * sign;
          return rect.top + pct * (rect.height - period) + px;
        }
        const pxMatch = layerY.match(/^([-0-9.]+)px$/);
        if (pxMatch) return rect.top + Number.parseFloat(pxMatch[1]);
        return null;
      };
      return {
        viewportHeight: window.innerHeight,
        barHeight: barCs?.height,
        barBorderBottomWidth: barCs?.borderBottomWidth,
        barBackgroundColor: barCs?.backgroundColor,
        barTop: bar?.getBoundingClientRect().top,
        barBottom: bar?.getBoundingClientRect().bottom,
        bgStageTop: bgStage?.getBoundingClientRect().top,
        gridTop: grid?.getBoundingClientRect().top,
        gridCenterY: parseGridCenterY(grid),
        appShellTop: appShell?.getBoundingClientRect().top,
        sidebarTop: sidebar?.getBoundingClientRect().top,
        sidebarRight: sidebar?.getBoundingClientRect().right,
        sidebarControlsTop: sidebar?.querySelector(".sidebar-brand-row").getBoundingClientRect().top,
        gridLeft: grid?.getBoundingClientRect().left,
        sidebarMarginTop: sidebar ? getComputedStyle(sidebar).marginTop : null,
        mainTop: main.getBoundingClientRect().top,
        contentTop: main.getBoundingClientRect().top + parseFloat(getComputedStyle(main).paddingTop),
        landingPaddingTop: landingScreen ? Number.parseFloat(getComputedStyle(landingScreen).paddingTop) : null,
        sloganCenterY: titleRect ? titleRect.top + titleRect.height / 2 : null,
        topCenterIsDragRegion: Boolean(topCenterHit?.closest("[data-tauri-drag-region]")),
        insetVar: getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim(),
      };
    });
    assert.equal(macLayout.barHeight, `${macTitlebarHeight}px`);
    assert.equal(macLayout.barBorderBottomWidth, "0px");
    assert.equal(macLayout.barBackgroundColor, "rgba(0, 0, 0, 0)");
    assert.equal(macLayout.barTop, 0);
    assert.equal(macLayout.barBottom, macTitlebarHeight);
    assert.equal(macLayout.bgStageTop, 0, "landing background extends to the top edge behind the transparent macOS titlebar");
    assert.equal(macLayout.gridTop, 0, "tri-color grid still extends through the transparent macOS titlebar");
    assert.equal(macLayout.gridLeft, macLayout.sidebarRight, "the macOS background starts at the sidebar divider");
    const macCenterShift = macLayout.barBottom / 2;
    assert.equal(macLayout.gridCenterY, macLayout.viewportHeight / 2 + macCenterShift);
    assert.equal(macLayout.appShellTop, 0, "app shell extends to the top edge behind the transparent macOS titlebar");
    assert.equal(macLayout.sidebarTop, 0, "the white sidebar extends behind the traffic lights");
    assert.equal(macLayout.sidebarMarginTop, "0px");
    assert.ok(macLayout.sidebarControlsTop >= macLayout.barBottom, "sidebar controls clear the traffic lights");
    assert.equal(macLayout.mainTop, 0, "the macOS workspace frame reaches the window edge");
    assert.equal(macLayout.contentTop, macLayout.barBottom, "macOS workspace content clears the titlebar");
    assert.equal(macLayout.topCenterIsDragRegion, true, "transparent macOS titlebar remains hit-testable for window dragging");
    assert.equal(macLayout.insetVar, `${macTitlebarHeight}px`);

    // Modal backdrop reserves top padding below the titlebar safe area.
    await mac.page.getByRole("button", { name: "Settings" }).click();
    await mac.page.locator(".modal-backdrop").waitFor({ state: "visible" });
    const modalTopPadding = await mac.page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.querySelector(".modal-backdrop")).paddingTop),
    );
    assert.ok(modalTopPadding >= macTitlebarHeight + 16, `expected at least 16px below the titlebar, got ${modalTopPadding - macTitlebarHeight}px`);
    await mac.page.keyboard.press("Escape");
    await mac.page.locator(".modal-backdrop").waitFor({ state: "hidden" });

    // Entering macOS fullscreen collapses the titlebar and resets the inset to 0px.
    await mac.page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await titlebar.waitFor({ state: "hidden" });
    assert.deepEqual(await sectionGaps(mac.page), [24, 11, 12]);
    const fullscreenLayout = await mac.page.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      const grid = document.querySelector(".landing-page-grid");
      const landingScreen = document.querySelector(".landing-screen");
      const titleContainer = document.querySelector(".landing-title-container");
      const titleRect = titleContainer?.getBoundingClientRect();
      const rect = grid?.getBoundingClientRect();
      const cs = grid ? getComputedStyle(grid) : null;
      const period = cs ? Number.parseFloat(cs.backgroundSize.split(",")[3]?.trim().split(/\s+/)[1] ?? "0") : 0;
      const layerY = cs ? cs.backgroundPositionY.split(",")[3]?.trim() ?? "" : "";
      const calcMatch = layerY.match(/calc\(([-0-9.]+)%\s*([+-])\s*([-0-9.]+)px\)/);
      const gridCenterY = rect && calcMatch
        ? rect.top + (Number.parseFloat(calcMatch[1]) / 100) * (rect.height - period) + Number.parseFloat(calcMatch[3]) * (calcMatch[2] === "-" ? -1 : 1)
        : null;
      return {
        viewportHeight: window.innerHeight,
        bgStageTop: document.querySelector(".landing-background")?.getBoundingClientRect().top,
        gridCenterY,
        landingPaddingTop: landingScreen ? Number.parseFloat(getComputedStyle(landingScreen).paddingTop) : null,
        sloganCenterY: titleRect ? titleRect.top + titleRect.height / 2 : null,
        sidebarTop: sidebar?.getBoundingClientRect().top,
        sidebarMarginTop: sidebar ? getComputedStyle(sidebar).marginTop : null,
        insetVar: getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim(),
      };
    });
    assert.equal(fullscreenLayout.bgStageTop, 0);
    assert.equal(fullscreenLayout.gridCenterY, fullscreenLayout.viewportHeight / 2, "macOS fullscreen returns the grid center to the full viewport midpoint");
    assert.equal(macLayout.landingPaddingTop, fullscreenLayout.landingPaddingTop);
    assert.ok(
      Math.abs((macLayout.sloganCenterY - fullscreenLayout.sloganCenterY) - macCenterShift) < 0.5,
      `macOS slogan shifts by the same ${macCenterShift}px as the grid`,
    );
    assert.equal(fullscreenLayout.sidebarTop, 0, "macOS fullscreen keeps the sidebar flush");
    assert.equal(fullscreenLayout.sidebarMarginTop, "0px");
    assert.equal(fullscreenLayout.insetVar, "0px");

    // Leaving macOS fullscreen can fire `resize` while NSWindowStyleMaskFullScreen
    // is still set, then clear the flag once the Space animation finishes without
    // emitting another resize. The titlebar and inset must still recover.
    await mac.page.evaluate(() => {
      window.dispatchEvent(new Event("resize"));
      setTimeout(() => { window.__TEST_WINDOW__.state.fullscreen = false; }, 200);
    });
    await titlebar.waitFor({ state: "visible" });
    const restoredLayout = await mac.page.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      const grid = document.querySelector(".landing-page-grid");
      const titleContainer = document.querySelector(".landing-title-container");
      const titleRect = titleContainer?.getBoundingClientRect();
      const rect = grid?.getBoundingClientRect();
      const cs = grid ? getComputedStyle(grid) : null;
      const period = cs ? Number.parseFloat(cs.backgroundSize.split(",")[3]?.trim().split(/\s+/)[1] ?? "0") : 0;
      const layerY = cs ? cs.backgroundPositionY.split(",")[3]?.trim() ?? "" : "";
      const calcMatch = layerY.match(/calc\(([-0-9.]+)%\s*([+-])\s*([-0-9.]+)px\)/);
      const gridCenterY = rect && calcMatch
        ? rect.top + (Number.parseFloat(calcMatch[1]) / 100) * (rect.height - period) + Number.parseFloat(calcMatch[3]) * (calcMatch[2] === "-" ? -1 : 1)
        : null;
      return {
        bgStageTop: document.querySelector(".landing-background")?.getBoundingClientRect().top,
        gridCenterY,
        sloganCenterY: titleRect ? titleRect.top + titleRect.height / 2 : null,
        sidebarTop: sidebar?.getBoundingClientRect().top,
        sidebarMarginTop: sidebar ? getComputedStyle(sidebar).marginTop : null,
        insetVar: getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim(),
      };
    });
    assert.equal(restoredLayout.bgStageTop, 0);
    assert.equal(restoredLayout.gridCenterY, macLayout.gridCenterY, "leaving macOS fullscreen restores the content-centered grid origin");
    assert.ok(
      Math.abs(restoredLayout.sloganCenterY - macLayout.sloganCenterY) < 0.5,
      "leaving macOS fullscreen restores the compensated slogan vertical center",
    );
    assert.equal(restoredLayout.sidebarTop, macLayout.sidebarTop);
    assert.equal(restoredLayout.sidebarMarginTop, "0px");
    assert.equal(restoredLayout.insetVar, macLayout.insetVar);
    assert.deepEqual(mac.pageErrors, []);
  } finally {
    await mac.context.close();
  }

  // 2560×1440 logical pixels at 150% scaling on a 4K display.
  const win = await setupContext({
    tauriMode: true,
    viewport: { width: 2560, height: 1440 },
    deviceScaleFactor: 1.5,
    platformOverride: {
      platform: "Win32",
      uaPlatform: "Windows",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    },
    initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45128" },
  });
  try {
    await win.page.goto(origin, { waitUntil: "domcontentloaded" });
    await win.page.locator(".app-shell.is-tauri-windows").waitFor({ state: "visible" });
    const winTitlebar = win.page.locator(".desktop-titlebar.is-windows");
    await winTitlebar.waitFor({ state: "visible" });
    assert.deepEqual(await sectionGaps(win.page), [20, 10, 12]);
    await win.page.locator(".desktop-titlebar-drag-region[data-tauri-drag-region]").waitFor({ state: "visible" });
    assert.equal(await win.page.locator(".app-shell.is-tauri-macos").count(), 0);
    assert.equal(await win.page.locator(".sidebar-resizer").getAttribute("aria-keyshortcuts"), null);
    const icons = winTitlebar.locator(".desktop-window-control > svg");
    const iconWidths = () => icons.evaluateAll(elements => elements.map(svg =>
      svg.getBBox().width * svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
    ));
    assert.equal(await icons.count(), 3);
    assert.ok((await iconWidths()).every(width => width >= 9.5), "caption glyphs should span about 10 logical pixels");

    const winLayout = await win.page.evaluate(() => {
      const bar = document.querySelector(".desktop-titlebar");
      const sidebar = document.querySelector(".sidebar");
      const grid = document.querySelector(".landing-page-grid");
      const barCs = bar ? getComputedStyle(bar) : null;
      const sidebarCs = sidebar ? getComputedStyle(sidebar) : null;
      const rect = grid?.getBoundingClientRect();
      const cs = grid ? getComputedStyle(grid) : null;
      const period = cs ? Number.parseFloat(cs.backgroundSize.split(",")[3]?.trim().split(/\s+/)[1] ?? "0") : 0;
      const layerY = cs ? cs.backgroundPositionY.split(",")[3]?.trim() ?? "" : "";
      const calcMatch = layerY.match(/calc\(([-0-9.]+)%\s*([+-])\s*([-0-9.]+)px\)/);
      const gridCenterY = rect && calcMatch
        ? rect.top + (Number.parseFloat(calcMatch[1]) / 100) * (rect.height - period) + Number.parseFloat(calcMatch[3]) * (calcMatch[2] === "-" ? -1 : 1)
        : null;
      return {
        viewportHeight: window.innerHeight,
        barHeight: barCs?.height,
        barBackgroundColor: barCs?.backgroundColor,
        bgStageTop: document.querySelector(".landing-background")?.getBoundingClientRect().top,
        gridLeft: rect?.left,
        gridCenterY,
        sidebarRight: sidebar?.getBoundingClientRect().right,
        sidebarTop: sidebar?.getBoundingClientRect().top,
        sidebarMarginTop: sidebarCs?.marginTop ?? null,
        insetVar: getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-inset").trim(),
      };
    });
    assert.equal(winLayout.barHeight, "32px");
    assert.equal(await winTitlebar.evaluate(el => getComputedStyle(el).borderBottomWidth), "0px", "the solid Windows titlebar has no divider");
    assert.equal(winLayout.barBackgroundColor, "rgb(255, 255, 255)", "Windows titlebar has a pure white background");
    assert.equal(winLayout.bgStageTop, 32);
    assert.equal(winLayout.gridCenterY, 32 + (winLayout.viewportHeight - 32) / 2, "Windows grid centers vertically on the content area below its titlebar");
    assert.equal(winLayout.gridLeft, winLayout.sidebarRight, "the Windows background starts at the sidebar divider");
    assert.equal(winLayout.sidebarTop, winLayout.bgStageTop, "Windows docks the sidebar directly below its titlebar");
    assert.equal(winLayout.sidebarMarginTop, "0px");
    assert.equal(winLayout.insetVar, "32px");

    await win.page.locator('[data-window-action="minimize"]').click();
    await win.page.locator('[data-window-action="toggle-maximize"]').click();
    await winTitlebar.getByRole("button", { name: "Restore", exact: true }).waitFor();
    assert.ok((await iconWidths())[1] >= 9.5, "restore glyph should use the same visual scale");
    await win.page.locator('[data-window-action="close"]').click();
    await win.page.waitForFunction(() => window.__TEST_WINDOW__.state.calls.length === 3);
    const calls = await win.page.evaluate(() => window.__TEST_WINDOW__.state.calls);
    assert.deepEqual(calls, ["minimize", "toggle_maximize", "close"]);

    await win.page.locator('[data-run-id="run-desktop-1"]').first().click();
    const workbenchBorder = () => win.page.locator(".workbench").evaluate(el => getComputedStyle(el).borderTopStyle);
    assert.equal(await workbenchBorder(), "solid", "only the workbench draws a divider below the solid titlebar");
    await win.page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await winTitlebar.waitFor({ state: "hidden" });
    assert.deepEqual(await sectionGaps(win.page), [20, 10, 12], "without a titlebar the logo uses the web inset");
    assert.equal(await workbenchBorder(), "none", "the divider disappears with the titlebar");
    assert.equal(await win.page.evaluate(() => window.__TEST_WINDOW__.state.shownShells.length), 1, "window state changes must not reveal the window again");
    assert.deepEqual(win.pageErrors, []);
  } finally {
    await win.context.close();
  }
});

test("Windows Mica titlebar exposes the native backdrop and keeps the canvas opaque", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true,
    platformOverride: {
      platform: "Win32",
      uaPlatform: "Windows",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    },
  });
  try {
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.setAttribute("data-windows-titlebar-mica", "");
      }, { once: true });
    });
    await page.goto(origin);
    const bar = page.locator(".desktop-titlebar.is-windows");
    const canvas = page.locator(".app-shell");
    await bar.waitFor();
    await page.locator("html[data-windows-theme-ready]").waitFor();
    const micaBottom = await bar.evaluate(el => el.getBoundingClientRect().bottom);
    const logoTop = await page.locator(".sidebar .brand-mark").evaluate(el => el.getBoundingClientRect().top);
    assert.equal(logoTop - micaBottom, 20, "the logo inset starts at the bottom edge of Mica");
    const themes = () => page.evaluate(() => window.__TEST_WINDOW__.state.themes);
    assert.deepEqual(await themes(), [null], "the window starts in native system mode");
    for (const layer of ["html", "body", "#root", ".app-background-root"]) {
      assert.equal(await page.locator(layer).evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", layer);
    }
    await page.emulateMedia({ colorScheme: "light" });
    const control = bar.getByRole("button", { name: "Minimize" });
    const lightControlColor = await control.evaluate(el => getComputedStyle(el).color);
    const titlebarImage = () => bar.evaluate(el => getComputedStyle(el).backgroundImage);
    assert.equal(await titlebarImage(), "linear-gradient(rgba(255, 255, 255, 0.1), rgba(255, 255, 255, 0.5))",
      "light Mica keeps the wallpaper tint and brightens toward the canvas");
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    assert.equal(await bar.evaluate(el => getComputedStyle(el).borderBottomWidth), "0px", "Mica titlebar has no bottom divider");
    await page.locator('[data-run-id="run-desktop-1"]').first().click();
    assert.equal(await page.locator(".workbench").evaluate(el => getComputedStyle(el).borderTopStyle), "solid",
      "only the workbench draws a divider below Mica");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    const darkCanvas = await canvas.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(darkCanvas, "rgb(255, 255, 255)");
    assert.notEqual(darkCanvas, "rgba(0, 0, 0, 0)");
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", "dark Mica remains visible");
    assert.equal(await titlebarImage(), "none", "dark Mica has no white highlight");
    await page.waitForFunction(light => getComputedStyle(document.querySelector('.desktop-window-control')).color !== light, lightControlColor);
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    assert.equal(await canvas.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)");
    assert.deepEqual(await themes(), [null], "OS changes must not pin the window to a manual theme");

    // Let the whole crossfade run before Windows acknowledges the new tint.
    await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" });
    await page.evaluate(() => { window.__TEST_WINDOW__.pendingTheme = Promise.withResolvers(); });
    await page.locator(".sidebar-theme-btn").click();
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.themes.at(-1) === "dark");
    await page.locator("html.dark:not(.theme-transition)").waitFor();
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)",
      "the titlebar must stay transparent while the native tint is pending");
    await page.evaluate(() => window.__TEST_WINDOW__.pendingTheme.resolve());
    await page.locator("html.dark[data-windows-theme-ready]").waitFor();
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    await page.reload();
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.shownShells.length === 1);
    assert.deepEqual(await themes(), ["dark"], "apply the saved tint before revealing the window");
    assert.deepEqual(await page.evaluate(() => window.__TEST_WINDOW__.state.backgrounds),
      { window: "#1c1c1e" }, "keep the Mica webview transparent over a dark resize background");
    await page.evaluate(() => { window.__TEST_WINDOW__.state.failTheme = true; });
    await page.locator(".sidebar-theme-btn").click();
    await page.waitForFunction(() => window.__TEST_WINDOW__.state.themes.at(-1) === "light");
    await page.locator("html:not([data-windows-theme-ready])").waitFor();
    assert.equal(await bar.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)", "fall back to an opaque bar on IPC failure");
    assert.equal(await titlebarImage(), "none", "the fallback stays solid");
    await page.evaluate(() => window.__TEST_WINDOW__.setFullscreen(true));
    await bar.waitFor({ state: "hidden" });
    assert.equal(await canvas.evaluate(el => el.getBoundingClientRect().top), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

for (const [platform, uaPlatform] of [["MacIntel", "macOS"], ["Win32", "Windows"]]) {
  test(`${uaPlatform} native resize backgrounds follow the system and manual theme`, async () => {
    const { context, page, pageErrors } = await setupContext({
      tauriMode: true,
      platformOverride: { platform, uaPlatform, userAgent: `Mozilla/5.0 (${platform})` },
    });
    try {
      const waitForBackgrounds = color => page.waitForFunction(expected => {
        const { backgrounds } = window.__TEST_WINDOW__.state;
        return backgrounds.window === expected && backgrounds.webview === expected;
      }, color);
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(origin);
      await page.locator(".sidebar-theme-btn").waitFor();
      await waitForBackgrounds("#ffffff");
      await page.emulateMedia({ colorScheme: "dark" });
      await waitForBackgrounds("#1c1c1e");
      await page.locator(".sidebar-theme-btn").click();
      await waitForBackgrounds("#ffffff");
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });

  test(`SettingsModal keep screen on is opt-in, immediate and reversible on ${uaPlatform}`, async () => {
    const { context, page, pageErrors } = await setupContext({
      tauriMode: true,
      platformOverride: { platform, uaPlatform, userAgent: `Mozilla/5.0 (${uaPlatform})` },
      initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45129" },
      autostartConfig: {},
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const open = page.getByRole("button", { name: "Settings", exact: true });
      const toggle = page.getByRole("checkbox", { name: /Keep screen on/ });
      await open.click();
      await page.locator('[data-testid="keep-awake-toggle"]:enabled').waitFor();
      const desktopRows = page.locator(".autostart-settings > .settings-group-surface > .settings-toggle-row");
      assert.deepEqual(await desktopRows.evaluateAll(rows => rows.map((row, i) => {
        const previous = rows[i - 1];
        const gap = previous ? row.getBoundingClientRect().top - previous.getBoundingClientRect().bottom : 0;
        return [Math.round(gap), getComputedStyle(row).borderRadius];
      })), Array(4).fill([0, "0px"]), "appearance, language, launch and keep-awake share one continuous group");
      assert.equal(await toggle.isChecked(), false);
      await toggle.check();
      assert.equal(await page.evaluate(() => window.__TEST_TAURI__.keepAwake.enabled), true);
      await page.locator(".settings-cancel-btn").click();
      await page.evaluate(() => { window.__TEST_TAURI__.keepAwake.failRead = true; });
      await open.click();
      const alert = page.locator('.autostart-settings [role="alert"]');
      await alert.waitFor();
      assert.match(await alert.innerText(), /Could not read or change the keep-screen-on setting/);
      assert.equal(await toggle.isDisabled(), true);
      await page.evaluate(() => { window.__TEST_TAURI__.keepAwake.failRead = false; });
      await alert.getByRole("button", { name: "Retry" }).click();
      await page.locator('[data-testid="keep-awake-toggle"]:enabled').waitFor();
      assert.equal(await toggle.isChecked(), true);
      assert.equal(await page.evaluate(() => window.__TEST_TAURI__.invokedCommands.filter(cmd => cmd === "set_keep_awake").length), 1);
      await page.evaluate(() => { window.__TEST_TAURI__.keepAwake.failWrite = true; });
      await toggle.click();
      await alert.waitFor();
      assert.match(await alert.innerText(), /Could not read or change the keep-screen-on setting/);
      assert.equal(await toggle.isChecked(), true);
      await page.evaluate(() => { window.__TEST_TAURI__.keepAwake.failWrite = false; });
      await toggle.uncheck();
      assert.equal(await page.evaluate(() => window.__TEST_TAURI__.keepAwake.enabled), false);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });
}

test("SettingsModal loads Markdown only for release notes and keeps updates usable if it fails", async () => {
  const { context, page, pageErrors } = await setupContext({ tauriMode: true, autostartConfig: {} });
  try {
    const renderer = /\/src\/components\/MarkdownRenderer\.tsx(?:\?.*)?$/;
    let requests = 0;
    await page.route(renderer, route => {
      requests++;
      return route.fulfill({ status: 503, body: "offline" });
    });
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const section = page.locator(".update-settings");
    await section.getByText(/up to date/).waitFor();
    assert.equal(requests, 0);

    const body = "### Changes\n\n- **Faster** <em>builds</em>";
    await page.evaluate(body => {
      window.__TEST_TAURI__.checkUpdate = () => ({ rid: 1, currentVersion: "2.0.0", version: "2.1.0", body });
    }, body);
    const check = section.getByRole("button", { name: "Check for updates" });
    const blocked = page.waitForResponse(renderer);
    await check.click();
    assert.equal((await blocked).status(), 503);
    const notes = section.locator(".update-settings-notes .markdown-content");
    assert.equal(await notes.textContent(), body);
    assert.equal(await notes.locator("em").count(), 0);
    assert.ok(await section.getByRole("button", { name: "Install & Restart" }).isEnabled());
    await page.evaluate(() => { delete window.__TEST_TAURI__.checkUpdate; });
    await check.click();
    await section.getByText(/up to date/).waitFor();
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("SettingsModal update checks preserve layout and scrolled Markdown release notes", async () => {
  const { context, page, pageErrors } = await setupContext({ tauriMode: true, autostartConfig: {} });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const section = page.locator(".update-settings");
    await section.getByText(/up to date/).waitFor();
    await page.locator(".settings-nav").getByText("Updates", { exact: true }).click();
    await page.evaluate(() => {
      const mock = window.__TEST_TAURI__;
      mock.checkUpdate = () => new Promise((resolve, reject) => {
        mock.finishCheck = result => result?.error ? reject(result.error) : resolve(result);
      });
    });
    const check = section.getByRole("button", { name: "Check for updates" });
    const layout = async () => [await section.boundingBox(), await check.boundingBox()];
    const refresh = async result => {
      const before = await layout();
      const previous = await section.innerText();
      await check.click();
      await page.waitForFunction(() => !!window.__TEST_TAURI__.finishCheck);
      assert.equal(await check.getAttribute("aria-busy"), "true");
      assert.equal(await section.innerText(), previous);
      assert.deepEqual(await layout(), before);
      await page.evaluate(result => {
        window.__TEST_TAURI__.finishCheck(result);
        delete window.__TEST_TAURI__.finishCheck;
      }, result);
      await section.locator(".update-settings-check-btn:enabled").waitFor();
    };
    const initial = await layout();
    await refresh(null);
    assert.deepEqual(await layout(), initial);
    await refresh({ error: "Network unavailable" });
    await section.getByRole("alert").waitFor();
    const release = {
      rid: 1, currentVersion: "2.0.0", version: "2.1.0",
      body: "### Changes\n\n" + "- **Faster** `builds` via [CI](https://github.com/)\n".repeat(30),
    };
    await refresh(release);
    const notes = section.locator(".markdown-content");
    await notes.getByRole("heading", { name: "Changes" }).waitFor();
    assert.equal(await notes.locator("li strong").first().innerText(), "Faster");
    assert.equal(await notes.locator("li code").first().innerText(), "builds");
    assert.equal(await notes.locator("a").first().getAttribute("rel"), "noopener noreferrer");
    await notes.evaluate(el => { el.scrollTop = 100; });
    const before = await layout();
    await refresh(release);
    assert.deepEqual(await layout(), before);
    assert.equal(await notes.evaluate(el => el.scrollTop), 100);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("SettingsModal launch-at-login reads OS state, survives unrelated config save failure, rolls back errors, and cleans up on close", async () => {
  const { context, page, pageErrors } = await setupContext({
    tauriMode: true,
    initialBackendResult: { kind: "ok", value: "http://127.0.0.1:45129" },
    autostartConfig: { initialEnabled: false },
    saveConfigError: "Simulated unrelated backend config failure",
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__TEST_EVENT_SOURCES__.some(es => es.readyState === 1));

    // Open Settings and verify initial OS registration (false) is read without localStorage.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const toggle = page.getByRole("checkbox", { name: /Launch at login/ });
    await toggle.waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="autostart-toggle"]');
      return el && !el.disabled;
    });
    assert.equal(await toggle.isChecked(), false);

    // Enable launch-at-login immediately via OS plugin.
    await toggle.check();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="autostart-toggle"]');
      return el && !el.disabled && el.getAttribute("aria-busy") !== "true" && el.checked === true;
    });
    assert.equal(await page.evaluate(() => window.__TEST_TAURI__.autostart.enabled), true);

    // Trigger an unrelated config save failure: OS preference must NOT be lost.
    await page.locator(".save-config-btn").click();
    const saveError = page.locator(".settings-save-error");
    await saveError.waitFor({ state: "visible" });
    assert.match(await saveError.textContent(), /Simulated unrelated backend config failure/);
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await page.evaluate(() => window.__TEST_TAURI__.autostart.enabled), true);

    // Simulate OS disable error: toggle must roll back to checked and display visible alert.
    await page.evaluate(() => window.__TEST_TAURI__.setAutostart({ failDisable: "Permission denied removing Login Item" }));
    await toggle.click();
    const alert = page.locator(".autostart-settings-alert[role='alert']");
    await alert.waitFor({ state: "visible" });
    assert.match(await alert.textContent() || "", /Permission denied/);
    assert.equal(await toggle.isChecked(), true, "failed disable must roll back checkbox to OS state");

    // Clear failure, disable cleanly, and verify OS state.
    await page.evaluate(() => window.__TEST_TAURI__.setAutostart({ failDisable: null }));
    await toggle.uncheck();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="autostart-toggle"]');
      return el && !el.disabled && el.getAttribute("aria-busy") !== "true" && el.checked === false;
    });
    assert.equal(await page.evaluate(() => window.__TEST_TAURI__.autostart.enabled), false);

    // Close modal (Cancel) and reopen with a held OS read to verify unmount/close race cleanup.
    await page.locator(".settings-cancel-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });

    const callsBeforeCloseHold = await page.evaluate(() => ({ ...window.__TEST_TAURI__.autostart.calls }));
    await page.evaluate(() => window.__TEST_TAURI__.setAutostart({ holdRead: true }));
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await toggle.waitFor({ state: "visible" });
    assert.equal(await toggle.isDisabled(), true, "toggle stays disabled while OS state is loading");

    // Close modal before the OS read resolves, then resolve the late promise while closed.
    await page.locator(".settings-cancel-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.evaluate(() => window.__TEST_TAURI__.resolveAutostartReads(true));
    await page.waitForTimeout(100);

    // No enable/disable mutations may fire while the modal is closed.
    const callsAfterClosedResolve = await page.evaluate(() => ({ ...window.__TEST_TAURI__.autostart.calls }));
    assert.equal(callsAfterClosedResolve.enable, callsBeforeCloseHold.enable);
    assert.equal(callsAfterClosedResolve.disable, callsBeforeCloseHold.disable);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
