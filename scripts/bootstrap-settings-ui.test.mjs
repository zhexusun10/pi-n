import { fixtureFileChanges, fixtureSummaries, fixtureSummary as summary } from "./fixtures/current-api.mjs";
import { homeFixture, planningActivity, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { emptyMcpCatalog, fixturePoll, completeFrame, missingRun, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test, { before, after, describe } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

// Real App/browser, deliberately stalled API transport; no credentials or data.
let server, browser, origin;
const repository = "/responsiveness";
const config = { repository, model: "test/old", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
const info = { path: repository, name: "Responsiveness", branch: "main", clean: true, head: "" };
const empty = homeFixture();

const fast = { ...empty, ...settledFixture("fast", 1), config, phase: "completed", originalGoal: "Available conversation", graph: empty.graph };
const directOpened = { type: "direct_opened", sequence: 1, timestamp: 1 };
function admittedDirect(runId, goal, cursor = 1, paused = false) {
  const observation = runFixture(runId, cursor, paused
    ? { direct: "resume", canResume: true, allow: ["resume"] }
    : { direct: "none", active: true, live: true,
        workbench: { directStop: { directStartIndex: 0, directStartSequence: cursor } } });
  return { ...empty, ...observation, config, planType: "serial", phase: paused ? "paused" : "running", paused,
    originalGoal: goal, graph: { nodes: [{ id: "task", task: goal }], edges: [] },
    nodes: { task: { status: "waiting", revision: 1, ...(paused ? { canResume: true } : { pendingWork: "dispatch" }) } },
    events: [directOpened, ...(cursor === 1 ? [] : [{ type: "paused", paused, sequence: cursor, timestamp: cursor }])] };
}
const continueAgent = page => page.getByRole("button", { name: "Continue this agent (without adding a message)", exact: true });
const openingCommand = mode => mode === "serial" ? "start_direct" : "plan_goal_stream";
const openingRequest = ({ command }) => ["start_direct", "plan_goal_stream"].includes(command);

const bootstrap = { config, snapshot: fast, runs: ["fast"], conversations: [summary(fast)], repositoryInfo: info, dataPath: "/mock", envOverrides: {} };
const catalog = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], warning: null,
  models: [
    { id: "old", thinkingLevels: ["off", "low", "high"], thinkingLevelFallbacks: { minimal: "low", medium: "high", xhigh: "high", max: "high" } },
    { id: "new", thinkingLevels: ["low", "high", "max"], thinkingLevelFallbacks: { off: "low", minimal: "low", medium: "high", xhigh: "max" } },
    { id: "plain", thinkingLevels: ["off"], thinkingLevelFallbacks: { minimal: "off", low: "off", medium: "off", high: "off", xhigh: "off", max: "off" } },
  ].map(model => ({ provider: "test", name: model.id, api: "mock", contextWindow: 1000, available: true, ...model })) };

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-bootstrap-settings", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null } });
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

describe("bootstrap settings", { concurrency: 2 }, () => {

async function app(handler, projects = [{ id: repository, path: repository, name: "Responsiveness", lastOpened: 1 }], cachedRuns, connectedEvents = false, reducedMotion = "reduce", storageHints = {}, { mockClock = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US", reducedMotion });
  await context.addInitScript(({ projects, config, cachedRuns, connectedEvents, storageHints }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_data_path", "/mock");
    const scoped = key => ["pi_n_workspace_runs", "pi_n_run_labels", "pi_n_run_modes", "pi_n_config"].includes(key)
      ? `pi-n-format-v1:/mock:${key}` : key;
    if (projects !== null) localStorage.setItem("pi_n_projects", JSON.stringify(projects));
    if (cachedRuns) localStorage.setItem(scoped("pi_n_workspace_runs"), JSON.stringify(cachedRuns));
    localStorage.setItem(scoped("pi_n_config"), JSON.stringify({ ...config, model: "stale/browser-model" }));
    for (const [key, value] of Object.entries(storageHints)) localStorage.setItem(scoped(key), JSON.stringify(value));
    if (connectedEvents) {
      // Connected but silent: only watchdog reads can discover durable changes.
      window.EventSource = class extends EventTarget {
        static CLOSED = 2;
        constructor() {
          super();
          window.runtimeEvents = this;
          this.readyState = 0;
          setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
        }
        close() { this.readyState = 2; }
      };
    }
  }, { projects, config, cachedRuns, connectedEvents, storageHints });
  const errors = [], calls = [];
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    calls.push({ command, body });
    if (await handler(route, command, body)) return;
    const defaults = { bootstrap, history: fast, snapshot: fast, load_run: fast, snapshot_if_changed: fixturePoll(body, fast),
      conversation_catalog: bootstrap.conversations, conversation_revisions: body.runIds?.map(() => 1),
      get_execution_output: { runId: body.runId, executionId: body.executionId, content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: true, status: "completed" },
      get_file_changes: fixtureFileChanges(body),
      repository_status: { repository, valid: true, error: null }, list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
      storage_usage: { dataBytes: 1024, workspaceBytes: 0, engineBytes: 0, partial: false },
      provider_auth: catalog, extension_command: { instance: body.workbenchSessionId ?? "standalone", commands: [] }, pi_extensions:
        body.operation === "mcp_catalog" ? emptyMcpCatalog : { globalDirectory: "mock", extensions: [] } };
    if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
    await route.fulfill({ headers: connectedEvents ? { "x-pi-n-events": "1" } : {}, json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(20_000);
  // Cold Vite transforms can be slower than an individual UI action when
  // several browser suites run in parallel; this is not an app latency check.
  page.setDefaultNavigationTimeout(20_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    if (mockClock) await page.clock.install();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    return { context, page, errors, calls };
  } catch (error) {
    await context.close();
    throw error;
  }
}
const roleField = (page, index = 0, name = "Model") => page.locator(".role-model-group").nth(index).getByRole("combobox", { name, exact: true });
const modelValue = (page, index) => roleField(page, index).getAttribute("value");
async function choose(field, value) {
  await field.click();
  await field.page().getByRole("listbox").locator(`[role="option"][data-value="${value}"]`).click();
}
async function choices(field) {
  await field.click();
  const list = field.page().getByRole("listbox");
  await list.waitFor();
  const values = await list.getByRole("option", { disabled: false }).evaluateAll(options => options.map(o => o.dataset.value).filter(Boolean));
  await field.press("Escape");
  return values;
}
async function openSettings(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-modal").waitFor();
  await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);
}
async function until(check) {
  const end = Date.now() + 20_000;
  while (!await check()) { assert.ok(Date.now() < end, "expected request/state did not arrive"); await new Promise(completed => setTimeout(completed, 20)); }
}

// Sanitized shape of the reported Run: a decided Graph with a later Planner
// turn, many settled attempts, and an old `running` phase without live workers.
function recoveryGraph(status = "running") {
  const runId = "93bf2c6a-df98-4fb5-9146-63c7291f99c2";
  const planning = { planningId: "graph-followup", runId, repository, status, planType: "graph",
    createdAt: 2, goal: "Continue the existing graph", roles: {}, modelDuration: 0, totalPlanningDuration: 0 };
  const graph = { nodes: Array.from({ length: 80 }, (_, i) => ({ id: `task-${i}`, task: `Task ${i}` })), edges: [] };
  return { ...empty, ...runFixture(runId, 2, status === "running" ? planningActivity : {}), config, phase: "running", planType: "graph", approved: true, originalGoal: "Existing large graph", graph,
    planningId: planning.planningId, planning,
    nodes: Object.fromEntries(graph.nodes.map(node => [node.id, { status: "completed", revision: 2 }])),
    executions: Array.from({ length: 148 }, (_, i) => ({ id: `attempt-${i}`, node: `task-${i % 80}`, status: "success", output: "", startedAt: 1, endedAt: 2 })),
    events: [{ type: "planning_started", sequence: 1, timestamp: 1, plan_type: "graph" }, { type: "routed", sequence: 2, timestamp: 2, plan_type: "graph" }] };
}

function planningPage(body, planningId) {
  const content = body.offset ? "" : JSON.stringify({ type: "message_update", assistantMessageEvent: {
    type: "text_delta", delta: "Recovered Graph follow-up" } }) + "\n";
  const totalBytes = Buffer.byteLength(JSON.stringify({ type: "message_update", assistantMessageEvent: {
    type: "text_delta", delta: "Recovered Graph follow-up" } }) + "\n");
  return { planningId, role: "planner", content, startOffset: body.offset || 0, nextOffset: totalBytes, totalBytes, complete: true, running: true };
}

const recoveryBootstrap = snapshot => ({ ...bootstrap, snapshot: empty, runs: [snapshot.runId],
  conversations: [summary(snapshot)] });

test("only 3.0.0 shows the previous data folder once after a store switch", async () => {
  let version = "3.0.0";
  let previousDataPath;
  const { context, page, errors } = await app(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, previousDataPath } } });
    return true;
  });
  try {
    // Substitute the build's package version, never a runtime preference.
    await page.route(/\/package\.json(?:\?|$)/, route => route.fulfill({
      contentType: "text/javascript", body: `export const version = ${JSON.stringify(version)};`,
    }));
    const dialog = page.getByRole("alertdialog", { name: "Welcome to Piⁿ 3.0" });
    const reload = async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      // The sidebar is collapsed at the narrow viewport used below.
      await page.getByText("Available conversation", { exact: true }).first().waitFor({ state: "attached" });
    };
    await reload();
    assert.equal(await dialog.count(), 0, "no switch on a clean install");
    previousDataPath = "C:\\Users\\测试\\Pi data\\" + "long-folder-".repeat(12);
    for (version of ["2.9.1", "3.0.0-rc.1", "3.0.1", "3.1.0", "4.0.0"]) {
      await reload();
      assert.equal(await dialog.count(), 0, version);
    }
    version = "3.0.0";
    await reload();
    await dialog.waitFor();
    const done = dialog.getByRole("button", { name: "Got it" });
    assert.equal(await dialog.locator("code").textContent(), previousDataPath);
    assert.equal(await dialog.getByRole("button").count(), 2);
    assert.ok(await dialog.locator("h2 svg path").evaluateAll(paths =>
      paths.length > 0 && paths.every(p => p.getAttribute("fill") === "currentColor")));
    assert.ok((await dialog.boundingBox()).width > 480);
    assert.equal(await done.evaluate(el => getComputedStyle(el).outlineStyle), "none");
    await page.setViewportSize({ width: 390, height: 650 });
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async text => { window.copied = text; } },
    }));
    await dialog.getByRole("button", { name: "Copy path" }).click();
    await dialog.getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(await page.evaluate(() => window.copied), previousDataPath);
    await page.keyboard.press("Tab");
    assert.ok(await done.evaluate(el => document.activeElement === el && getComputedStyle(el).outlineStyle === "none"));
    await done.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await reload();
    assert.equal(await dialog.count(), 0, "acknowledgement survives a reload");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Desktop appearance follows system changes until a saved or sidebar override", async () => {
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command !== "save_config") return false;
    assert.equal("theme" in body.config, false);
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: body.config } } });
    return true;
  });
  const desktop = page.getByRole("region", { name: "Desktop settings" });
  const option = name => desktop.getByRole("radio", { name, exact: true });
  const mode = async dark => {
    await page.waitForFunction(expected => document.documentElement.classList.contains("dark") === expected, dark);
    const toggle = page.getByRole("button", { name: dark ? "Switch to light mode" : "Switch to dark mode" });
    await toggle.locator(dark ? "svg.lucide-moon" : "svg.lucide-sun").waitFor();
  };
  const save = async () => {
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "hidden" });
  };
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await mode(true);
    await openSettings(page);
    assert.ok(await option("Follow system").isChecked());
    await option("Light").check();
    await page.locator(".settings-cancel-btn").click();
    await mode(true);
    await openSettings(page);
    assert.ok(await option("Follow system").isChecked());
    await option("Light").check();
    await save();
    await mode(false);
    await page.reload();
    await mode(false);
    await page.locator(".sidebar-theme-btn").click();
    await page.emulateMedia({ colorScheme: "light" });
    await mode(true);
    await openSettings(page);
    assert.ok(await option("Dark").isChecked());
    await option("Follow system").check();
    await save();
    await mode(false);
    await page.emulateMedia({ colorScheme: "dark" });
    await mode(true);
    await page.reload();
    await mode(true);
    await page.locator(".sidebar-theme-btn").click();
    await mode(false);
    await openSettings(page);
    assert.ok(await option("Light").isChecked());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Settings sidebar follows scrolling without rewriting form controls", async () => {
  const { context, page } = await app(async () => false);
  try {
    await openSettings(page);
    const ui = page.locator('section[aria-labelledby="ui-settings-title"]');
    await ui.evaluate(section => {
      window.inputChanges = [];
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.target instanceof HTMLInputElement) window.inputChanges.push(record.attributeName);
        }
      });
      observer.observe(section, { subtree: true, attributes: true });
      section.scrollIntoView({ block: "start" });
    });
    await until(async () => await page.locator('.settings-nav [aria-current="location"]').innerText() === "UI");
    assert.deepEqual(await page.evaluate(() => window.inputChanges), []);
  } finally { await context.close(); }
});

for (const motion of ["reduce", "no-preference"]) test(
  `Settings sidebar keeps Updates in view while Integrations loads (motion: ${motion})`, async () => {
  const integrations = Promise.withResolvers();
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "provider_auth" || body.operation !== "a2a_settings") return false;
    await integrations.promise;
    await route.fulfill({ json: { result: { ...a2aView, enabled: true } } });
    return true;
  }, undefined, undefined, false, motion, {}, { mockClock: false });
  try {
    await openSettings(page);
    const active = page.locator('.settings-nav [aria-current="location"]');
    await page.locator('.settings-nav').getByRole('button', { name: 'Updates' }).click();
    const pane = page.locator('.settings-sections');
    const updateTop = () => pane.evaluate(el => el.querySelector('#update-settings-title').getBoundingClientRect().top
      - el.getBoundingClientRect().top);
    // Updates and Storage fit together at the bottom in this viewport.
    await until(() => pane.evaluate(el => el.scrollHeight - el.clientHeight === el.scrollTop));
    const before = await updateTop();
    assert.ok(before >= 0 && before < await pane.evaluate(el => el.clientHeight));
    integrations.resolve();
    await until(() => page.locator('.a2a-settings .settings-reveal').evaluate(el => getComputedStyle(el).opacity === "1"));
    await until(async () => Math.abs(await updateTop() - before) <= 1);
    assert.equal(await active.innerText(), 'Updates');
    await pane.hover();
    await page.mouse.wheel(0, -10000);
    await until(async () => await active.innerText() === 'Provider');
  } finally { integrations.resolve(); await context.close(); }
});

test("Storage measures usage on demand and refreshes without changing settings", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let scans = 0;
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command !== "storage_usage") return false;
    scans++;
    if (scans === 1) await first.promise;
    if (scans === 2) {
      await second.promise;
      await route.fulfill({ status: 500, json: { error: "Unavailable" } });
    } else {
      const result = scans === 1
        ? { dataBytes: 256 * 2 ** 20, workspaceBytes: 2 ** 30, engineBytes: 256 * 2 ** 20, partial: false }
        : { dataBytes: 1536, workspaceBytes: 0, engineBytes: 0, partial: true };
      await route.fulfill({ json: { result } });
    }
    return true;
  });
  try {
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } }));
    await openSettings(page);
    assert.equal(scans, 0);
    const card = page.getByRole("region", { name: "Storage" });
    const refresh = card.getByRole("button", { name: "Refresh storage usage" });
    await card.evaluate(section => {
      const pane = section.closest(".settings-sections");
      pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().bottom - 100;
    });
    await until(() => scans === 1);
    assert.ok(await card.evaluate(section => section.getBoundingClientRect().top >
      section.closest(".settings-sections").getBoundingClientRect().bottom), "scan starts just before Storage enters view");
    await page.getByRole("navigation").getByRole("button", { name: "Storage", exact: true }).click();
    const layout = () => card.evaluate(section => [...section.querySelectorAll("strong, button, code")].map(el => el.getBoundingClientRect().top));
    const loadingLayout = await layout();
    assert.equal(await refresh.isDisabled(), true);
    await card.getByRole("button", { name: "Copy path" }).click();
    await until(async () => await page.evaluate(() => window.copied) === "/mock");
    first.resolve();
    await card.getByText("About 1.5 GB used").waitFor();
    assert.deepEqual(await layout(), loadingLayout, "the usage breakdown must not move the total, path or buttons");
    assert.match(await card.innerText(), /Data 256.0 MB · Private workspaces 1.0 GB · Engine cache 256.0 MB/);
    const previous = await card.innerText();
    const position = await refresh.boundingBox();
    await refresh.click();
    await until(() => scans === 2);
    assert.equal(await refresh.getAttribute("aria-busy"), "true");
    assert.equal(await card.innerText(), previous);
    assert.deepEqual(await refresh.boundingBox(), position);
    second.resolve();
    await card.getByText("Storage usage unavailable").waitFor();
    assert.deepEqual(await layout(), loadingLayout, "a failed scan must not collapse the breakdown row");
    await refresh.click();
    await card.getByText("1.5 KB counted · Some files excluded").waitFor();
    assert.equal(scans, 3);
    assert.equal(calls.some(({ command }) => command === "save_config"), false);
    assert.deepEqual(errors, []);
  } finally { first.resolve(); second.resolve(); await context.close(); }
});

const a2aView = {
  configFile: '/agent/a2a.json', agents: ['reviewer', 'qa'],
  serve: "'/Test App/node' '/Test App/engine/entrypoint.mjs' a2a serve --cwd .",
  cardUrl: 'http://127.0.0.1:8790/.well-known/agent-card.json',
};

async function integrationsPage(handleA2a, reducedMotion = 'reduce') {
  const ui = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    if (body.operation === 'a2a_settings' || body.operation === 'configure_a2a') {
      await handleA2a(route, body);
      return true;
    }
    if (body.operation !== 'acp_settings') return false;
    await route.fulfill({ json: { result: { settings: { enabled: false } } } });
    return true;
  }, undefined, undefined, false, reducedMotion);
  const { page } = ui;
  await openSettings(page);
  await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
  const card = page.getByRole('region', { name: 'Integrations' });
  const setup = card.getByRole('checkbox', { name: 'Enable A2A access' });
  await setup.waitFor();
  await until(() => setup.isEnabled());
  return { ...ui, card, setup };
}

async function radiusPhone(handler = async () => false, reducedMotion = "reduce", options) {
  const client = await app(handler, undefined, undefined, false, reducedMotion, {}, options);
  const { page, context } = client;
  try {
    await page.setViewportSize({ width: 390, height: 820 });
    await context.route("https://workbench.invalid/**", async route => {
      const { pathname, search } = new URL(route.request().url());
      if (pathname.startsWith("/api/")) return route.fallback();
      const response = await route.fetch({ url: origin + pathname + search });
      await route.fulfill({ response });
    });
    await context.route("https://radius.earendil.com/test", route => route.fulfill({
      contentType: "text/html",
      body: `<!DOCTYPE html><style>body{margin:0}iframe{width:100vw;height:100vh;border:none}
          header{position:fixed;inset:0 0 auto 48px;height:56px;background:white;z-index:1}</style>
        <header>Piⁿ - Studio</header>
        <script>
          window.onmessage = e => {
            if (e.data?.message?.kind !== "hello") return;
            let sequence = 0;
            window.layout = x => {
              document.querySelector('header').style.left = x + 'px';
              e.source.postMessage({ channel: "pi-host", message: {
                kind: sequence ? "values" : "hello", version: 1, sequence: ++sequence,
                values: { titlebarArea: { x: 164, y: 8, height: 48, width: 108 }, insets: { top: 56 },
                  linkBase: location.origin + '/pi/test/server',
                  regions: x ? [{ id: "pi-phone-switcher", x, y: 18, width: 108, height: 28 }] : [] },
              } }, e.origin);
            };
            window.layout(48);
          };
        </script><iframe src="https://workbench.invalid/"></iframe>`,
    }));
    await page.goto("https://radius.earendil.com/test", { waitUntil: "domcontentloaded" });
    const frame = page.frameLocator("iframe");
    await frame.locator(".landing-screen .prompt-box-model-trigger-name").first().waitFor();
    await frame.locator('html[data-radius-shell]').waitFor({ state: 'attached' });
    await until(async () => await frame.locator('html').evaluate(el => el.style.getPropertyValue('--radius-top')) === '56px');
    return { ...client, frame, toggle: frame.locator(".radius-sidebar-toggle") };
  } catch (error) {
    await context.close();
    throw error;
  }
}

test("Radius acknowledges repeated host greetings without rolling back layout and uses the departure port", async () => {
  const { page, context, frame, toggle } = await radiusPhone();
  try {
    await page.evaluate(() => {
      window.layout(95); // values #2
      const channel = new MessageChannel();
      channel.port1.onmessage = e => { window.departure = e.data; };
      window.addEventListener("message", e => {
        if (e.data?.message?.kind === "ready") window.ready = e.data.message.sequence;
      });
      document.querySelector("iframe").contentWindow.postMessage({ channel: "pi-host", message: {
        kind: "hello", version: 1, sequence: 1, capabilities: [], values: { insets: { top: 10 } },
      } }, "https://workbench.invalid", [channel.port2]);
    });
    await until(() => page.evaluate(() => window.ready === 2));
    assert.equal((await toggle.boundingBox()).x, 55);
    await frame.locator("html").evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    await until(() => page.evaluate(() => !!window.departure));
    assert.deepEqual(await page.evaluate(() => window.departure), { channel: "pi-host", message: { kind: "bye", version: 1 } });
  } finally { await context.close(); }
});

test("Radius uses Codex device codes for account switching and Settings, including blocked clipboard access", { timeout: 40_000 }, async () => {
  const provider = { id: "openai-codex", name: "Codex", configured: true, authType: "oauth", methods: [{ id: "oauth", name: "OAuth" }] };
  const verificationUri = "https://auth.openai.com/codex/device";
  const event = { type: "device_code", userCode: "ABCD-1234", verificationUri };
  const responses = [];
  let login, complete = false, polls = 0;
  const { context, frame, toggle, errors } = await radiusPhone(async (route, command, body) => {
    if (command !== "provider_auth") return false;
    let result;
    switch (body.operation) {
      case "catalog": result = { ...catalog, providers: [...catalog.providers, provider] }; break;
      case "codex_usage": result = { email: complete ? "new@example.org" : "old@example.org", weekly: { remaining: complete ? 95 : 12 } }; break;
      case "login":
        login = { id: String(responses.length), provider: provider.id, status: "pending", events: [], error: null, prompt: null };
        result = login;
        // The provider host returns before either the chooser or the code is ready.
        login = { ...login, prompt: { id: "method", type: "select", message: "Choose", options: [
          { id: "browser", label: "Browser" }, { id: "device_code", label: "Device" },
        ] } };
        break;
      case "respond":
        responses.push(body.value);
        result = { ...login, prompt: null };
        login = { ...result, events: [event] };
        break;
      case "poll":
        polls++;
        result = complete ? { ...login, status: "complete" } : login;
        break;
      case "cancel": result = { ...login, status: "cancelled" }; break;
      default: return false;
    }
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await toggle.click();
    const ring = frame.getByRole("img", { name: "Remaining Codex quota" });
    const panel = frame.locator(".provider-usage-card");
    await ring.evaluate(() => {
      window.actions = [];
      window.open = url => { window.actions.push(url); return null; };
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async code => { window.actions.push(code); },
      } });
    });
    await ring.click();
    await panel.getByRole("button", { name: "Switch account" }).click();
    await panel.getByText(event.userCode).waitFor();
    await until(() => polls >= 3);
    assert.deepEqual(responses, ["device_code"]);
    assert.deepEqual(await ring.evaluate(() => window.actions), [event.userCode, verificationUri]);
    // A cross-origin iframe may need the temporary textarea clipboard fallback.
    await ring.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error("blocked"); };
      document.execCommand = command => {
        if (command !== "copy") return false;
        window.actions.push(document.activeElement.value);
        return true;
      };
    });
    await panel.getByRole("button", { name: "Copy device code" }).click();
    await panel.getByText(event.userCode).click();
    assert.ok(await panel.isVisible(), "selecting the code must not close the flyout");
    assert.equal(await ring.evaluate(() => window.getSelection().toString()), event.userCode);
    await panel.getByRole("button", { name: "Open the authorization page in your browser" }).click();
    assert.deepEqual(await ring.evaluate(() => window.actions), [event.userCode, verificationUri, event.userCode, verificationUri]);
    await ring.press("Escape");
    await panel.waitFor({ state: "detached" });
    complete = true;
    await ring.locator('circle[stroke-dasharray="95 100"]').waitFor();
    await ring.click();
    await panel.getByText("new@example.org").waitFor();
    assert.equal(await panel.getByText(event.userCode).count(), 0);

    // A delayed clipboard denial must not retry a copy or open a tab after cancellation.
    complete = false;
    await ring.evaluate(() => {
      window.actions = [];
      navigator.clipboard.writeText = () => new Promise((_, reject) => { window.deny = reject; });
    });
    await panel.getByRole("button", { name: "Switch account" }).click();
    await panel.getByText(event.userCode).waitFor();
    await panel.getByRole("button", { name: "Cancel sign-in" }).click();
    await ring.evaluate(() => window.deny(new Error("blocked")));
    assert.deepEqual(await ring.evaluate(() => window.actions), []);
    await ring.press("Escape");

    await ring.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error("blocked"); };
      document.execCommand = () => false;
    });
    await frame.getByRole("button", { name: "Settings", exact: true }).click();
    await frame.locator(".configured-card-header").click();
    await frame.getByRole("button", { name: "Codex Re-authorize" }).click();
    await frame.locator(".device-code-value").getByText(event.userCode).waitFor();
    assert.deepEqual(responses, ["device_code", "device_code", "device_code"]);
    assert.equal(await frame.locator(".provider-oauth-btn").getAttribute("href"), verificationUri);
    assert.deepEqual(await ring.evaluate(() => window.actions), []);
    login = { ...login, status: "cancelled", error: "Authentication cancelled or timed out." };
    await frame.locator(".login-status-alert.error").waitFor();
    assert.equal(await frame.locator(".device-code-value").count(), 0);
    assert.equal(await frame.locator(".provider-oauth-btn").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Radius phone dismisses the sidebar on an outside tap without activating the workbench", async () => {
  const { page, context, frame, toggle } = await radiusPhone();
  try {
    const main = frame.locator(".main");
    await main.evaluate(el => el.addEventListener("click", () => { el.dataset.clicked = "true"; }, true));
    const dismiss = async () => {
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await page.mouse.click(370, 410);
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await main.getAttribute("data-clicked"), null);
    };
    await dismiss();
    await toggle.click();
    await frame.locator('[data-run-id="fast"]').click();
    await frame.locator(".conversation-pane").waitFor();
    await dismiss();

    await toggle.click();
    await page.setViewportSize({ width: 900, height: 820 });
    await toggle.waitFor({ state: "hidden" });
    await main.click({ position: { x: 480, y: 350 } });
    assert.equal(await main.getAttribute("data-clicked"), "true", "a docked sidebar leaves the workbench interactive");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  } finally { await context.close(); }
});

test("Radius phone opens card menus on long press without activating the card", { timeout: 35_000 }, async () => {
  const { page, context, frame, toggle } = await radiusPhone();
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = (type, ...touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    await toggle.click();
    const menu = frame.getByRole("menu");
    for (const card of [frame.locator(".project-workspace-item").first(), frame.locator('[data-run-id="fast"]')]) {
      await card.waitFor();
      const { x, y, width, height } = await card.boundingBox();
      const point = { x: x + width / 2, y: y + height / 2 };
      await touch("touchStart", point);
      await touch("touchMove", { ...point, y: point.y + 24 });
      await page.clock.fastForward(700);
      await touch("touchEnd");
      assert.equal(await menu.count(), 0, "swiping does not open the menu");
      await touch("touchStart", point);
      await page.clock.fastForward(700);
      await menu.waitFor();
      // Android can send a native contextmenu just after the fallback timer.
      const before = await menu.boundingBox();
      await card.evaluate(el => el.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: 8, clientY: 80,
      })));
      const after = await menu.boundingBox();
      assert.deepEqual([after.x, after.y], [before.x, before.y], "the same hold cannot reposition the menu");
      await touch("touchEnd");
      assert.equal(await card.getAttribute("aria-expanded"), "true");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(await frame.locator(".conversation-pane").count(), 0);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      if (await card.getAttribute("data-run-id")) {
        await touch("touchStart", point);
        await touch("touchEnd");
        await frame.locator(".conversation-pane").waitFor();
      }
    }
  } finally { await context.close(); }
});

test("Radius browses and adds a host folder without typing a path or launching a native picker", { timeout: 35_000 }, async () => {
  const home = "/Users/test", projects = home + "/Projects", path = projects + "/test folder";
  const { context, page, frame, toggle, calls } = await radiusPhone(async (route, command, body) => {
    if (command === "browse_folders") {
      const current = body.path ?? home;
      const names = current === home ? [".hidden", "Projects"] : current === projects
        ? body.after ? ["test folder"] : ["First", ...Array.from({ length: 15 }, (_, i) => "Project " + i)] : [];
      await route.fulfill({ json: { result: { path: current, parent: current.slice(0, current.lastIndexOf("/")),
        folders: names.map(name => ({ name, path: current + "/" + name })), more: current === projects && !body.after } } });
    } else if (command === "detect_repository") {
      await route.fulfill({ json: { result: body.path === path ? { name: "Remote project", path } : null } });
    } else if (command === "repository_status") {
      await route.fulfill({ json: { result: { repository: body.repository, valid: true } } });
    } else return false;
    return true;
  });
  try {
    await page.setViewportSize({ width: 320, height: 640 });
    await toggle.click();
    const add = frame.getByRole("button", { name: "Add workspace" });
    const dialog = frame.getByRole("dialog", { name: "Add workspace" });
    const button = name => dialog.getByRole("button", { name, exact: true });
    await add.click();
    await button("Projects").waitFor();
    const iconColor = button => button.locator("svg").first().evaluate(icon => getComputedStyle(icon).color);
    assert.equal(await iconColor(button("Projects")), await iconColor(button("Home folder")));
    assert.equal(await dialog.getByRole("textbox").count(), 0);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal(await button("Show hidden folders").count(), 0);
    await button(".hidden").waitFor();
    await button("Projects").click();
    await button("First").waitFor();
    await button("Parent folder").click();
    await button("Projects").waitFor();
    await button("Cancel").click();
    assert.ok(!calls.some(c => c.command === "detect_repository"));
    await add.click();
    await button("Projects").click();
    await button("Load more folders").click();
    const list = dialog.locator(".folder-list:not([inert])");
    await button("test folder").scrollIntoViewIfNeeded();
    const scrollTop = await list.evaluate(el => el.scrollTop);
    assert.ok(scrollTop > 0);
    await button("test folder").click();
    await dialog.getByText("No subfolders").waitFor();
    await button("Parent folder").click();
    await button("test folder").waitFor();
    assert.equal(await list.evaluate(el => el.scrollTop), scrollTop);
    await button("test folder").click();
    await dialog.getByText("No subfolders").waitFor();
    const size = locator => locator.evaluate(el => [el.offsetWidth, el.offsetHeight]);
    assert.deepEqual(await size(button("Cancel")), [60, 40]);
    assert.deepEqual(await size(button("Add")), [60, 40]);
    assert.ok(await button("Add").evaluate(el => el.classList.contains("primary-btn")));
    await button("Add").click();
    await frame.locator(".project-workspace-item.active", { hasText: "Remote project" }).waitFor();
    assert.equal(calls.some(c => c.command === "pick_repository"), false);
    assert.deepEqual(calls.filter(c => c.command === "detect_repository").map(c => c.body.path), [path]);
  } finally { await context.close(); }
});

test("Radius requires a new selection when a browsed path resolves to another directory", async () => {
  const { context, frame, toggle, calls } = await radiusPhone(async (route, command, body) => {
    if (command === "browse_folders") {
      await route.fulfill({ json: { result: { path: body.after ? "/other" : "/project", parent: "/",
        folders: [{ name: "child", path: "/project/child" }], more: true } } });
    } else if (command === "detect_repository") {
      await route.fulfill({ json: { result: { name: "Other", path: "/other" } } });
    } else return false;
    return true;
  });
  try {
    await toggle.click();
    await frame.getByRole("button", { name: "Add workspace" }).click();
    const dialog = frame.locator(".workspace-picker");
    for (const name of ["Load more folders", "Add"]) {
      await dialog.getByRole("button", { name, exact: true }).click();
      await dialog.getByRole("alert").filter({ hasText: "The folder path changed." }).waitFor();
      await dialog.getByText("/project", { exact: true }).waitFor();
    }
    assert.deepEqual(calls.filter(c => c.command === "detect_repository").map(c => c.body.path), ["/project"]);
    assert.equal(await frame.locator(".project-workspace-item", { hasText: "Other" }).count(), 0);
  } finally { await context.close(); }
});

test("Radius slides the sidebar over Home and animates Add workspace before its browser loads", async () => {
  const { context, frame, toggle } = await radiusPhone(async (route, command) => {
    if (command !== "browse_folders") return false;
    await route.fulfill({ json: { result: { path: "/home", parent: "/", folders: [], more: false } } });
    return true;
  }, "no-preference", { mockClock: false });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  try {
    await context.route("**/modals/WorkspacePicker.tsx*", async route => { await pending; await route.fallback(); });
    const drawer = await toggle.evaluate(async button => {
      const sidebar = document.querySelector(".sidebar-content");
      const home = document.querySelector(".main");
      const width = home.clientWidth;
      const start = sidebar.getBoundingClientRect().left;
      button.click();
      let sliding = false, resized = false;
      // At 240 Hz, 60 frames can finish before the 300 ms slide.
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const left = sidebar.getBoundingClientRect().left;
        if (left > start + 1 && left < -1) sliding = true;
        if (home.clientWidth !== width) resized = true;
        if (left === 0) return { sliding, resized };
      }
    });
    assert.deepEqual(drawer, { sliding: true, resized: false });

    const entrance = await frame.getByRole("button", { name: "Add workspace" }).evaluate(async button => {
      button.click();
      let openingTop;
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const dialog = document.querySelector(".workspace-picker");
        if (!dialog) continue;
        const opacity = Number(getComputedStyle(dialog).opacity);
        const tint = Number(getComputedStyle(dialog.parentElement.querySelector(".modal-backdrop-tint")).opacity);
        const top = dialog.getBoundingClientRect().top;
        if (opacity > 0 && opacity < 1 && tint > 0 && tint < 1) openingTop ??= top;
        if (opacity === 1) return openingTop > top && !!dialog.querySelector('[role="status"]');
      }
      return false;
    });
    assert.ok(entrance, "the picker and veil should animate together while the folder browser is pending");
    const surface = await frame.locator(".workspace-picker").elementHandle();
    assert.ok(await frame.getByRole("button", { name: "Cancel" }).isEnabled());
    release();
    await frame.getByText("No subfolders").waitFor();
    assert.ok(await surface.evaluate(el => el.isConnected), "loading the browser must not replace the dialog");
  } finally { release(); await context.close(); }
});

test("Radius slides only the folder list, reversing direction on the way up", async () => {
  const { context, frame, toggle } = await radiusPhone(async (route, command, body) => {
    if (command !== "browse_folders") return false;
    const path = body.path ?? "/home";
    const name = path === "/home" ? "Projects" : "Sandbox";
    await route.fulfill({ json: { result: { path, parent: path === "/home" ? "/" : "/home",
      folders: [{ name, path: path + "/" + name }], more: false } } });
    return true;
  }, "no-preference");
  try {
    await toggle.click();
    await frame.getByRole("button", { name: "Add workspace" }).click();
    const dialog = frame.locator(".workspace-picker");
    await dialog.getByRole("button", { name: "Projects" }).waitFor();
    const slide = async (button, direction) => {
      const offsets = await dialog.getByRole("button", { name: button }).evaluate(trigger => new Promise(resolve => {
        const viewport = trigger.closest(".workspace-picker").querySelector(".folder-viewport");
        const start = performance.now();
        const sample = () => {
          const leaving = viewport.querySelector(".folder-list[inert]");
          const arriving = viewport.querySelector(".folder-list:not([inert])");
          if (leaving && arriving) {
            const left = viewport.getBoundingClientRect().left;
            const dx = [leaving, arriving].map(list => list.getBoundingClientRect().left - left);
            if (dx.every(x => Math.abs(x) > 1)) return resolve(dx);
          }
          if (performance.now() - start > 2000) return resolve([]);
          requestAnimationFrame(sample);
        };
        trigger.click();
        requestAnimationFrame(sample);
      }));
      assert.ok(offsets[0] * direction < 0 && offsets[1] * direction > 0, `${button}: ${offsets}`);
      await dialog.locator(".folder-list[inert]").waitFor({ state: "detached" });
    };
    await slide("Projects", 1);
    await slide("Parent folder", -1);
    await dialog.getByRole("button", { name: "Projects" }).waitFor();
  } finally { await context.close(); }
});

test("Radius folder picker keeps a direct path shortcut and recovers from unavailable folders", async () => {
  const { context, frame, toggle, calls } = await radiusPhone(async (route, command, body) => {
    if (command !== "browse_folders") return false;
    if (body.path === "/missing") await route.fulfill({ status: 400, json: { error: "Not found" } });
    else await route.fulfill({ json: { result: { path: body.path ?? "/home/test", parent: "/home", folders: [], more: false } } });
    return true;
  });
  try {
    await toggle.click();
    await frame.getByRole("button", { name: "Add workspace" }).click();
    const dialog = frame.getByRole("dialog", { name: "Add workspace" });
    await dialog.getByRole("button", { name: "Go to folder" }).click();
    const field = dialog.getByRole("textbox");
    await field.fill("/missing");
    await field.press("Enter");
    await dialog.getByRole("alert").waitFor();
    await field.fill("  /other  ");
    await field.press("Enter");
    await dialog.getByText("/other", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Home folder" }).click();
    await dialog.getByText("/home/test", { exact: true }).waitFor();
    assert.ok(!calls.some(c => c.command === "detect_repository"));
  } finally { await context.close(); }
});

test("Radius phone uses the slot left of the host without adding a toolbar or moving the slogan", { timeout: 35_000 }, async () => {
  const { page, context, frame, toggle } = await radiusPhone();
  try {
    for (const width of [320, 390, 430, 600]) {
      await page.setViewportSize({ width, height: 820 });
      await frame.locator(".landing-screen .prompt-box-model-trigger-name").first()
        .evaluate(el => { el.textContent = "GPT-6.3 Astra extra long name"; });
      const button = await toggle.boundingBox();
      assert.deepEqual(button, { x: 8, y: 16, width: 32, height: 32 });
      assert.equal((await frame.locator('.landing-screen').boundingBox()).y, 56);
      const offsets = await frame.locator('.landing-title-copy').evaluate(copy =>
        [...copy.querySelectorAll('.landing-title, .landing-subtitle')].map(line =>
          line.getBoundingClientRect().left - copy.getBoundingClientRect().left));
      assert.deepEqual(offsets, [0, 2, 2.5], 'preserve the original left-aligned slogan');
      const controls = await frame.locator(".landing-screen .prompt-box-actions-row").evaluate(row =>
        [".prompt-box-left-actions", ".prompt-box-mode-selector", ".prompt-box-send-btn"].map(key => {
          const rect = row.querySelector(key).getBoundingClientRect();
          return { mid: rect.top + rect.height / 2, right: rect.right };
        }));
      assert.ok(controls.every(c => Math.abs(c.mid - controls[0].mid) < 2 && c.right <= width));
    }
    await toggle.click();
    const workspaceHeading = frame.locator(".sidebar .projects-label");
    await workspaceHeading.waitFor();
    assert.equal(await frame.locator(".sidebar-brand-row").isVisible(), false);
    assert.equal((await workspaceHeading.boundingBox()).y - 56, 9, "Workspace keeps the usual gap below the brand row");
    await frame.locator('[data-run-id="fast"]').click();
    const pane = frame.locator(".conversation-pane");
    await pane.waitFor();
    assert.equal((await pane.boundingBox()).y, 56);
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await page.evaluate(() => window.layout(95));
    await until(async () => (await toggle.boundingBox())?.x === 55);
    await toggle.click();
    await frame.locator('[data-run-id="fast"]').waitFor();
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await page.evaluate(() => window.layout(0));
    await toggle.waitFor({ state: "hidden" });
    await frame.locator(".sidebar-expand").click();
    await frame.locator('[data-run-id="fast"]').waitFor();
  } finally { await context.close(); }
});

test("a new remote conversation appears without reloading or replacing the local draft", async () => {
  let rows = bootstrap.conversations;
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command !== "conversation_catalog") return false;
    await route.fulfill({ json: { result: rows } });
    return true;
  }, undefined, undefined, true);
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const composer = page.locator('.landing-screen textarea:visible').first();
    await composer.fill('Keep this draft');
    await until(() => calls.some(c => c.command === 'conversation_catalog'));
    rows = [{ ...summary(fast), runId: 'phone', title: 'Sent from another client' }, ...rows];
    await page.evaluate(() => window.runtimeEvents.dispatchEvent(new MessageEvent('snapshot_changed', {
      data: JSON.stringify({ runId: 'phone', version: '1' }),
    })));
    await page.locator('[data-run-id="phone"]').waitFor();
    assert.equal(await composer.inputValue(), 'Keep this draft');
    assert.equal(calls.filter(c => c.command === 'bootstrap').length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Radius login opens the shared OAuth panel without enabling remote access", async () => {
  const { context, page, calls } = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    let result;
    if (body.operation === 'catalog') result = { ...catalog, providers: [...catalog.providers,
      { id: 'radius', name: 'Radius', configured: false, methods: [{ id: 'oauth', name: 'OAuth' }] }] };
    else if (body.operation === 'radius_settings') result = { enabled: false, status: 'off' };
    else if (['login', 'poll'].includes(body.operation)) result = {
      id: 'radius-test', provider: 'radius', status: 'pending', events: [], error: null,
      prompt: { id: 'method', type: 'select', message: 'Choose Radius sign-in', options: [{ id: 'browser', label: 'Browser' }] },
    };
    else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in to Radius', exact: true }).click();
    await page.getByText('Choose Radius sign-in', { exact: true }).first().waitFor();
    const withinDialog = () => page.locator('.settings-modal').evaluate(dialog => {
      const box = dialog.getBoundingClientRect();
      const header = dialog.querySelector('header').getBoundingClientRect();
      const footer = dialog.querySelector('footer').getBoundingClientRect();
      return header.top >= box.top && Math.abs(box.bottom - footer.bottom) < 3;
    });
    await until(withinDialog);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    assert.equal(await withinDialog(), true);
    assert.deepEqual(calls.find(c => c.body.operation === 'login').body,
      { version: 1, operation: 'login', provider: 'radius', method: 'oauth' });
    assert.ok(!calls.some(c => c.body.operation === 'configure_radius'));
  } finally { await context.close(); }
});

test("Radius access uses the Provider login and only enables the current workbench on request", async () => {
  let enabled = false;
  const url = "https://radius.earendil.com/pi/test/owner";
  const { context, page, calls, errors } = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    if (body.operation === 'configure_radius') enabled = body.enabled;
    const result = body.operation === 'catalog' ? { ...catalog, providers: [...catalog.providers,
      { id: 'radius', name: 'Radius', authType: 'oauth', configured: true, methods: [{ id: 'oauth', name: 'OAuth' }] }] }
      : body.operation === 'configure_radius' && enabled ? { enabled, status: 'connecting' }
      : body.operation === 'radius_settings' || body.operation === 'configure_radius'
        ? enabled ? { enabled, status: 'online', url } : { enabled, status: 'off' } : null;
    if (!result) return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    const toggle = page.getByRole('checkbox', { name: 'Radius remote access' });
    await toggle.waitFor();
    assert.equal(enabled, false);
    await toggle.click();
    await page.getByText(url, { exact: true }).waitFor({ timeout: 2000 });
    await toggle.click();
    await page.getByText(url, { exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(calls.filter(c => c.body.operation === 'configure_radius').map(c => c.body),
      [true, false].map(enabled => ({ version: 1, operation: 'configure_radius', enabled })));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("A2A setup separates directions, copies setup values and stays independent of ACP", async () => {
  let enabled = false;
  const { context, page, errors, calls, card, setup } = await integrationsPage((route, body) => {
    if (body.operation === 'configure_a2a') enabled = body.enabled;
    return route.fulfill({ json: { result: { ...a2aView, enabled } } });
  });
  try {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.copied = text; } },
    }));
    const copy = async name => {
      await card.getByRole('button', { name, exact: true }).click();
      return page.evaluate(() => window.copied);
    };
    assert.equal(await setup.isChecked(), false);
    assert.ok(!calls.some(c => c.body.operation === 'configure_a2a'));
    assert.doesNotMatch(await card.innerText(), /Disabling access lets running tasks finish/);
    const rows = await card.locator('.settings-toggle-row').evaluateAll(items => items.map(row => {
      const title = row.querySelector('strong');
      return [row.offsetHeight, title.getBoundingClientRect().left, getComputedStyle(title).fontSize];
    }));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], rows[0], 'A2A and ACP use the same compact row and title alignment');
    await setup.click();
    await card.getByText('reviewer', { exact: true }).waitFor();
    assert.equal(await card.getByRole('radio', { name: 'Call agents' }).isChecked(), true);
    assert.equal(await card.getByText(a2aView.serve).count(), 0);
    assert.equal(await copy('Copy path'), a2aView.configFile);
    await card.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    await card.getByText('Example config', { exact: true }).waitFor();
    assert.equal(await card.getByRole('button', { name: 'Example config' }).count(), 0);
    assert.ok(await card.locator('.a2a-panel pre').isVisible());
    assert.deepEqual(JSON.parse(await copy('Copy example')), {
      agents: { reviewer: { url: 'https://agent.example.org', tokenEnv: 'REVIEWER_TOKEN' } },
    });
    await card.getByRole('radio', { name: 'Call agents' }).press('ArrowRight');
    await card.getByText(a2aView.serve).waitFor();
    assert.equal(await card.getByRole('radio', { name: 'Receive tasks' }).isChecked(), true);
    assert.equal(await card.getByText(a2aView.configFile).count(), 0);
    assert.deepEqual(await card.locator('.a2a-panel .section-desc').allTextContents(), [
      'In a terminal in the target directory, set the token variable to a random value of at least 32 characters, then run the command.',
    ]);
    assert.equal(await copy('Copy variable'), 'PI_N_A2A_TOKEN');
    assert.equal(await copy('Copy command'), a2aView.serve);
    assert.equal(await copy('Copy URL'), a2aView.cardUrl);
    assert.equal(await card.getByRole('checkbox', { name: 'Enable ACP access' }).isChecked(), false);
    assert.deepEqual(calls.filter(c => c.body.operation === 'configure_a2a').map(c => c.body),
      [{ version: 1, operation: 'configure_a2a', enabled: true }]);
    await page.locator('.settings-cancel-btn').click();
    await page.locator('.settings-modal').waitFor({ state: 'detached' });
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    await card.getByText('reviewer', { exact: true }).waitFor();
    assert.equal(await setup.isChecked(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("A2A setup refreshes empty and invalid config without clipping long paths in narrow windows", async () => {
  const responses = [[], null, ['reviewer', 'x'.repeat(64)]];
  const { context, page, errors, card, setup } = await integrationsPage((route, body) =>
    route.fulfill({ json: { result: { ...a2aView, enabled: body.enabled ?? true,
      agents: responses.length ? responses.shift() : [], configFile: '/' + 'long'.repeat(45) + '/a2a.json' } } }));
  try {
    await page.setViewportSize({ width: 350, height: 780 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await card.getByText(/No agents configured/).waitFor();
    assert.ok(await card.locator('.a2a-panel pre').isVisible());
    const refresh = card.getByRole('button', { name: 'Refresh A2A configuration' });
    await refresh.click();
    await card.getByRole('alert').filter({ hasText: 'Cannot read a2a.json' }).waitFor();
    await refresh.click();
    await card.getByText('reviewer', { exact: true }).waitFor();
    assert.equal(await card.getByRole('alert').count(), 0);
    const checkWidth = async () => assert.ok(await card.locator('.a2a-settings').evaluate(el =>
      [el, ...el.querySelectorAll('code, pre, ul, button, .a2a-panel')].every(node => node.scrollWidth <= node.clientWidth + 1)));
    await checkWidth();
    await card.getByRole('radio', { name: 'Receive tasks' }).check();
    await card.getByText(a2aView.cardUrl).waitFor();
    await checkWidth();
    await setup.uncheck();
    await card.getByText(a2aView.cardUrl).waitFor({ state: 'hidden' });
    assert.equal(await setup.isChecked(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("A2A access animates both directions and restores the saved value on write failure", async () => {
  let fail = false;
  const { context, page, errors, card, setup } = await integrationsPage((route, body) => {
    if (fail && body.operation === 'configure_a2a') return route.fulfill({ status: 400, json: { error: 'A2A save failed' } });
    return route.fulfill({ json: { result: { ...a2aView, enabled: body.enabled ?? false } } });
  }, 'no-preference');
  try {
    for (const enabled of [true, false]) {
      await until(() => setup.isEnabled());
      const animated = await setup.evaluate(async input => {
        const box = input.closest('.a2a-settings');
        const heights = [box.offsetHeight];
        input.click();
        for (let frame = 0; frame < 24; frame++) {
          await new Promise(requestAnimationFrame);
          heights.push(box.offsetHeight);
        }
        return new Set(heights).size > 2;
      });
      assert.ok(animated, enabled ? 'expand' : 'collapse');
      assert.equal(await setup.isChecked(), enabled);
    }
    fail = true;
    await until(() => setup.isEnabled());
    await setup.evaluate(input => input.click());
    await card.getByText(/A2A save failed/).waitFor();
    assert.equal(await setup.isChecked(), false);
    await card.getByRole('radio', { name: 'Call agents' }).waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("returning to Integrations during an A2A save cannot race the write with a stale read", async () => {
  const gate = Promise.withResolvers();
  let enabled = false;
  const { context, page, errors, setup, calls } = await integrationsPage(async (route, body) => {
    if (body.operation === 'configure_a2a') {
      await gate.promise;
      enabled = body.enabled;
    }
    await route.fulfill({ json: { result: { ...a2aView, enabled } } });
  });
  const reads = () => calls.filter(({ body }) => body.operation === 'a2a_settings').length;
  const jump = name => page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
  try {
    await setup.check();
    await until(() => calls.some(({ body }) => body.operation === 'configure_a2a'));
    const before = reads();
    await jump('Provider');
    await page.waitForFunction(() => {
      const panel = document.querySelector('.acp-settings');
      return panel.getBoundingClientRect().top > panel.closest('.settings-sections').getBoundingClientRect().bottom;
    });
    // ACP shares the visibility observer, so a new ACP read proves re-entry.
    const reopened = page.waitForResponse(r => r.url().endsWith('/api/provider_auth') &&
      r.request().postDataJSON().operation === 'acp_settings');
    await jump('Integrations');
    await reopened;
    assert.equal(await setup.isChecked(), true);
    assert.equal(await setup.isEnabled(), false);
    gate.resolve();
    await until(() => setup.isEnabled());
    assert.equal(reads(), before, 'only the write receipt may update the pending switch');
    assert.equal(enabled, true);
    assert.equal(await setup.isChecked(), enabled);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a reopened Settings panel rolls back a failed A2A save from the previous panel", async () => {
  const gate = Promise.withResolvers();
  const { context, page, errors, setup, calls, card } = await integrationsPage(async (route, body) => {
    if (body.operation === 'configure_a2a') {
      await gate.promise;
      return route.fulfill({ status: 400, json: { error: 'A2A save failed' } });
    }
    await route.fulfill({ json: { result: { ...a2aView, enabled: false } } });
  });
  try {
    await setup.check();
    await until(() => calls.some(c => c.body.operation === 'configure_a2a'));
    const reads = () => calls.filter(c => c.body.operation === 'a2a_settings').length;
    const before = reads();
    await page.locator('.settings-modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.settings-modal').waitFor({ state: 'detached' });
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    await until(() => card.getByRole('checkbox', { name: 'Enable ACP access' }).isEnabled());
    assert.equal(await setup.isChecked(), true);
    assert.equal(await setup.isDisabled(), true);
    assert.equal(reads(), before);
    gate.resolve();
    await card.getByText(/A2A save failed/).waitFor();
    assert.equal(await setup.isChecked(), false);
    assert.equal(await setup.isEnabled(), true);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("reopening Settings joins the ACP write queue instead of reading between two saves", async () => {
  const gate = Promise.withResolvers();
  const settings = { enabled: true, trustProject: false, idleMinutes: 5, maxWorkers: 3 };
  const writes = [];
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command !== 'provider_auth' || !['acp_settings', 'configure_acp'].includes(body.operation)) return false;
    if (body.operation === 'configure_acp') {
      writes.push(body.change);
      if (writes.length === 1) await gate.promise;
      Object.assign(settings, body.change);
    }
    await route.fulfill({ json: { result: { settings } } });
    return true;
  });
  const reads = operation => calls.filter(c => c.body.operation === operation).length;
  const open = async () => {
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
  };
  try {
    await open();
    const toggle = page.getByRole('checkbox', { name: 'Enable ACP access' });
    await until(() => toggle.isEnabled());
    await toggle.uncheck();
    await until(() => writes.length === 1);
    await toggle.check();
    const before = reads('acp_settings');
    const other = reads('a2a_settings');
    await page.locator('.settings-modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.settings-modal').waitFor({ state: 'detached' });
    await open();
    // Both sections have the same visibility observer. A2A can read normally.
    await until(() => reads('a2a_settings') > other);
    const group = page.locator('.settings-group-surface').filter({ has: toggle });
    assert.equal(reads('acp_settings'), before);
    assert.equal(await group.getAttribute('aria-busy'), 'true');
    assert.equal(await toggle.isChecked(), true);
    assert.equal(writes.length, 1);
    gate.resolve();
    await until(async () => await group.getAttribute('aria-busy') === 'false');
    assert.deepEqual(writes, [{ enabled: false }, { enabled: true }]);
    assert.equal(settings.enabled, true);
    assert.equal(await toggle.isChecked(), true);
    await page.clock.fastForward(5100);
    await until(() => reads('acp_settings') > before);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("ACP manual refresh reports read failure after a failed write", async () => {
  let failRead = false;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    if (body.operation === 'configure_acp') {
      await route.fulfill({ status: 400, json: { error: 'ACP settings write failed' } });
      return true;
    }
    if (body.operation !== 'acp_settings') return false;
    if (failRead) {
      await route.fulfill({ status: 400, json: { error: 'ACP status read failed' } });
    } else {
      await route.fulfill({ json: { result: {
        settings: { enabled: false, trustProject: false, idleMinutes: 5, maxWorkers: 3 },
        stats: { connections: 0, workers: 0, busy: 0, rss: 0 },
      } } });
    }
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    const card = page.getByRole('region', { name: 'Integrations' });
    const toggle = card.getByRole('checkbox', { name: 'Enable ACP access' });
    const refresh = card.getByRole('button', { name: 'Refresh ACP status' });
    await toggle.click();
    await card.getByText(/ACP settings write failed/).waitFor();
    failRead = true;
    await refresh.click();
    await card.getByText(/ACP status read failed/).waitFor();
    assert.equal(await card.getByText(/ACP settings write failed/).count(), 0);
    failRead = false;
    await refresh.click();
    await card.getByRole('alert').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Integrations enables optional ACP without installing T3, copies the command and persists resource limits", async () => {
  const settings = { enabled: false, trustProject: false, idleMinutes: 5, maxWorkers: 3 };
  const config = { providerInstances: { 'pi-n': { driver: 'acpRegistry', displayName: 'Piⁿ', accentColor: '#2B66E5', config: {
    source: 'local', commandPath: '/Test App/node', commandArgs: ['/Test App/engine/entrypoint.mjs', 'acp'],
  } } } };
  const idleSave = Promise.withResolvers();
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === 'provider_auth' && body.operation === 'catalog') {
      await route.fulfill({ json: { result: { ...catalog, providers: [...catalog.providers,
        { id: 'radius', name: 'Radius', configured: true, authType: 'oauth', methods: [{ id: 'oauth', name: 'OAuth' }] }] } } });
      return true;
    }
    if (command === 'provider_auth' && body.operation === 'radius_settings') {
      await route.fulfill({ json: { result: { enabled: false, status: 'off' } } });
      return true;
    }
    if (command !== 'provider_auth' || !['acp_settings', 'configure_acp'].includes(body.operation)) return false;
    if (body.operation === 'configure_acp') {
      if (body.change.idleMinutes === 1) await idleSave.promise;
      if (body.change.idleMinutes === 10) {
        await route.fulfill({ status: 400, json: { error: 'ACP settings write failed' } });
        return true;
      }
      Object.assign(settings, body.change);
    }
    await route.fulfill({ json: { result: { settings, config, stats: { connections: 1, workers: 1, busy: 0, rss: 104857600 } } } });
    return true;
  });
  try {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } }));
    await openSettings(page);
    const nav = page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true });
    assert.equal(await nav.evaluate(button => button.previousElementSibling?.textContent), 'Desktop');
    await nav.click();
    const card = page.getByRole('region', { name: 'Integrations' });
    assert.equal(await card.evaluate(section => section.previousElementSibling?.getAttribute('aria-labelledby')), 'autostart-settings-title');
    const toggle = card.getByRole('checkbox', { name: 'Enable ACP access' });
    assert.equal(await toggle.evaluate(input => input.labels[0].innerText.trim()), 'Enable ACP access');
    await until(() => toggle.isEnabled());
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await card.getByRole('combobox').count(), 0);
    await toggle.check();
    const idle = card.getByRole('combobox', { name: 'Release idle workers' });
    await idle.waitFor();
    assert.match(await card.innerText(), /100 MiB RSS/);
    await choose(idle, '1');
    await until(() => calls.some(({ body }) => body.change?.idleMinutes === 1));
    assert.deepEqual(await idle.evaluate(button => [button.value, button === document.activeElement, getComputedStyle(button).opacity]),
      ['1', true, '1'], 'a pending save must not dim or blur the selection');
    assert.equal(await card.locator('button:disabled, input:disabled').count(), 0);
    await choose(idle, '0');
    await choose(card.getByRole('combobox', { name: 'Concurrent sessions' }), '2');
    assert.equal(await idle.getAttribute('value'), '0');
    assert.equal(settings.idleMinutes, 5, 'later writes must wait for the pending save');
    idleSave.resolve();
    await until(() => settings.maxWorkers === 2 && settings.idleMinutes === 0);
    await choose(idle, '10');
    await card.getByRole('alert').waitFor();
    assert.equal(await idle.getAttribute('value'), '0', 'failed saves restore the last confirmed value');
    assert.equal(settings.trustProject, false);
    assert.ok(!calls.some(({ body }) => body.operation === 'add_to_t3'));
    assert.equal(await card.getByRole('button', { name: 'Copy Executable' }).count(), 0);
    await card.getByText(/Manual setup for T3 Code/).click();
    assert.match(await card.innerText(), /only the first path into Executable, not JSON/);
    const jsonCopy = card.getByRole('button', { name: 'Copy settings.json snippet' });
    assert.equal(await jsonCopy.isVisible(), false);
    for (const [label, value] of [
      ['Executable', '/Test App/node'], ['Argument 1', '/Test App/engine/entrypoint.mjs'], ['Argument 2', 'acp'],
      ['Label', 'Piⁿ'], ['Instance ID', 'pi-n'], ['Accent color', '#2B66E5'],
    ]) {
      await card.getByRole('button', { name: `Copy ${label}`, exact: true }).click();
      await until(async () => await page.evaluate(() => window.copied) === value);
    }
    assert.equal(await card.locator('.acp-swatch').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(43, 102, 229)');
    await card.getByText('Advanced settings', { exact: true }).click();
    await jsonCopy.click();
    assert.deepEqual(JSON.parse(await page.evaluate(() => window.copied)), config);
    await page.locator('.settings-modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.settings-modal').waitFor({ state: 'detached' });
    await openSettings(page);
    await nav.click();
    await idle.waitFor();
    assert.match(await idle.innerText(), /After each turn/);
    await toggle.uncheck();
    await until(() => !settings.enabled);
    assert.equal(calls.some(({ command }) => command === 'save_config'), false);
    assert.deepEqual(errors, []);
  } finally { idleSave.resolve(); await context.close(); }
});

test('Integrations adds T3 only on click and offers a single executable in desktop builds', async () => {
  const path = '/Test App/runtime/pi-n-acp';
  const config = { providerInstances: { 'pi-n': { displayName: 'Piⁿ', accentColor: '#2B66E5',
    config: { source: 'local', commandPath: path, commandArgs: [] } } } };
  const statuses = ['missing', 'conflict', 'added'];
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    if (body.operation === 'add_to_t3') {
      await route.fulfill({ json: { result: { status: statuses.shift(), instanceId: 'pi-n' } } });
      return true;
    }
    if (body.operation !== 'acp_settings') return false;
    await route.fulfill({ json: { result: { config, settings: { enabled: true, trustProject: false, idleMinutes: 5, maxWorkers: 3 },
      stats: { connections: 0, workers: 0, busy: 0, rss: 0 } } } });
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole('navigation').getByRole('button', { name: 'Integrations', exact: true }).click();
    const card = page.getByRole('region', { name: 'Integrations' });
    const add = card.getByRole('button', { name: 'Add to T3 Code' });
    await add.waitFor();
    await page.clock.fastForward(6000);
    assert.equal(statuses.length, 3, 'polling must not touch T3');
    assert.equal(await card.getByRole('checkbox').count(), 3, 'ACP, A2A and Radius are visible; trust is advanced');
    await add.click();
    await card.getByText(/Open T3 Code once/).waitFor();
    await add.click();
    await card.getByText(/Nothing was overwritten/).waitFor();
    await add.click();
    await card.getByText(/Piⁿ added/).waitFor();
    assert.equal(await add.count(), 0, 'success replaces the action with a non-interactive status');
    assert.deepEqual(calls.filter(c => c.body.operation === 'add_to_t3').map(c => c.body),
      Array(3).fill({ version: 1, operation: 'add_to_t3' }), 'the webview cannot specify a file or command');
    await card.getByText(/Manual setup for T3 Code/).click();
    assert.match(await card.innerText(), /Leave Arguments empty/);
    assert.equal(await card.getByText(path, { exact: true }).count(), 1);
    assert.equal(await card.getByRole('button', { name: /Copy Argument/ }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("project MCP reserves its empty row before either catalog loads", async () => {
  const gate = Promise.withResolvers();
  const { context, page } = await app(async (_route, command, body) => {
    if (command === "pi_extensions" && ["catalog", "mcp_catalog"].includes(body.operation)) await gate.promise;
    return false;
  });
  try {
    await openSettings(page);
    const section = page.locator(".project-mcp-settings");
    const height = () => section.evaluate(el => el.offsetHeight);
    const placeholder = section.getByText("No MCP servers to list for this project.", { exact: true });
    assert.equal(await placeholder.isVisible(), true);
    const initial = await height();
    gate.resolve();
    await section.locator("button:enabled").waitFor();
    assert.equal(await placeholder.isVisible(), true);
    assert.equal(await height(), initial);
  } finally { gate.resolve(); await context.close(); }
});

test("a mismatched project MCP reply leaves Settings usable and retryable", async () => {
  let malformed = true;
  const { context, page } = await app(async (route, command, body) => {
    if (!malformed || command !== "pi_extensions" || body.operation !== "mcp_catalog") return false;
    await route.fulfill({ json: { result: { globalDirectory: "mock", extensions: [] } } });
    return true;
  });
  try {
    await openSettings(page);
    const error = page.locator(".project-mcp-settings [role=alert]");
    await error.waitFor();
    assert.ok(await page.locator(".save-config-btn").isEnabled());
    malformed = false;
    await page.getByRole("button", { name: "Refresh MCP server list" }).click();
    await error.waitFor({ state: "detached" });
    await page.locator(".settings-cancel-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
  } finally { await context.close(); }
});

test("Settings dropdowns close on a second click without changing the selection", async () => {
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions") return false;
    const result = body.operation === "mcp_catalog" ? emptyMcpCatalog : { globalDirectory: "test", extensions: [], codeMode: "auto" };
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await openSettings(page);
    for (const name of ["Code Mode", "Model", "Interface language"]) {
      const field = page.getByRole("combobox", { name, exact: true }).first();
      await field.click();
      const value = await field.getAttribute("value");
      assert.equal(await field.getAttribute("aria-expanded"), "true", name);
      // Simulate macOS WebKit blurring the focused button on an uncanceled mousedown.
      await field.evaluate(button => {
        document.addEventListener("mousedown", event => {
          if (!event.defaultPrevented) button.blur();
        }, { once: true });
      });
      await field.click();
      assert.equal(await field.getAttribute("aria-expanded"), "false", name);
      assert.equal(await field.getAttribute("value"), value, name);
    }
  } finally { await context.close(); }
});

test("Harness offers four Code Mode options and persists the OpenAI override independently across Settings reopens", async () => {
  let codeMode, openaiCodeModeOnly;
  const writes = [];
  const refresh = Promise.withResolvers();
  const reopen = Promise.withResolvers();
  let failDiscovery = false;
  let reads = 0;
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions") return false;
    if (body.operation === "mcp_catalog") {
      if (++reads === 2) await refresh.promise;
      if (reads === 5) await reopen.promise;
      assert.equal(body.repository, repository);
      if (failDiscovery) {
        await route.fulfill({ status: 400, json: { error: "MCP list unavailable" } });
        return true;
      }
      const override = reads >= 2;
      await route.fulfill({ json: { result: { errorCount: 0, autoEnableCodemode: !override,
        policySource: override ? "project" : undefined, needsManualDiscovery: override, servers: [
          { name: "docs", enabled: false, sources: ["global", "project"], exposure: "direct", hasToolOverrides: false },
          { name: "search", enabled: true, sources: ["dedicated"], exposure: "codemode", hasToolOverrides: true },
        ] } } });
      return true;
    }
    if (body.operation === "set_enabled" && body.id === "pi-n:openai-codemode-only") {
      assert.equal(body.codeMode, undefined);
      openaiCodeModeOnly = body.enabled;
    } else if (body.operation === "set_enabled") {
      assert.equal(body.id, "pi-n:mcp-auto-codemode");
      writes.push([body.codeMode, body.enabled]);
      codeMode = body.codeMode;
    }
    await route.fulfill({ json: { result: { globalDirectory: "test", extensions: [], codeMode, openaiCodeModeOnly } } });
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole("navigation").getByRole("button", { name: "Harness", exact: true }).click();
    const harness = page.getByRole("region", { name: "Harness settings" });
    await harness.getByRole("heading", { name: "Project MCP servers", exact: true }).waitFor();
    const override = harness.getByRole("checkbox", { name: "Code Mode only for OpenAI models" });
    assert.equal(await override.isChecked(), true);
    await override.uncheck();
    await until(async () => openaiCodeModeOnly === false && await override.isEnabled());
    const field = harness.getByRole("combobox", { name: "Code Mode" });
    assert.equal(await field.innerText(), "Auto");
    const description = harness.locator(".settings-select-row small");
    assert.match(await description.innerText(), /at least one MCP server/);
    const row = page.locator(".project-mcp-servers li").filter({ hasText: "docs" });
    await row.waitFor();
    assert.match(await row.innerText(), /Global Pi → Project/);
    assert.match(await row.innerText(), /Disabled/);
    assert.match(await row.innerText(), /Direct call/);
    const search = page.locator(".project-mcp-servers li").filter({ hasText: "search" });
    assert.match(await search.innerText(), /Code Mode · Per-tool overrides/);
    const reload = page.getByRole("button", { name: "Refresh MCP server list" });
    await reload.click();
    await until(async () => reads === 2 && await reload.isDisabled());
    assert.equal(await row.isVisible(), true);
    refresh.resolve();
    await until(() => reload.isEnabled());
    await page.getByText(/mcp.json file for Project disables/).waitFor();
    await page.getByRole("alert").filter({ hasText: "Enable Code Mode manually" }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: /^Limit Bash output\b/ }).count(), 0);
    const modes = ["Off", "Auto", "Always on", "Code Mode only"];
    for (const label of modes) {
      await field.click();
      const menu = page.getByRole("listbox", { name: "Code Mode" });
      assert.deepEqual(await menu.getByRole("option").allInnerTexts(), modes);
      await menu.getByRole("option", { name: label, exact: true }).click();
      await until(async () => await field.isEnabled() && await field.innerText() === label);
      assert.equal(await description.count(), label === "Code Mode only" ? 0 : 1);
      assert.equal(await reload.isEnabled(), true);
      assert.match(await row.innerText(), /Direct call/);
      assert.match(await search.innerText(), label === "Off" ? /Tool search · Per-tool overrides/ : /Code Mode · Per-tool overrides/);
      assert.equal(await page.getByText(/Enable Code Mode manually/).count(), label === "Auto" ? 1 : 0);
      assert.equal(await page.getByText(/mcp.json file for Project disables/).count(), label === "Auto" ? 1 : 0);
    }
    assert.deepEqual(writes, [["off", false], ["auto", true], ["on", true], ["only", true]]);
    assert.equal(reads, 2, "switching Code Mode must not reload MCP servers");
    failDiscovery = true;
    await reload.click();
    await harness.getByText(/MCP list unavailable/).waitFor();
    assert.equal(await search.isVisible(), true, "keep the last successful preview on refresh failure");
    failDiscovery = false;
    await reload.click();
    await harness.getByText(/MCP list unavailable/).waitFor({ state: "hidden" });
    assert.equal(reads, 4);
    const listHeight = () => harness.locator(".project-mcp-settings").evaluate(el => el.offsetHeight);
    const height = await listHeight();
    await page.locator(".settings-modal").getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await openSettings(page);
    await until(() => reads === 5);
    assert.equal(await search.isVisible(), true, "reopening retains the project list until the fresh response");
    assert.equal(await listHeight(), height);
    reopen.resolve();
    await until(() => reload.isEnabled());
    assert.equal(await field.innerText(), "Code Mode only");
    assert.equal(await override.isChecked(), false);
    await override.check();
    await until(async () => openaiCodeModeOnly === true && await override.isEnabled());
    assert.equal(await field.innerText(), "Code Mode only");
  } finally { refresh.resolve(); reopen.resolve(); await context.close(); }
});

test("Fast and Web Search fade and scale in both directions and release focus on exit", async () => {
  const extensions = [{ id: "pi-n:fast", name: "Fast" }, { id: "npm:pi-better-web-search", name: "Web Search" }]
    .map(entry => ({ ...entry, bundled: true, enabled: true, required: false, source: "fixture", path: "test" }));
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions" || body.operation === "mcp_catalog") return false;
    const result = body.operation === "catalog" ? { extensions, globalDirectory: "test" }
      : { providers: [], blocked: false, locked: null, publicAllowed: false, search: null, fetch: null };
    await route.fulfill({ json: { result } });
    return true;
  }, undefined, undefined, false, "no-preference");
  try {
    await openSettings(page);
    for (const { name } of extensions) {
      const configure = page.getByRole("button", { name: "Configure " + name });
      await configure.focus();
      const frames = await configure.evaluate(async button => {
        const sample = async closing => {
          for (let i = 0; i < 30; i++) {
            await new Promise(requestAnimationFrame);
            const backdrop = document.querySelector(".extension-config-backdrop");
            if (!backdrop || backdrop.inert !== closing) continue;
            const opacity = Number(getComputedStyle(backdrop).opacity);
            const dialog = backdrop.querySelector('[role="dialog"]');
            const scale = dialog.getBoundingClientRect().width / dialog.offsetWidth;
            if (opacity > 0 && opacity < 1 && scale < 0.9999) return true;
          }
          return false;
        };
        button.click();
        const entered = await sample(false);
        const close = document.querySelector(".extension-config-close");
        const backdrop = close.closest(".extension-config-backdrop");
        for (let i = 0; i < 30 && getComputedStyle(backdrop).opacity !== "1"; i++) await new Promise(requestAnimationFrame);
        close.click();
        return [entered, await sample(true), document.activeElement === button];
      });
      assert.deepEqual(frames, [true, true, true], name);
      await page.locator(".extension-config-backdrop").waitFor({ state: "detached" });
    }
  } finally { await context.close(); }
});

test("Fast uses the standard extension actions and configures scope separately from Add", async () => {
  const entry = { id: "pi-n:fast", name: "pi-n-fast", source: "pi-n:fast", path: "fast.ts", required: false, bundled: true, enabled: false, fastScope: "session" };
  const writes = [];
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions" || body.operation === "mcp_catalog") return false;
    if (body.operation === "set_enabled") {
      writes.push([body.enabled, body.fastScope]);
      entry.enabled = body.enabled;
      entry.fastScope = body.fastScope ?? (entry.enabled ? entry.fastScope : "session");
    }
    await route.fulfill({ json: { result: { globalDirectory: "test", extensions: [entry] } } });
    return true;
  });
  const row = page.locator(".extension-settings-row").filter({ hasText: entry.name });
  const button = name => row.getByRole("button", { name, exact: true });
  const configure = button("Configure Fast");
  const dialog = page.getByRole("dialog", { name: "Fast settings" });
  const session = dialog.getByRole("radio", { name: /^Per session/ });
  try {
    await openSettings(page);
    await button("Add extension pi-n-fast").waitFor();
    assert.equal(await row.getByRole("combobox").count(), 0);
    await configure.click();
    assert.ok(await session.isChecked());
    await dialog.getByRole("radio", { name: /^Global/ }).check();
    await until(() => writes.length === 1 && session.isEnabled());
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.ok(await configure.evaluate(el => el === document.activeElement));
    await button("Add extension pi-n-fast").click();
    await row.getByText("Scope · Global").waitFor();
    await configure.click();
    await session.check();
    await dialog.getByRole("button", { name: "Close dialog" }).click();
    await row.getByText("Scope · Per session").waitFor();
    await button("Remove extension pi-n-fast").click();
    await button("Add extension pi-n-fast").waitFor();
    await until(() => writes.length === 4 && configure.isEnabled());
    assert.deepEqual(writes, [[false, "global"], [true, undefined], [true, "session"], [false, undefined]]);
  } finally { await context.close(); }
});

test("Web Search dropdown skips unavailable routes and stays clickable above the extension dialog", async () => {
  const extension = { id: "npm:pi-better-web-search", name: "Web Search", source: "npm", path: "search.ts", required: false, bundled: true, enabled: true };
  const settings = { providers: [{ id: "exa", name: "Exa", available: true, selectable: true, enabled: true, fetch: true }],
    search: "exa", fetch: "keenable", locked: "exa", blocked: true, publicAllowed: false };
  const changes = [];
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions" || body.operation === "mcp_catalog") return false;
    if (body.operation === "configure_web_search") {
      changes.push(body.change);
      settings.search = settings.fetch = body.change.value;
      settings.blocked = false;
    }
    const result = body.operation === "catalog" ? { extensions: [extension], globalDirectory: "test" } : settings;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await openSettings(page);
    const configure = page.getByRole("button", { name: "Configure Web Search" });
    await configure.click();
    const field = page.getByRole("combobox", { name: "Preferred provider" });
    await field.click();
    const menu = page.getByRole("listbox", { name: "Preferred provider" });
    assert.ok(await menu.getByRole("option", { selected: true }).isDisabled());
    await field.press("Home");
    await field.press("ArrowDown");
    const exa = menu.getByRole("option", { name: "Exa", exact: true });
    assert.equal(await field.getAttribute("aria-activedescendant"), await exa.getAttribute("id"));
    await exa.click();
    await until(async () => changes.length === 1 && await field.isEnabled());
    assert.deepEqual(changes, [{ action: "preferred_provider", value: "exa" }]);
    assert.equal(await field.innerText(), "Exa");
    await page.keyboard.press("Escape");
    await field.waitFor({ state: "detached" });
    await configure.click();
    await field.click();
    await menu.getByRole("option", { name: "Auto", exact: true }).click();
    await until(async () => changes.length === 2 && await field.isEnabled());
    assert.deepEqual(changes[1], { action: "preferred_provider", value: null });
    assert.equal(await field.innerText(), "Auto");
    await page.getByText(/Exa handles search and fetch exclusively/).waitFor();
  } finally { await context.close(); }
});

test("Web Search distinguishes public access from local keys and confirms removal on narrow screens", async () => {
  const extension = { id: "npm:pi-better-web-search", name: "Web Search", source: "npm", path: "search.ts", required: false, bundled: true, enabled: true };
  const changes = [];
  let publicAllowed = true, local = false;
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "pi_extensions" || body.operation === "mcp_catalog") return false;
    if (body.operation === "configure_web_search") {
      changes.push(body.change);
      if (body.change.action === "public") publicAllowed = body.change.value;
      else local = body.change.action === "save_key";
    }
    const provider = { id: "keenable", name: "Keenable", enabled: true, fetch: true, available: publicAllowed || local,
      selectable: publicAllowed || local, public: publicAllowed && !local, source: local ? "local" : null };
    const result = body.operation === "catalog" ? { extensions: [extension], globalDirectory: "test" }
      : { providers: [provider], publicAllowed, blocked: false, locked: null, search: null, fetch: null };
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await openSettings(page);
    await page.getByRole("button", { name: "Configure Web Search" }).click();
    await page.setViewportSize({ width: 360, height: 640 });
    const dialog = page.getByRole("dialog", { name: "Web Search settings" });
    const button = name => dialog.getByRole("button", { name, exact: true });
    await dialog.getByText("Public endpoint", { exact: true }).waitFor();
    await dialog.getByRole("checkbox", { name: "Allow the public endpoint" }).uncheck();
    await dialog.getByText("0 of 1 available").waitFor();
    await button("Enter key").click();
    assert.ok(await button("Save").isDisabled());
    const input = dialog.getByLabel("Keenable API Key");
    assert.equal(await input.getAttribute("type"), "password");
    await input.fill("fixture-key");
    await button("Save").click();
    await dialog.getByText("1 of 1 available").waitFor();
    await button("Remove local key for Keenable").click();
    assert.equal(changes.length, 2);
    assert.ok(await dialog.locator(".extension-config-body").evaluate(el => el.scrollWidth <= el.clientWidth));
    await button("Confirm removal").click();
    await dialog.getByText("0 of 1 available").waitFor();
    assert.deepEqual(changes, [
      { action: "public", value: false },
      { action: "save_key", provider: "keenable", value: "fixture-key" },
      { action: "remove_key", provider: "keenable" },
    ]);
  } finally { await context.close(); }
});

test("extension toggles preview independently and retry only the failed selection", async () => {
  const entries = ['A', 'B'].map(name => ({ id: name, name, source: 'fixture', path: name, enabled: false, required: false, bundled: false }));
  const result = () => ({ globalDirectory: 'test', extensions: entries });
  const writes = [];
  const { context, page } = await app(async (route, command, body) => {
    if (command !== 'pi_extensions' || body.operation === 'mcp_catalog') return false;
    if (body.operation === 'catalog') await route.fulfill({ headers: { 'x-pi-n-instance': '11111111-1111-1111-1111-111111111111' }, json: { result: result() } });
    else writes.push(route);
    return true;
  });
  const button = name => page.getByRole('button', { name, exact: true });
  try {
    await openSettings(page);
    await button('Add extension A').click();
    assert.ok(await button('Remove extension A').isDisabled());
    await button('Add extension B').click();
    assert.ok(await button('Remove extension B').isDisabled());
    await until(() => writes.length === 1);
    await page.locator('.settings-modal').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.settings-modal').waitFor({ state: 'detached' });
    await openSettings(page);
    // The mount refresh still reports both disabled. Neither pending row may flash back.
    assert.ok(await button('Remove extension A').isDisabled());
    assert.ok(await button('Remove extension B').isDisabled());
    entries[0].enabled = true;
    await writes[0].fulfill({ json: { result: result() } });
    await until(() => writes.length === 2);
    await writes[1].fulfill({ status: 503, json: { errorInfo: { code: 'CAPACITY_EXCEEDED', message: 'busy', retryable: true } } });
    const b = page.locator('.extension-settings-row').filter({ has: button('Add extension B') });
    await b.getByRole('alert').waitFor();
    assert.ok(await button('Remove extension A').isEnabled());
    await b.getByRole('button', { name: 'Retry' }).click();
    await until(() => writes.length === 3);
    const op = route => route.request().headers()['x-pi-n-operation'];
    assert.ok(op(writes[1]));
    assert.equal(op(writes[2]), op(writes[1]));
    await writes[2].fulfill({ status: 400, json: { error: 'Invalid setting' } });
    await b.getByRole('alert').filter({ hasText: 'Invalid setting' }).waitFor();
    assert.equal(await b.getByRole('button', { name: 'Retry' }).count(), 0);
  } finally { await context.close(); }
});

test("workspace selection survives reload without repository detection", { timeout: 30_000 }, async () => {
  const second = "C:\\Projects\\Second";
  const projects = [
    { ...info, id: repository, lastOpened: 2 },
    { id: second, path: second, name: "Second", lastOpened: 1 },
    { id: "/archived", path: "/archived", name: "Archived", archived: true, lastOpened: 3 },
  ];
  const response = { ...bootstrap, runs: ["fast", "second-run"], conversations: [summary(fast),
    { runId: "second-run", repository: second, title: "Second conversation", phase: "completed", hasActiveExecutions: false }] };
  let holdBootstrap = false, pendingBootstrap;
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command === "bootstrap") {
      if (holdBootstrap) pendingBootstrap = route;
      else await route.fulfill({ json: { result: response } });
      return true;
    }
  }, projects);
  const active = page.locator('.project-workspace-item[aria-current="true"]');
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    assert.equal(await active.getAttribute("aria-label"), `${info.name}\n${repository}`);
    await page.getByRole("button", { name: `Second\n${second}`, exact: true }).click();
    await page.waitForFunction(second => localStorage.getItem("pi_n_last_workspace") === second, second);
    assert.deepEqual(await page.locator(".project-workspace-item strong").allTextContents(), [info.name, "Second"]);

    // Windows aliases use the same workspace identity. Keep bootstrap pending
    // to check the first paint separately from the authoritative restore.
    await page.evaluate(() => localStorage.setItem("pi_n_last_workspace", "\\\\?\\c:\\projects\\second\\"));
    holdBootstrap = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await until(() => !!pendingBootstrap);
    assert.equal(await active.getAttribute("aria-label"), `Second\n${second}`);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_last_workspace")), "\\\\?\\c:\\projects\\second\\");
    holdBootstrap = false;
    await pendingBootstrap.fulfill({ json: { result: response } });
    await page.locator('[data-run-id="second-run"]').waitFor();
    assert.equal(await active.getAttribute("aria-label"), `Second\n${second}`);
    assert.equal(await page.locator('[data-run-id="fast"]').count(), 0);

    // Missing, archived and pre-feature preferences all retain the old fallback.
    for (const lastWorkspace of ["/removed", "/archived", null]) {
      await page.evaluate(value => {
        if (value === null) localStorage.removeItem("pi_n_last_workspace");
        else localStorage.setItem("pi_n_last_workspace", value);
      }, lastWorkspace);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator('[data-run-id="fast"]').waitFor();
      assert.equal(await active.getAttribute("aria-label"), `${info.name}\n${repository}`);
      await page.waitForFunction(repository => localStorage.getItem("pi_n_last_workspace") === repository, repository);
    }
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("switching workspaces fades the conversation list in place as a group", { timeout: 30_000 }, async () => {
  const second = "/second-workspace";
  const secondRuns = ["second-first", "second-later"].map(runId => ({ ...summary(fast), runId, repository: second }));
  const { context, page, errors } = await app(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, runs: ["fast", ...secondRuns.map(run => run.runId)],
      conversations: [summary(fast), ...secondRuns] } } });
    return true;
  }, [{ ...info, id: repository, lastOpened: 2 }, { id: second, path: second, name: "Second", lastOpened: 1 }],
  undefined, false, "no-preference");
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await page.evaluate(() => {
      const list = document.querySelector(".runs-list");
      window.nextConversationPaint = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          const cards = [...list.querySelectorAll('[data-run-id^="second-"]')];
          if (cards.length !== 2) return;
          observer.disconnect();
          resolve({
            opacity: Number(getComputedStyle(list.querySelector(".runs-list-view")).opacity),
            cards: cards.map(card => ({ opacity: getComputedStyle(card).opacity, top: card.getBoundingClientRect().top })),
          });
        });
        observer.observe(list, { childList: true, subtree: true });
      });
    });
    await page.getByRole("button", { name: `Second\n${second}`, exact: true }).click();
    await page.locator('[data-run-id="second-later"]').waitFor();
    const firstFrame = await page.evaluate(() => window.nextConversationPaint);
    assert.ok(firstFrame.opacity > 0 && firstFrame.opacity < 1, "the incoming list is visible during its fade");
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".runs-list-view")).opacity === "1");
    assert.deepEqual(firstFrame.cards, await page.locator('[data-run-id^="second-"]').evaluateAll(cards =>
      cards.map(card => ({ opacity: "1", top: card.getBoundingClientRect().top }))));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a stalled Git branch check does not block a valid workspace", { timeout: 30_000 }, async () => {
  let valid = false;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command !== "repository_status") return false;
    if (!body.includeBranch) await route.fulfill({ json: { result: { repository, valid, error: valid ? null : "Unavailable" } } });
    return true; // Only the lightweight binding check answers.
  });
  try {
    await until(() => calls.some(call => call.command === "repository_status" && call.body.includeBranch));
    await page.locator(".landing-screen textarea").fill("Continue working");
    const send = page.locator(".landing-screen .prompt-box-send-btn");
    await until(() => send.isEnabled());
    await page.clock.fastForward(15_100);
    await until(() => send.isDisabled());
    valid = true;
    await page.clock.fastForward(5_100);
    await until(() => calls.filter(call => call.command === "repository_status" && call.body.includeBranch).length === 2);
    await page.clock.fastForward(15_100);
    await until(() => send.isEnabled());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a missing workspace is retired after switching without repository detection", { timeout: 30_000 }, async () => {
  const missing = "/missing-workspace";
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command !== "repository_status" || body.repository !== missing) return false;
    await route.fulfill({ json: { result: { repository: missing, valid: false, missing: true, error: "Directory not found" } } });
    return true;
  }, [
    { ...info, id: repository, lastOpened: 2 },
    { id: missing, path: missing, name: "Missing", lastOpened: 1 },
  ]);
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await page.getByRole("button", { name: `Missing\n${missing}`, exact: true }).click();
    await page.getByRole("button", { name: `Missing\n${missing}`, exact: true }).waitFor({ state: "detached" });
    await page.waitForFunction(repository => localStorage.getItem("pi_n_last_workspace") === repository, repository);
    assert.equal(await page.locator('.project-workspace-item[aria-current="true"]').getAttribute("aria-label"), `${info.name}\n${repository}`);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi_n_projects")).map(project => project.path)), [repository]);
    assert.equal(calls.filter(call => call.command === "detect_repository" || call.command === "delete_workspace").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("startup restores the viewed conversation, not a background Run, and respects Home on exit", { timeout: 30_000 }, async () => {
  const background = { ...admittedDirect("background", "Still working"),
    ...runFixture("background", 1, { ...workerActivity, direct: "none" }) };
  let snapshot = empty;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot, runs: ["fast", "background"],
      conversations: [summary(background), summary(fast)] };
    else if (command === "snapshot_if_changed" && body.runId === "background") result = fixturePoll(body, background);
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  const card = page.locator('[data-run-id="fast"]');
  const selected = page.locator('[data-run-id="fast"].chosen:not(.is-loading)');
  try {
    await card.click();
    await selected.waitFor();
    snapshot = background;
    await page.reload({ waitUntil: "domcontentloaded" });
    await selected.waitFor();
    await page.locator(".workbench").waitFor();
    assert.equal(calls.filter(c => c.command === "snapshot" && c.body.runId === "fast").length, 2);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.waitFor();
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    assert.equal(await page.locator(".landing-screen textarea").isEnabled(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a slow saved conversation cannot override New conversation or cross data folders", { timeout: 30_000 }, async () => {
  let dataPath = bootstrap.dataPath, hold = false, pending;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, dataPath } } });
      return true;
    }
    if (hold && command === "snapshot" && body.runId === "fast") { pending = route; return true; }
    return false;
  });
  const card = page.locator('[data-run-id="fast"]');
  try {
    await card.click();
    await page.locator(".workbench").waitFor();
    dataPath = "/another-store";
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.waitFor();
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    dataPath = bootstrap.dataPath;
    hold = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await until(() => !!pending);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Keep this draft");
    await pending.fulfill({ json: { result: fast } }).catch(() => {});
    await page.clock.runFor(1000);
    assert.equal(await composer.inputValue(), "Keep this draft");
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("startup ignores a saved conversation no longer in the workspace index", { timeout: 30_000 }, async () => {
  let removed = false;
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (!removed || command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, conversations: [], runs: [] } } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator(".workbench").waitFor();
    removed = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => localStorage.getItem("pi-n-format-v1:/mock:pi_n_last_conversation") === "");
    assert.equal(await page.locator(".landing-screen textarea").isVisible(), true);
    assert.equal(calls.filter(c => c.command === "snapshot" && c.body.runId === "fast").length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("startup waits for bootstrap and rejects stale running summaries without leaving home", { timeout: 30_000 }, async () => {
  const settled = recoveryGraph("failed");
  const { planType: _route, ...stale } = { ...settled.planning, status: "running" };
  let pendingBootstrap;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") { pendingBootstrap = route; return true; }
    if (command === "list_plannings") result = [stale];
    else if (command === "get_planning") result = stale;
    else if (command === "snapshot") result = settled;
    else if (command === "get_planning_output") result = planningPage(body, stale.planningId);
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await until(() => Boolean(pendingBootstrap));
    await page.clock.runFor(2500);
    assert.equal(calls.filter(call => call.command === "list_plannings").length, 0,
      "a planning directory hint must not choose the foreground before bootstrap");
    assert.equal(await page.locator(".landing-screen").isVisible(), true);
    // Even an old running phase cannot make a Run with no writers and a failed
    // Planner active. The durable snapshot, not the stale file, wins.
    await pendingBootstrap.fulfill({ json: { result: { ...recoveryBootstrap(settled), snapshot: settled } } });
    await until(() => calls.some(call => call.command === "snapshot" && call.body.runId === settled.runId));
    await page.clock.runFor(2500);
    assert.equal(await page.locator(".landing-screen").isVisible(), true);
    assert.equal(calls.filter(call => call.command === "get_planning_output").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("startup restores a running Graph follow-up from its own snapshot", { timeout: 30_000 }, async () => {
  const current = recoveryGraph();
  const { planType: _route, ...hint } = current.planning;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = recoveryBootstrap(current);
    else if (command === "list_plannings") result = [hint];
    else if (command === "get_planning") result = hint;
    else if (command === "snapshot") result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current);
    else if (command === "get_planning_output") result = planningPage(body, hint.planningId);
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.getByRole("region", { name: "Planning activity" }).getByText("Recovered Graph follow-up", { exact: true }).waitFor();
    assert.ok(calls.some(call => call.command === "snapshot" && call.body.runId === current.runId),
      "a linked planning hint must be validated before adopting the Run");
    // GraphCanvas is a separate lazy surface; the transcript can mount first.
    await page.locator(".graph-canvas .task-node").first().waitFor({ state: "attached" });
    assert.equal(await page.locator(".graph-canvas .task-node").count(), 80);
    assert.equal(await page.locator(".pane-bottom-chat textarea").isEnabled(), true);
    await page.clock.runFor(4500);
    assert.equal(await page.locator(".graph-canvas .task-node").count(), 80);
    assert.equal(calls.filter(call => call.command === "get_execution_output").length, 0,
      "recovering the Planner must not fan out to 148 node histories");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("authoritative polling resolves a recovered route without a browser routed event", { timeout: 30_000 }, async () => {
  const graph = recoveryGraph();
  const { planType: _route, ...hint } = graph.planning;
  let current = { ...empty, ...runFixture(graph.runId, 1, planningActivity), config, phase: "planning", planningId: hint.planningId, planning: hint,
    events: [{ type: "planning_started", sequence: 1, timestamp: 1 }] };
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...recoveryBootstrap(current), snapshot: current };
    else if (command === "list_plannings") result = [hint];
    else if (command === "get_planning") result = hint;
    else if (command === "snapshot") result = current;
    else if (command === "snapshot_if_changed") {
      const version = current.planType || "pending";
      result = { version, snapshot: body.version === version ? null : current };
    } else if (command === "get_planning_output") result = planningPage(body, hint.planningId);
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.getByRole("region", { name: "Planning activity" }).getByText("Recovered Graph follow-up", { exact: true }).waitFor();
    current = { ...graph, ...runFixture(graph.runId, 2, { approvalSequence: 2, turnOutcome: { status: "awaiting_approval", sequence: 2 } }), approved: false, phase: "awaiting_approval", planning: { ...graph.planning, status: "success" } };
    await page.clock.runFor(2500);
    await until(async () => await page.locator(".graph-canvas .task-node").count() === 80);
    assert.equal(await page.locator(".pane-bottom-chat textarea").isEnabled(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("new conversation invalidates a delayed startup recovery snapshot", { timeout: 30_000 }, async () => {
  const current = recoveryGraph();
  let pendingSnapshot;
  const { context, page, errors, calls } = await app(async (route, command) => {
    let result;
    if (command === "bootstrap") result = recoveryBootstrap(current);
    else if (command === "list_plannings") result = [current.planning];
    else if (command === "snapshot") { pendingSnapshot = route; return true; }
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await until(() => Boolean(pendingSnapshot));
    assert.equal(await page.locator(".landing-screen").isVisible(), true,
      "the incomplete hint must not open a conversation while metadata is pending");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Keep this new conversation");
    await pendingSnapshot.fulfill({ json: { result: current } }).catch(() => {});
    await page.clock.runFor(4500);
    assert.equal(await composer.inputValue(), "Keep this new conversation");
    assert.equal(await page.locator(".landing-screen").isVisible(), true);
    assert.equal(calls.filter(call => call.command === "get_planning_output").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("corrupt browser hints cannot crash startup or prevent authoritative settings from loading", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await app(async () => false,
    [null, 42, { path: 123 }, { path: repository, name: { invalid: true }, lastOpened: "invalid" }],
    { [repository]: [null, "fast", 7] }, false, "reduce", {
      pi_n_config: { repository: null, roleModels: { planner: null }, thinkingLevel: {} },
      pi_n_run_labels: { fast: { invalid: "React child" } },
      pi_n_run_modes: ["serial"],
    });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(page);
    assert.equal(await modelValue(page), "test/old");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a corrupt Provider cache cannot crash the landing composer or prevent a fresh catalog", { timeout: 30_000 }, async () => {
  let pendingCatalog;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command !== "provider_auth" || body.operation !== "catalog") return false;
    pendingCatalog = route;
    return true;
  }, undefined, undefined, false, "reduce", {
    pi_n_composer_model_hint_v1: { ...catalog, models: [{ ...catalog.models[0], id: "cached-only" }, null] },
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await until(() => !!pendingCatalog);
    const draft = page.locator(".landing-screen textarea");
    await draft.fill("Preserved draft");
    await page.getByTestId("composer-model-selector").click();
    const menu = page.getByTestId("composer-model-menu");
    await menu.getByRole("status", { name: "Loading available models…" }).waitFor();
    assert.equal(await menu.locator('[data-model-key]').count(), 0, "discard the whole corrupt hint before its refresh completes");
    await pendingCatalog.fulfill({ json: { result: catalog } });
    await menu.locator('[data-model-key="test/new"]').waitFor();
    assert.equal(await draft.inputValue(), "Preserved draft");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const withdrawn of [false, true]) test(
  `composer startup model hint ${withdrawn ? "rolls back a removed model" : "previews a switch and saves it after confirmation"}`,
  { timeout: 30_000 }, async () => {
    let hold = false, pendingBootstrap, pendingCatalog, pendingSave;
    const { context, page, errors, calls } = await app(async (route, command, body) => {
      if (hold && command === "bootstrap") {
        pendingBootstrap = route;
        return true;
      }
      if (hold && command === "provider_auth" && body.operation === "catalog") {
        pendingCatalog = route;
        return true;
      }
      if (command === "save_config") {
        pendingSave = { route, config: body.config };
        return true;
      }
      return false;
    });
    try {
      await page.waitForFunction(() => localStorage.getItem("pi_n_composer_model_hint_v1"));
      const hint = await page.evaluate(() => JSON.parse(localStorage.getItem("pi_n_composer_model_hint_v1")));
      assert.deepEqual(hint.providers, [], "the durable hint doesn't include provider auth metadata");
      await page.close();
      hold = true;
      // A new window starts with local storage but without the previous JS or session storage.
      const reopened = await context.newPage();
      reopened.on("pageerror", error => errors.push(String(error)));
      await reopened.goto(origin, { waitUntil: "domcontentloaded" });
      await until(() => !!pendingBootstrap && !!pendingCatalog);
      const selector = reopened.getByTestId("composer-model-selector");
      await selector.click();
      const menu = reopened.getByTestId("composer-model-menu");
      const savedChoice = menu.locator('[data-model-key="test/new"]');
      await savedChoice.waitFor();
      assert.equal(await menu.getAttribute("aria-busy"), "true");
      assert.equal(await menu.getByRole("status").count(), 0);
      assert.equal(await savedChoice.isDisabled(), true, "the hint cannot override unloaded settings");
      await pendingBootstrap.fulfill({ json: { result: bootstrap } });
      await until(() => savedChoice.isEnabled());
      assert.equal(await menu.getByRole("status").count(), 0, "refresh cached choices without a status banner");
      await savedChoice.click();
      await selector.getByText("new", { exact: true }).waitFor();
      assert.equal(await selector.getAttribute("aria-busy"), "true");
      const draft = reopened.locator(".landing-screen textarea");
      await draft.fill("Keep my draft for the selected model");
      await draft.press("Enter");
      const confirming = reopened.getByRole("button", { name: "Confirming model selection…", exact: true });
      assert.equal(await confirming.isDisabled(), true);
      assert.equal(calls.some(call => ["save_config", "plan_goal", "plan_goal_stream", "start_direct"].includes(call.command)), false);

      const fresh = { ...catalog, models: catalog.models.map(model => model.id === "old"
        ? { ...model, thinkingLevels: ["high"], thinkingLevelFallbacks: { off: "high" } }
        : { ...model, available: model.id !== "new" || !withdrawn }) };
      await pendingCatalog.fulfill({ json: { result: fresh } });
      if (withdrawn) {
        await reopened.getByText("That model is no longer available. Choose another model.").waitFor();
        await selector.getByText("old", { exact: true }).waitFor();
        assert.equal(pendingSave, undefined);
        await selector.click();
        assert.equal(await menu.locator('[data-model-key="test/new"]').count(), 0);
      } else {
        await until(() => !!pendingSave);
        assert.equal(pendingSave.config.model, "test/new");
        assert.equal(await confirming.isDisabled(), true, "don't send before the chosen model is persisted");
        await pendingSave.route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, config: pendingSave.config } } });
        await reopened.waitForFunction(() => !document.querySelector('[data-testid="composer-model-selector"]').hasAttribute("aria-busy"));
        await selector.getByText("new", { exact: true }).waitFor();
        assert.equal(await reopened.getByRole("button", { name: "Send message", exact: true }).isEnabled(), true);
      }
      assert.equal(await draft.inputValue(), "Keep my draft for the selected model");
      assert.equal(calls.filter(call => call.command === "provider_auth" && call.body.operation === "catalog").length, 2,
        "one catalog read per launch; picker and validation join the startup read");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  },
);

test("Feedback defaults off and is staged until saved, then survives reopening and reload", { timeout: 30_000 }, async () => {
  let saved = { ...config };
  let saves = 0;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap" || command === "save_config") {
      if (command === "save_config") { saved = body.config; saves++; }
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: command === "bootstrap" || body.runId ? fast : empty, config: saved } } });
      return true;
    }
    return false;
  });
  try {
    await openSettings(page);
    const feedback = () => page.getByRole("checkbox", { name: "Enable Feedback", exact: true });
    const budget = () => page.getByRole("spinbutton", { name: "Feedback rework budget", exact: true });
    assert.equal(await feedback().isChecked(), false);
    assert.equal(await budget().isDisabled(), true);
    await feedback().check();
    assert.equal(await budget().isEnabled(), true);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await openSettings(page);
    assert.equal(await feedback().isChecked(), false);
    assert.equal(saves, 0);
    await feedback().check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "hidden" });
    assert.equal(saved.feedbackEnabled, true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await openSettings(page);
    assert.equal(await feedback().isChecked(), true);
    await feedback().uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "hidden" });
    assert.equal(saved.feedbackEnabled, false);
    assert.equal(saved.maxFeedback, config.maxFeedback);
    assert.equal(saves, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Feedback opt-out preserves old session edges and hides the legend only for disabled sessions", { timeout: 30_000 }, async () => {
  let saved = { ...config, feedbackEnabled: true };
  const makeRun = (runId, enabled, legacy = false) => ({
    ...empty, ...runFixture(runId, 1), config: { ...config, ...(legacy ? {} : { feedbackEnabled: enabled }) },
    planType: "graph", approved: true, paused: true, phase: "paused",
    originalGoal: `Goal ${runId}`, graph: { nodes: [{ id: "a", task: "Build" }, { id: "b", task: "Review" }],
      edges: [{ from: "a", to: "b", feedback: false }, ...(enabled ? [{ from: "b", to: "a", feedback: true }] : [])] },
    nodes: { a: { status: "waiting", revision: 1 }, b: { status: "waiting", revision: 1 } },
  });
  const runs = { fast: makeRun("fast", true), disabled: makeRun("disabled", false),
    legacy: makeRun("legacy", true, true), legacyDisabled: makeRun("legacyDisabled", false, true) };
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, config: saved, snapshot: runs.fast, runs: Object.keys(runs), conversations: Object.values(runs).map(summary) };
    else if (["history", "snapshot", "load_run"].includes(command)) result = runs[body.runId] ?? runs.fast;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, runs[body.runId]);
    else if (command === "save_config") {
      saved = body.config;
      result = { ...bootstrap, config: saved, snapshot: body.runId ? runs[body.runId] : empty, runs: Object.keys(runs) };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  const edges = () => page.locator('.graph-canvas .react-flow__edge');
  const legend = () => page.locator('.graph-note');
  try {
    await page.locator('[data-run-id="fast"]').click();
    await until(async () => await edges().count() === 2);
    assert.equal(await legend().count(), 1);
    await page.locator('[data-run-id="legacyDisabled"]').click();
    await until(async () => await edges().count() === 1);
    assert.equal(await legend().count(), 0, "legacy sessions without feedback routes stay disabled even when defaults are on");
    await page.locator('[data-run-id="fast"]').click();
    await until(async () => await edges().count() === 2);
    await openSettings(page);
    await page.getByRole("checkbox", { name: "Enable Feedback", exact: true }).uncheck();
    await page.locator('.save-config-btn').click();
    await page.locator('.settings-modal').waitFor({ state: "hidden" });
    assert.equal(saved.feedbackEnabled, false);
    assert.equal(await edges().count(), 2, "saving opt-out cannot hide a still-active historical route");
    assert.equal(await legend().count(), 1, "the old session retains its edge explanation");
    await page.locator('[data-run-id="disabled"]').click();
    await until(async () => await edges().count() === 1);
    assert.equal(await legend().count(), 0, "the entire edge-type legend is absent for a disabled session");
    await page.locator('[data-run-id="legacy"]').click();
    await until(async () => await edges().count() === 2);
    assert.equal(await legend().count(), 1, "legacy routes remain visible even without the new setting field");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-run-id="fast"]').click();
    await until(async () => await edges().count() === 2);
    assert.equal(await legend().count(), 1);
    await openSettings(page);
    assert.equal(await page.getByRole("checkbox", { name: "Enable Feedback", exact: true }).isChecked(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("unindexed Run IDs never trigger per-history bootstrap expansion", { timeout: 30_000 }, async () => {
  let stalled = 0;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, runs: ["fast", "slow"] } } }); return true;
    }
    if (command === "history" && body.runId === "slow") { stalled++; return true; }
    return false;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    assert.equal(await page.locator(".sidebar-skeleton-wrap").count(), 0);
    assert.equal(await page.locator('[data-run-id="slow"]').count(), 0, "unvalidated ownership stays hidden");
    assert.equal(stalled, 0, "the authoritative index replaces the retired runs-list fallback");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/old", "backend settings are ready before all histories finish");
    await page.clock.fastForward(15_001);
    await page.clock.runFor(1);
    assert.equal(await page.locator('[data-run-id="fast"]').count(), 1);
    assert.equal(await page.locator(".runs-list").getByRole("alert").count(), 0);
    assert.equal(await page.locator(".runs-list").getByRole("button", { name: "Retry", exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("prewarmed summaries render every sidebar card without histories or repository status", { timeout: 30_000 }, async () => {
  const summaries = [
    { runId: "slow", repository, title: "Ready without history", planType: "serial", phase: "completed", hasActiveExecutions: false },
    { runId: "blank", repository, title: "", planType: "graph", phase: "completed", hasActiveExecutions: false },
    { runId: "foreign", repository: "/other", title: "Other workspace", phase: "completed", hasActiveExecutions: false },
  ];
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, conversations: summaries,
        runs: summaries.map(item => item.runId), repositoryInfo: null } } });
      return true;
    }
    if (command === "history") return true; // deliberately stalled
    return false;
  }, undefined, { [repository]: ["fast", "foreign"] });
  try {
    await page.locator('[data-run-id="slow"]').waitFor();
    await page.locator('[data-run-id="blank"]').waitFor();
    assert.equal(await page.locator('[data-run-id="foreign"]').count(), 0);
    assert.equal(await page.locator('[data-run-id="fast"]').count(), 0, "stale browser cards are not authoritative");
    assert.deepEqual(await page.locator(".run-item").evaluateAll(items => items.map(item => item.dataset.runId)), ["slow", "blank"]);
    assert.equal(await page.locator(".sidebar-skeleton-wrap").count(), 0);
    assert.equal(await page.locator('[data-run-id="blank"] .is-resolving').count(), 0, "a blank title is resolved");
    assert.equal(calls.filter(call => call.command === "history").length, 0);
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0, "restoring a workspace needs no repository detection");
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_workspace_runs"))), {
      [repository]: ["slow", "blank"], "/other": ["foreign"],
    });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar summaries seed live status and watchdogs without polling settled Runs", { timeout: 30_000 }, async () => {
  const snapshots = {
    done: { ...fast, ...settledFixture("done", 1) },
    background: { ...fast, ...runFixture("background", 1, { active: true, live: true, scheduling: true }), phase: "running" },
    standalone: { ...fast, ...runFixture("standalone", 1, { active: true, live: true, activity: ["mergerRunning"] }), mergers: [{ id: "merger", node: "merger", mergerTarget: { kind: "publication" }, status: "running", output: "" }] },
  };
  const summaries = fixtureSummaries(Object.values(snapshots)).map(item => ({ ...item, title: item.runId }));
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ headers: { "x-pi-n-events": "1" }, json: { result: {
        ...bootstrap, snapshot: empty, conversations: summaries, runs: Object.keys(snapshots),
      } } });
      return true;
    }
    if (command === "snapshot") {
      await route.fulfill({ json: { result: snapshots[body.runId] } });
      return true;
    }
    if (command === "snapshot_if_changed") {
      const snapshot = snapshots[body.runId];
      await route.fulfill({ json: { result: { version: snapshot.phase, snapshot } } });
      return true;
    }
    return false;
  }, undefined, undefined, true);
  try {
    const working = page.locator('[data-run-id="background"] .running-pulse');
    await working.waitFor();
    assert.deepEqual(await working.evaluate(dot => {
      const style = getComputedStyle(dot);
      return [style.width, style.animationName, style.boxShadow !== "none"];
    }), ["5px", "none", true], "reduced motion keeps the smaller working dot and its glow without pulsing");
    const withDotWidth = await page.locator('[data-run-id="background"] .run-title-text').evaluate(el => el.getBoundingClientRect().width);
    snapshots.background = { ...snapshots.background, ...settledFixture("background", 2), phase: "completed" };
    // No SSE change is delivered: the bounded watchdog must see completion.
    await page.clock.runFor(4500);
    const card = page.locator('[data-run-id="background"]');
    const unread = card.locator(".run-dot.is-unread");
    await unread.waitFor();
    assert.equal(await card.getAttribute("aria-description"), "Unread");
    assert.equal(await unread.evaluate(el => getComputedStyle(el).animationName), "none");
    assert.equal(await unread.evaluate(el => getComputedStyle(el).boxShadow), "none");
    assert.equal(await unread.evaluate(el => getComputedStyle(el).width), "8px");
    const polls = calls.filter(call => call.command === "snapshot_if_changed").map(call => call.body.runId);
    assert.ok(polls.includes("background"));
    assert.ok(polls.includes("standalone"), "a running standalone Merger is watched even in completed phase");
    assert.equal(polls.includes("done"), false);
    assert.equal(calls.filter(call => call.command === "history").length, 0);
    await unread.click();
    await card.locator(".run-dot").waitFor({ state: "detached" });
    const withoutDotWidth = await card.locator(".run-title-text").evaluate(el => el.getBoundingClientRect().width);
    assert.ok(withoutDotWidth > withDotWidth + 10,
      `title should expand after reading the result (${withDotWidth} -> ${withoutDotWidth})`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('background Bash wait changes the footer and pauses the sidebar pulse until wake without a snapshot change', { timeout: 30_000 }, async () => {
  const direct = { ...fast, ...runFixture('direct', 1, workerActivity), planType: 'serial', phase: 'running', events: [directOpened],
    graph: { ...fast.graph, nodes: [{ id: 'task', task: 'Run command' }] }, nodes: { task: { status: 'running' } },
    executions: [{ id: 'current', node: 'task', status: 'running', output: '' }] };
  let activity = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === 'bootstrap') {
      await route.fulfill({ headers: { 'x-pi-n-events': '1' }, json: { result: {
        ...bootstrap, conversations: [summary(fast), summary(direct)], runs: ['fast', 'direct'],
      } } });
      return true;
    }
    if (body.runId !== 'direct') return false;
    if (['history', 'snapshot', 'load_run'].includes(command)) {
      await route.fulfill({ json: { result: direct } });
      return true;
    }
    if (command !== 'snapshot_if_changed') return false;
    await route.fulfill({ json: { result: { version: 'same', snapshot: body.version ? null : direct, activity } } });
    return true;
  }, undefined, undefined, true, 'no-preference');
  try {
    const pulse = page.locator('[data-run-id="direct"] .running-pulse');
    await pulse.waitFor();
    await page.locator('[data-run-id="direct"]').click();
    const working = page.getByRole('status', { name: 'Working…', exact: true });
    await working.waitFor();
    const prefix = await working.locator('.working-indicator-prefix').elementHandle();
    const before = await prefix.boundingBox();
    const transition = await working.evaluateHandle(status => {
      const observed = { staggeredExit: false, staggeredEntry: false };
      const dots = status.querySelector('.working-indicator-dots');
      const opacity = el => Number(getComputedStyle(el).opacity);
      const sample = () => {
        if (dots.isConnected) {
          observed.staggeredExit ||= opacity(dots) < opacity(dots.previousElementSibling);
        } else {
          const words = status.querySelectorAll('.worked-indicator-words > span');
          if (words.length) {
            observed.staggeredEntry ||= opacity(words[0]) > opacity(words[1]);
            if (opacity(words[words.length - 1]) === 1) return;
          }
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return observed;
    });
    activity = [{ kind: 'bash_wait', nodes: ['current'] }];
    await pulse.waitFor({ state: 'detached' });
    const waiting = page.getByRole('status', { name: 'Waiting background task…', exact: true });
    await page.waitForFunction(() => {
      const last = document.querySelector('.working-indicator .worked-indicator-words > span:last-child');
      return last && getComputedStyle(last).opacity === '1';
    });
    assert.deepEqual(await transition.jsonValue(), { staggeredExit: true, staggeredEntry: true });
    assert.equal(await waiting.textContent(), 'Waiting background task...');
    assert.equal(await prefix.textContent(), 'W');
    assert.deepEqual(await prefix.boundingBox(), before);
    assert.equal(await waiting.locator('.working-indicator-dot').count(), 3);
    activity = [];
    await pulse.waitFor();
    await working.locator('.working-indicator-active .working-indicator-dots').waitFor();
    assert.equal(await working.textContent(), 'Working...');
    assert.deepEqual(await prefix.boundingBox(), before);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar keeps the live dot through planning, follow-ups and standalone Mergers", { timeout: 30_000 }, async () => {
  const running = { id: "merger", node: "merger", status: "running", output: "" };
  const snapshots = {
    // The Planner turn owns the card before any node executes.
    planning: { ...fast, ...runFixture("planning", 1, { active: true, live: true }), phase: "planning" },
    // Source-direct work keeps `followup` while its executions still write.
    followup: { ...fast, ...runFixture("followup", 1, { live: true, active: true, activity: ["executionRunning"] }), phase: "followup", executions: [{ ...running, node: "edit" }] },
    // A settled source-direct edit also leaves `followup` behind it.
    edited: { ...fast, ...runFixture("edited", 1), phase: "followup" },
    // A standalone publication Merger leaves the Run phase `completed`.
    standalone: { ...fast, ...runFixture("standalone", 1, { active: true, live: true, activity: ["mergerRunning"] }), mergers: [{ ...running, mergerTarget: { kind: "publication" } }] },
    settled: { ...fast, ...settledFixture("settled", 1) },
  };
  const summaries = fixtureSummaries(Object.values(snapshots)).map(item => ({ ...item, title: item.runId }));
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: snapshots.settled,
        conversations: summaries, runs: summaries.map(item => item.runId) } } });
      return true;
    }
    if (command === "snapshot_if_changed") {
      const snapshot = snapshots[body.runId];
      await route.fulfill({ json: { result: fixturePoll(body, snapshot, String(snapshot.eventCursor)) } });
      return true;
    }
    return false;
  }, undefined, undefined, true);
  try {
    for (const runId of ["planning", "followup", "standalone"]) {
      await page.locator(`[data-run-id="${runId}"] .running-pulse`).waitFor();
    }
    assert.equal(await page.locator('[data-run-id="settled"] .run-dot').count(), 0, "a settled Run keeps its card quiet");
    assert.equal(await page.locator('[data-run-id="edited"] .run-dot').count(), 0, "a settled source-direct edit is not live work");
    snapshots.standalone = { ...snapshots.standalone, ...settledFixture("standalone", 2),
      mergers: [{ ...running, mergerTarget: { kind: "publication" }, status: "success" }] };
    // No SSE change is delivered: the bounded watchdog must replace the pulse with the unread light.
    await page.clock.runFor(4500);
    await page.locator('[data-run-id="standalone"] .run-dot.is-unread').waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar pulses immediately on submit, marks detached completion unread, and keeps scrollable cards unclipped", { timeout: 30_000 }, async () => {
  let releasePlan;
  const planGate = new Promise(resolve => { releasePlan = resolve; });
  const manySummaries = Array.from({ length: 50 }, (_, i) => ({
    runId: `hist-${i}`,
    repository,
    title: `Conversation card ${i} with a longer title to verify layout and scrolling`,
    phase: "completed",
    hasActiveExecutions: false,
  }));
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty,
        conversations: manySummaries, runs: manySummaries.map(item => item.runId) } } });
      return true;
    }
    if (command === "start_direct") {
      await planGate;
      const doneSnapshot = { ...admittedDirect("fresh-run", body.goal), ...settledFixture("fresh-run", 2),
        phase: "completed", nodes: { task: { status: "completed", revision: 1 } } };
      await route.fulfill({ json: { result: doneSnapshot } });
      return true;
    }
    return false;
  });
  try {
    await page.locator(".runs-list .run-item").first().waitFor();
    // Overflowing the conversation list must not create horizontal overflow or shift cards left.
    const scrollMetrics = await page.locator(".runs-list").evaluate(list => {
      list.scrollLeft = 20;
      const listRect = list.getBoundingClientRect();
      const firstCard = list.querySelector(".run-item");
      const cardRect = firstCard.getBoundingClientRect();
      return {
        scrollableY: list.scrollHeight > list.clientHeight,
        scrollWidth: list.scrollWidth,
        clientWidth: list.clientWidth,
        scrollLeft: list.scrollLeft,
        cardLeftDelta: Math.round(cardRect.left - listRect.left),
      };
    });
    assert.equal(scrollMetrics.scrollableY, true);
    assert.ok(scrollMetrics.scrollWidth <= scrollMetrics.clientWidth, JSON.stringify(scrollMetrics));
    assert.equal(scrollMetrics.scrollLeft, 0);
    assert.equal(scrollMetrics.cardLeftDelta, 0);

    // Submitting a new prompt shows the pulse immediately on the provisional card before the backend responds.
    await page.locator(".landing-screen textarea").fill("Check immediate pulse and full-width text reflow after completion");
    await page.locator(".landing-screen textarea").press("Enter");
    const pendingCard = page.locator('.run-item[data-run-id^="pending-"]');
    await pendingCard.waitFor();
    assert.equal(await pendingCard.locator(".running-pulse").count(), 1, "pulse must appear immediately without waiting for backend");
    const pendingTitleWidth = await pendingCard.locator(".run-title-text").evaluate(el => el.getBoundingClientRect().width);

    // Navigating away before admission must leave an unread light on the durable card.
    await page.locator(".runs-label .sidebar-add-btn").click();
    releasePlan();
    const durableCard = page.locator('.run-item[data-run-id="fresh-run"]');
    await durableCard.waitFor();
    await durableCard.locator(".run-dot.is-unread").waitFor();
    const settledTitleWidth = await durableCard.locator(".run-title-text").evaluate(el => el.getBoundingClientRect().width);
    assert.equal(settledTitleWidth, pendingTitleWidth, "the steady light reuses the pulse slot");
    assert.deepEqual(errors, []);
  } finally {
    releasePlan();
    await context.close();
  }
});

test("paused sidebar cards stop pulsing after writers drain even with dirty descendants", { timeout: 30_000 }, async () => {
  const paused = { ...fast, ...runFixture("paused", 1), phase: "paused", paused: true, approved: true,
    originalGoal: "Paused work", graph: { nodes: [{ id: "qa", task: "Review" }], edges: [] },
    nodes: { qa: { status: "dirty", revision: 2 } } };
  const running = { id: "worker", node: "qa", status: "running", output: "" };
  const snapshots = { paused, draining: { ...paused, ...runFixture("draining", 1, { active: true, live: true, activity: ["executionRunning"] }), executions: [running] } };
  const summaries = fixtureSummaries(Object.values(snapshots)).map(item => ({ ...item, title: item.runId }));
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: empty,
      conversations: summaries, runs: Object.keys(snapshots) };
    else if (["load_run", "snapshot", "history"].includes(command)) result = snapshots[body.runId];
    else if (command === "snapshot_if_changed") {
      const snapshot = snapshots[body.runId];
      result = { version: JSON.stringify(snapshot), snapshot };
    } else return false;
    await route.fulfill({ headers: { "x-pi-n-events": "1" }, json: { result } });
    return true;
  }, undefined, undefined, true);
  try {
    await page.locator('[data-run-id="draining"] .running-pulse').waitFor();
    assert.equal(await page.locator('[data-run-id="paused"] .running-pulse').count(), 0,
      "the summary does not count queued dirty results as writers");
    await page.locator('[data-run-id="paused"]').click();
    await page.locator('[data-run-id="paused"][aria-current="true"]').waitFor();
    assert.equal(await page.locator('[data-run-id="paused"] .running-pulse').count(), 0,
      "opening the paused snapshot must not turn the pulse back on");
    snapshots.draining = { ...snapshots.draining, ...runFixture("draining", 2), executions: [{ ...running, status: "paused" }] };
    await page.clock.runFor(2500);
    await until(async () => await page.locator('[data-run-id="draining"] .running-pulse').count() === 0);
    const drainPolls = () => calls.filter(call => call.command === "snapshot_if_changed" && call.body.runId === "draining").length;
    const settledPollCount = drainPolls();
    assert.ok(settledPollCount > 0, "paused writers remain watched until they drain");
    await page.clock.runFor(4500);
    assert.equal(drainPolls(), settledPollCount, "dirty descendants do not keep a settled background Run on the writer watchdog");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an unavailable card stays dormant until opened and then reports live publication phases", { timeout: 30_000 }, async () => {
  const restored = { ...fast, ...runFixture("damaged", 1, { live: true, active: true, activity: ["publishing"], workbench: { publication: "publishing" } }), planType: "graph", phase: "publishing", approved: true,
    originalGoal: "Publish", graph: { nodes: [{ id: "task", task: "Publish" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    publication: { repository, heads: ["task"], status: "publishing", startedAt: 1 } };
  let phase = "capture";
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "bootstrap") await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty,
      conversations: [summary(fast)], unavailableConversationIds: ["damaged"],
    } } });
    else if (command === "snapshot" && body.runId === "damaged") await route.fulfill({ json: { result: restored } });
    else if (command === "snapshot_if_changed" && body.runId === "damaged") await route.fulfill({ json: { result: {
      version: phase, snapshot: restored, activity: [{ kind: "publication", nodes: [], phase }],
    } } });
    else return false;
    return true;
  }, undefined, { [repository]: ["damaged", "deleted"] });
  try {
    const card = page.locator('[data-run-id="damaged"]');
    await card.waitFor();
    assert.equal(await page.locator('[data-run-id="deleted"]').count(), 0);
    await page.clock.runFor(4500);
    assert.equal(calls.some(call => call.command === "snapshot_if_changed" && call.body.runId === "damaged"), false);
    await card.click();
    const footer = page.locator(".graph-bottom");
    await footer.getByText("Preparing the source snapshot for publication").waitFor();
    phase = "verify_result";
    await page.clock.runFor(2500);
    await footer.getByText("Verifying published files").waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first-launch workspace discovery is asynchronous and restores the detected workspace", { timeout: 30_000 }, async () => {
  let discovery;
  const fresh = { ...bootstrap, config: { ...config, repository: "" }, snapshot: empty, repositoryInfo: null,
    conversations: [{ runId: "discovered", repository: "/discovered", title: "Discovered", phase: "completed", hasActiveExecutions: false }] };
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "bootstrap") { await route.fulfill({ json: { result: fresh } }); return true; }
    if (command === "detect_repository") { discovery = route; return true; }
    if (command === "save_config") {
      await route.fulfill({ json: { result: { ...fresh, config: body.config } } }); return true;
    }
    return false;
  }, null);
  try {
    await until(() => !!discovery);
    assert.equal(calls.find(call => call.command === "detect_repository").body.path, null);
    assert.equal(await page.locator(".sidebar-skeleton-wrap").count(), 0, "discovery cannot block the sidebar");
    await discovery.fulfill({ json: { result: { path: "/discovered", name: "Discovered workspace" } } });
    await page.locator('[data-run-id="discovered"]').waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).repository), "/discovered");
    assert.equal(calls.filter(call => call.command === "save_config").length, 0, "discovery must not overwrite model defaults");
    assert.equal(await page.locator(".project-workspace-item").count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first-launch discovery retires the old picker operation without locking the new composer", { timeout: 30_000 }, async () => {
  let discovery, picker;
  const fresh = { ...bootstrap, config: { ...config, repository: "" }, snapshot: empty, repositoryInfo: null, conversations: [] };
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") { await route.fulfill({ json: { result: fresh } }); return true; }
    if (command === "detect_repository") { discovery = route; return true; }
    if (command === "pick_repository") { picker = route; return true; }
    if (command === "repository_status") {
      await route.fulfill({ json: { result: { repository: body.repository, valid: true, error: null } } });
      return true;
    }
    return false;
  }, null);
  try {
    await until(() => !!discovery);
    const add = page.getByRole("button", { name: "Add or open a local Git repository" });
    await add.click();
    await until(() => !!picker);
    await discovery.fulfill({ json: { result: { path: "/discovered", name: "Discovered workspace" } } });
    await page.locator(".project-workspace-item.active").waitFor();
    await picker.fulfill({ json: { result: { supported: true, cancelled: true } } });
    await add.and(page.locator('[aria-busy="false"]')).waitFor();
    await page.locator(".landing-screen textarea").fill("Continue in this workspace");
    await until(() => page.locator(".landing-screen .prompt-box-send-btn").isEnabled());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first-launch discovery cannot be overwritten by an older settings response", { timeout: 30_000 }, async () => {
  let discovery, saving;
  const fresh = { ...bootstrap, config: { ...config, repository: "" }, snapshot: empty, repositoryInfo: null, conversations: [] };
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") { await route.fulfill({ json: { result: fresh } }); return true; }
    if (command === "detect_repository") { discovery = route; return true; }
    if (command === "save_config") { saving = { route, config: body.config }; return true; }
    return false;
  }, null);
  try {
    await until(() => !!discovery);
    await openSettings(page);
    await choose(roleField(page), "test/new");
    await page.locator(".save-config-btn").click();
    await until(() => !!saving);
    assert.equal(saving.config.maxFeedback, 3, "saving preserves the configured feedback budget");
    await discovery.fulfill({ json: { result: { path: "/discovered", name: "Discovered" } } });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).repository === "/discovered");
    await saving.route.fulfill({ json: { result: { ...fresh, config: saving.config } } });
    await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).repository), "/discovered");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first-launch discovery never restores a deliberately empty workspace list", { timeout: 30_000 }, async () => {
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, config: { ...config, repository: "" },
      snapshot: empty, repositoryInfo: null, conversations: [] } } });
    return true;
  }, []);
  try {
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).repository === "");
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0);
    assert.equal(await page.locator(".project-workspace-item").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sending without a workspace shows a working-folder banner and keeps Settings closed", { timeout: 30_000 }, async () => {
  const fresh = { ...bootstrap, config: { ...config, repository: "" }, snapshot: empty,
    runs: [], conversations: [], repositoryInfo: null };
  const { context, page, calls } = await app(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: fresh } });
    return true;
  }, []);
  try {
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config"))?.repository === "");
    const composer = page.locator(".landing-screen textarea");
    const draft = "Start a conversation";
    await composer.fill(draft);
    await composer.press("Enter");

    await page.getByRole("alert").getByText(/select a working folder.*sidebar/i).waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(await composer.inputValue(), draft);
    assert.equal(calls.some(openingRequest), false);
  } finally { await context.close(); }
});

test("a cold browser restores the configured workspace without repository detection", { timeout: 30_000 }, async () => {
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, repositoryInfo: null,
        conversations: [{ runId: "cold", repository, title: "Cold browser conversation" }] } } });
      return true;
    }
    return false;
  }, null);
  try {
    await page.locator('[data-run-id="cold"]').waitFor();
    assert.equal(await page.locator(".project-workspace-item").count(), 1);
    assert.equal(await page.locator(".sidebar-skeleton-wrap").count(), 0);
    assert.equal(calls.filter(call => call.command === "history").length, 0);
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("empty authoritative summary index removes stale cached cards without requesting history", { timeout: 30_000 }, async () => {
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, conversations: [] } } });
    return true;
  }, undefined, { [repository]: ["fast"] });
  try {
    await page.locator(".run-placeholder").waitFor();
    assert.equal(await page.locator(".sidebar-skeleton-wrap").count(), 0);
    assert.equal(calls.filter(call => call.command === "history").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("conversation settings stay scoped and new conversations use defaults", { timeout: 30_000 }, async () => {
  const globalConfig = { ...config, model: "test/plain" };
  const other = { ...fast, ...settledFixture("other", 1), phase: "completed",
    originalGoal: "Other conversation", graph: fast.graph,
    config: { ...config, model: "test/old" },
    modelConfig: { model: "test/new", thinkingLevel: "high" } };
  const snapshots = { fast, other };
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, config: globalConfig, snapshot: fast, runs: ["fast", "other"], conversations: Object.values(snapshots).map(summary) } } });
      return true;
    }
    if (["history", "snapshot", "load_run"].includes(command)) {
      await route.fulfill({ json: { result: snapshots[body.runId] || fast } }); return true;
    }
    return false;
  });
  const openConversation = async id => {
    await page.locator(`[data-run-id="${id}"]`).click();
    await page.waitForFunction(id => {
      const item = document.querySelector(`[data-run-id="${id}"]`);
      return item?.classList.contains("chosen") && !item.classList.contains("is-loading");
    }, id);
  };
  const thinking = () => roleField(page, 0, "Reasoning level").getAttribute("value");
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await page.locator('[data-run-id="other"]').waitFor();
    await openConversation("other");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/new", "the conversation override is loaded");
    assert.equal(await thinking(), "high");
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });

    await openConversation("fast");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/old",
      "a conversation that never switched models keeps its creation settings");
    assert.equal(await thinking(), "off");
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });

    await page.getByRole("button", { name: "New conversation" }).click();
    await openSettings(page);
    assert.equal(await modelValue(page), "test/plain",
      "a new conversation uses the global settings composition");
    assert.equal(await thinking(), "off");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Settings outside a conversation changes defaults but not existing Runs", { timeout: 30_000 }, async () => {
  let defaults = config;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, config: defaults } } }); return true;
    }
    if (command === "save_config") {
      assert.equal(body.runId, undefined);
      defaults = body.config;
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: defaults } } }); return true;
    }
    return false;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(page);
    await choose(roleField(page), "test/new");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(defaults.roleModels.nodeAgent.model, "test/new");
    await page.locator('[data-run-id="fast"]').click();
    await openSettings(page);
    assert.equal(await modelValue(page), "test/old", "existing conversation retains its own profile");
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await openSettings(page);
    assert.equal(await modelValue(page), "test/new", "new conversations inherit the saved defaults");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a closing Settings modal cannot open a late OAuth authorization page", { timeout: 30_000 }, async () => {
  let loginRequest;
  const cancelled = [];
  const pending = { id: "closing-oauth", provider: "test", status: "pending", prompt: null, error: null,
    events: [{ type: "auth_url", url: "https://example.com/authorize" }] };
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "login") { loginRequest = route; return true; }
    if (body.operation === "cancel") cancelled.push(body.id);
    const result = body.operation === "catalog" ? { ...catalog,
      providers: [{ id: "test", name: "Test", configured: false, methods: [{ id: "oauth", name: "OAuth" }] }] }
      : body.operation === "cancel" ? { ...pending, status: "cancelled" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  }, undefined, undefined, false, "no-preference");
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(page);
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await page.evaluate(() => { window.authOpened = []; window.open = url => { window.authOpened.push(url); return null; }; });
    await page.locator(".providers-grid-title").click();
    await page.clock.runFor(300);
    await page.locator(".login-btn").click();
    await until(() => !!loginRequest);
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    assert.equal(await page.locator(".settings-modal").count(), 1, "the modal remains mounted for its exit animation");
    await loginRequest.fulfill({ json: { result: pending } });
    await page.locator(".provider-oauth-btn").waitFor({ state: "attached" });
    await page.waitForTimeout(50);
    assert.deepEqual(await page.evaluate(() => window.authOpened), [], "closing Settings revokes automatic browser opening immediately");
    await page.clock.runFor(300);
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await until(() => cancelled.includes(pending.id));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a delayed Settings snapshot cannot overwrite newly saved role models", { timeout: 30_000 }, async () => {
  let current = fast, stallReads = false;
  const pendingReads = [], savedConfigs = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (["history", "snapshot", "load_run"].includes(command)) {
      if (command === "snapshot" && stallReads) pendingReads.push({ route, snapshot: current });
      else await route.fulfill({ json: { result: current } });
      return true;
    }
    if (command !== "save_config") return false;
    assert.equal(body.runId, "fast");
    savedConfigs.push(body.config);
    current = { ...current, ...runFixture("fast", current.eventCursor + 1, { turnOutcome: current.turnOutcome }), modelConfig: { model: body.config.model, thinkingLevel: body.config.thinkingLevel, roleModels: body.config.roleModels } };
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: current } } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.waitForFunction(() => document.querySelector('[data-run-id="fast"]')?.classList.contains("chosen") &&
      !document.querySelector('[data-run-id="fast"]')?.classList.contains("is-loading"));
    stallReads = true;
    await openSettings(page);
    await until(() => pendingReads.length === 1);
    await choose(roleField(page), "test/new");
    await choose(roleField(page, 1), "test/plain");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(savedConfigs[0].model, "test/new");
    assert.equal(savedConfigs[0].roleModels.planner.model, "test/plain");
    await pendingReads[0].route.fulfill({ json: { result: pendingReads[0].snapshot } });
    await page.waitForTimeout(100);
    await openSettings(page); // Its own refresh stays pending while we inspect the saved projection.
    await until(() => pendingReads.length === 2);
    assert.equal(await modelValue(page), "test/new", "a pre-save snapshot must not roll back the accepted Node Agent selection");
    assert.equal(await modelValue(page, 1), "test/plain");
    await pendingReads[1].route.fulfill({ json: { result: current } });
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(savedConfigs[1].model, "test/new", "saving again must not persist a rolled-back selection");
    assert.equal(savedConfigs[1].roleModels.planner.model, "test/plain");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const action of ["Settings save", "conversation reopen"]) test(`a delayed ${action} cannot roll back a newer Run snapshot`, { timeout: 30_000 }, async () => {
  const saving = action === "Settings save";
  const running = { ...fast, ...runFixture(fast.runId, 1, { active: true, live: true, scheduling: true, activity: ["nodeRunning"] }), planType: "graph", phase: "running", approved: true,
    graph: { ...fast.graph, nodes: [{ id: "task", task: "Work" }] },
    nodes: { task: { status: "running", revision: 1 } },
    events: [{ type: "routed", sequence: 1, timestamp: 1, plan_type: "graph" }] };
  const completed = { ...running, ...runFixture(fast.runId, 2, { turnOutcome: { status: "completed", sequence: 2 } }), phase: "completed", nodes: { task: { status: "completed", revision: 1 } },
    events: [...running.events, { type: "completed", sequence: 2, timestamp: 2 }] };
  let pending, holdReopen = false, current = running;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "save_config" || (holdReopen && command === "snapshot" && body.runId === "fast")) {
      pending = route;
      return true;
    }
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (["history", "snapshot", "load_run"].includes(command)) result = current;
    else if (command === "snapshot_if_changed") {
      result = { version: current.phase, snapshot: body.version === current.phase ? null : current };
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const card = page.locator('[data-run-id="fast"]');
    await card.click();
    const status = page.locator('.task-node[data-node-id="task"] .status');
    await status.filter({ hasText: "Running" }).waitFor();
    if (saving) {
      await openSettings(page);
      await page.locator(".save-config-btn").click();
    } else {
      await card.locator(".run-dot").waitFor();
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      holdReopen = true;
      await card.click();
    }
    await until(() => !!pending);
    current = completed;
    await page.clock.runFor(3_000);
    if (saving) await status.filter({ hasText: "Completed" }).waitFor();
    else await card.locator(".running-pulse").waitFor({ state: "detached" });
    await pending.fulfill({ json: { result: saving ? { ...bootstrap, snapshot: running } : running } });
    if (saving) await page.locator(".settings-modal").waitFor({ state: "detached" });
    await status.waitFor();
    assert.match(await status.textContent(), /Completed/);
    assert.equal(await page.locator('[data-run-id="fast"] .run-dot').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("only the latest Settings opening may adopt its refreshed role models", { timeout: 30_000 }, async () => {
  let current = fast, stallReads = false;
  const pendingReads = [];
  const { context, page, errors } = await app(async (route, command) => {
    if (command !== "history" && command !== "snapshot") return false;
    if (command === "snapshot" && stallReads) pendingReads.push({ route, snapshot: current });
    else await route.fulfill({ json: { result: current } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.waitForFunction(() => document.querySelector('[data-run-id="fast"]')?.classList.contains("chosen") &&
      !document.querySelector('[data-run-id="fast"]')?.classList.contains("is-loading"));
    stallReads = true;
    await openSettings(page);
    await until(() => pendingReads.length === 1);
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    current = { ...fast, ...runFixture(fast.runId, 2, { turnOutcome: fast.turnOutcome }),
      events: [...fast.events, { type: "conversation_models_updated", sequence: 2, timestamp: 2, nodes: [] }],
      modelConfig: { model: "test/new", thinkingLevel: "high", roleModels: {
      nodeAgent: { model: "test/new", thinkingLevel: "high" }, planner: { model: "test/plain", thinkingLevel: "off" },
    } } };
    await openSettings(page);
    await until(() => pendingReads.length === 2);
    await pendingReads[1].route.fulfill({ json: { result: pendingReads[1].snapshot } });
    await until(async () => await modelValue(page) === "test/new");
    await pendingReads[0].route.fulfill({ json: { result: pendingReads[0].snapshot } });
    await page.waitForTimeout(100);
    assert.equal(await modelValue(page), "test/new", "a response for a closed Settings opening is stale");
    assert.equal(await modelValue(page, 1), "test/plain");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("stalled bootstrap releases the skeleton without a sidebar error card or a false missing-Planner prompt", { timeout: 30_000 }, async () => {
  let bootstraps = 0;
  const { context, page, errors } = await app(async (_route, command) => {
    if (command === "bootstrap") { bootstraps++; return true; }
    return false;
  });
  try {
    await until(() => bootstraps === 1);
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Do a short task"); await composer.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Backend settings are still loading" }).waitFor();
    assert.equal(await page.locator(".settings-modal").count(), 0);
    assert.equal(await composer.inputValue(), "Do a short task", "a rejected submit retains the draft");
    await page.clock.fastForward(15_001);
    await page.locator(".sidebar-skeleton-wrap").waitFor({ state: "detached" });
    assert.equal(bootstraps, 1, "timeouts do not multiply the stalled request budget");
    assert.equal(await page.locator(".runs-list").getByRole("alert").count(), 0);
    assert.equal(await page.locator(".runs-list").getByRole("button", { name: "Retry", exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a stalled settings save releases busy state, preserves its draft and can retry without repository discovery", { timeout: 30_000 }, async () => {
  let stall = true, saves = 0;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command !== "save_config") return false;
    saves++;
    if (!stall) await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: body.config, repositoryInfo: null } } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor(); await openSettings(page);
    await choose(roleField(page), "test/new");
    await page.locator(".save-config-btn").click(); await until(() => saves === 1);
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0);
    assert.equal(await page.locator(".save-config-btn").isDisabled(), true);
    assert.equal(await page.locator(".save-config-btn").getAttribute("aria-busy"), "true");
    assert.equal(await page.locator(".save-config-btn").evaluate(element => getComputedStyle(element).opacity), "0.45", "an actual save still shows its busy appearance");
    await page.clock.fastForward(15_001);
    await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);
    assert.equal(await modelValue(page), "test/new", "timed-out save retains the model draft");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).model), "test/old");
    assert.match(await page.locator(".settings-modal").innerText(), /Saving settings timed out/);
    stall = false;
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(saves, 2);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).model), "test/new", "Settings outside a conversation commits global defaults");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/new", "the accepted draft remains visible in Settings");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

const failedDirect = cursor => ({
  ...runFixture("fast", cursor, { canResume: true, direct: "resume", turnOutcome: { status: "failed", sequence: 2 } }),
  events: [directOpened, { type: "failed", sequence: 2, timestamp: 2, node: "task" }],
});

const failedRun = (cursor, allow = []) => ({
  ...runFixture("fast", cursor, { canResume: true, allow, turnOutcome: { status: "failed", sequence: 1 } }),
  events: [{ type: "failed", sequence: 1, timestamp: 2, node: "task" }],
});

test("saving a Node Agent model synchronizes the failed Run before explicit Continue", { timeout: 30_000 }, async () => {
  const failedExecution = { id: "old-attempt", node: "task", revision: 1, attempt: 1, sessionId: "same-session",
    worktree: "/same-workspace", before: "base", after: null, status: "failed", output: "", outputBytes: 0,
    metrics: { model: "test/old", thinkingLevel: "off" }, startedAt: 1, completedAt: 2 };
  let current = { ...empty, ...failedRun(1, ["resume"]), config, planType: "graph", approved: true, phase: "needs_attention",
    originalGoal: "Recover with another model", graph: { nodes: [{ id: "task", task: "Finish the task" }], edges: [] },
    plan: { rootNodes: ["task"], executionBatches: [["task"]], terminals: ["task"], warnings: [] },
    nodes: { task: { status: "failed", revision: 1, head: null, instruction: "", error: "Provider quota exhausted" } },
    executions: [failedExecution] };
  let saved, resumes = 0;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current, String(current.eventCursor));
    else if (command === "save_config") {
      assert.equal(body.runId, "fast", "settings target the visible conversation, not a backend default selection");
      saved = body.config;
      current = { ...current, ...failedRun(2, ["resume"]), nodes: { task: { ...current.nodes.task, modelConfig: saved.roleModels.nodeAgent } } };
      result = { ...bootstrap, config: saved, snapshot: current };
    } else if (command === "control") {
      assert.equal(body.action, "resume"); assert.equal(body.runId, "fast"); resumes++;
      current = { ...current, ...runFixture("fast", 3, workerActivity), phase: "running", nodes: { task: { ...current.nodes.task, status: "running", error: null } },
        executions: [...current.executions, { ...failedExecution, id: "new-attempt", attempt: 2, status: "running",
          metrics: { model: saved.model, thinkingLevel: saved.thinkingLevel }, startedAt: 3, completedAt: null }] };
      result = current;
    } else if (command === "get_execution_output") {
      result = { runId: "fast", executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0,
        complete: body.executionId === "old-attempt", status: body.executionId === "old-attempt" ? "failed" : "running" };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator('.graph-canvas .react-flow__node[data-id="task"]').waitFor();
    assert.equal(await page.getByRole("button", { name: "Resume", exact: true }).isEnabled(), true);
    await openSettings(page); await choose(roleField(page), "test/new");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    const continueButton = page.getByRole("button", { name: "Resume", exact: true });
    await continueButton.waitFor(); assert.equal(await continueButton.isEnabled(), true);
    assert.equal(resumes, 0, "saving does not resume automatically");
    assert.equal(current.nodes.task.status, "failed");
    assert.equal(current.config.model, "test/old", "the original Run config remains historical evidence");
    await page.locator('.graph-canvas .react-flow__node[data-id="task"]').click();
    await page.getByText("Model: test/old", { exact: true }).waitFor();
    await page.getByText("Model For Retry: test/new", { exact: true }).waitFor();
    await page.getByText("Reasoning Level For Retry: low", { exact: true }).waitFor();
    await continueButton.click(); await until(() => resumes === 1);
    await page.getByText("Model: test/new", { exact: true }).waitFor();
    assert.equal(await page.getByText("Model For Retry: test/new", { exact: true }).count(), 0);
    assert.equal(calls.filter(call => call.command === "detect_repository").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("only a selected Direct limits conversation model settings to Node", { timeout: 30_000 }, async () => {
  const defaults = { ...config, roleModels: { planner: { model: "test/plain", thinkingLevel: "off" } } };
  const graph = { ...fast, planType: "graph", approved: true,
    config: { ...config, roleModels: { planner: { model: "test/new", thinkingLevel: "high" } } } };
  const direct = admittedDirect("node-only", "Direct history", 2, true);
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    const target = body.runId === direct.runId ? direct : graph;
    const result = command === "bootstrap" ? { ...bootstrap, config: defaults, snapshot: empty,
      runs: [direct.runId, graph.runId], conversations: fixtureSummaries([direct, graph]),
      envOverrides: { merger: "test/merger" } }
      : ["snapshot", "history", "load_run"].includes(command) ? target
        : command === "snapshot_if_changed" ? fixturePoll(body, target) : undefined;
    if (!result) return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const fields = page.locator(".role-model-group h5");
    const inspect = async (roles, planner) => {
      await openSettings(page);
      assert.deepEqual(await fields.allTextContents(), roles);
      if (planner) assert.equal(await modelValue(page, 1), planner);
      else assert.doesNotMatch(await page.locator(".role-model-settings").innerText(), /test\/merger/);
      await page.getByRole("button", { name: "Close dialog", exact: true }).click();
      await page.locator(".settings-modal").waitFor({ state: "detached" });
    };
    await page.locator('[data-run-id="node-only"]').click();
    await continueAgent(page).waitFor();
    await inspect(["Node"]);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").waitFor();
    await inspect(["Node", "Planner"], "test/plain");
    await page.locator('[data-run-id="fast"]').click();
    await page.waitForFunction(() => document.querySelector('[data-run-id="fast"]')?.classList.contains("chosen"));
    await inspect(["Node", "Planner"], "test/new");
    assert.equal(calls.filter(call => call.command === "save_config").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("serial failure displays the saved retry model without rewriting the failed attempt", { timeout: 30_000 }, async () => {
  const failedExecution = { id: "old-attempt", node: "task", revision: 1, attempt: 1, sessionId: "same-session",
    worktree: repository, before: "base", after: null, status: "failed", output: "", outputBytes: 0,
    metrics: { model: "test/old", thinkingLevel: "off" }, startedAt: 1, completedAt: 2 };
  let current = { ...empty, ...failedDirect(2), config, planType: "serial", phase: "needs_attention",
    originalGoal: "Retry serial", graph: { nodes: [{ id: "task", task: "Finish the task" }], edges: [] },
    nodes: { task: { status: "failed", canResume: true, revision: 1, head: null, instruction: "", error: "Provider failure" } },
    executions: [failedExecution] };
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current, String(current.eventCursor));
    else if (command === "save_config") {
      assert.equal(body.runId, "fast");
      current = { ...current, ...failedDirect(3), nodes: { task: { ...current.nodes.task, modelConfig: body.config.roleModels.nodeAgent } } };
      result = { ...bootstrap, snapshot: current };
    } else if (command === "get_execution_output") {
      result = { runId: "fast", executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0,
        complete: true, status: "failed" };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.getByText("Model: test/old", { exact: true }).waitFor();
    await openSettings(page); await choose(roleField(page), "test/new");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.getByText("Model For Retry: test/new", { exact: true }).waitFor();
    await page.getByText("Model: test/old", { exact: true }).waitFor();
    assert.equal(current.executions.length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const planType of ["graph", "serial"]) {
 test(`${planType}: an unrecognized failure offers the appropriate continuation control despite a size warning`, { timeout: 30_000 }, async () => {
  const failed = { id: "unknown-attempt", node: "task", revision: 1, attempt: 1, sessionId: "session",
    worktree: "/workspace", before: "base", after: null, status: "failed", failureKind: "unknown", output: "", outputBytes: 0,
    startedAt: 1, completedAt: 2 };
  let current = { ...empty, ...(planType === "graph" ? { ...failedRun(1, ["resume"]), approved: true } : failedDirect(2)), config, planType, phase: "needs_attention",
    originalGoal: "Recover unknown failure", graph: { nodes: [{ id: "task", task: "Finish the task" }], edges: [] },
    plan: { rootNodes: ["task"], executionBatches: [["task"]], terminals: ["task"], warnings: [] },
    nodes: { task: { status: "failed", failureKind: "unknown", canResume: true, revision: 1, head: null, instruction: "", error: "Unrecognized frobnicator error #843" } },
    executions: [failed] };
  let resumes = 0;
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current, String(current.eventCursor));
    else if (command === "repository_status") result = { repository, valid: true, sizeLimitExceeded: true,
      error: "Legacy workspace size warning" };
    else if (command === "control") {
      assert.equal(body.action, planType === "serial" ? "resume_node" : "resume");
      assert.equal(body.runId, "fast");
      assert.equal(body.node, planType === "serial" ? "task" : undefined);
      assert.equal(body.instruction, undefined, "continuation does not append a user message");
      resumes++;
      current = { ...current, ...runFixture("fast", 3, workerActivity), phase: "running", nodes: { task: { ...current.nodes.task, canResume: false, status: "running", error: null } },
        executions: [...current.executions, { ...failed, id: "retry", attempt: 2, status: "running", startedAt: 3, completedAt: null }] };
      result = current;
    } else if (command === "get_execution_output") {
      result = { runId: "fast", executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0,
        complete: body.executionId === failed.id, status: body.executionId === failed.id ? "failed" : "running" };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    if (planType === "serial") {
      await page.locator(".pane-bottom-chat textarea").waitFor();
      assert.equal(await page.getByRole("button", { name: "Resume", exact: true }).count(), 0,
        "Serial has no run-wide topology control");
    } else {
      const node = page.locator('.task-node[data-node-id="task"]');
      await node.locator('.status', { hasText: "Failed" }).waitFor();
      await node.click();
      await page.locator(".back-to-query-btn").waitFor();
    }
    assert.equal(await page.getByRole("button", { name: "Copy error", exact: true }).count(), 0);
    if (planType === "graph") await page.locator(".back-to-query-btn").click();
    const button = page.getByRole("button", {
      name: planType === "serial" ? "Continue this agent (without adding a message)" : "Resume", exact: true,
    });
    assert.equal(await button.isEnabled(), true);
    assert.equal(resumes, 0, "loading a failure never resumes it automatically");
    await button.click();
    await until(() => resumes === 1);
    if (planType === "graph") {
      await page.locator('.task-node[data-node-id="task"] .status', { hasText: "Running" }).waitFor();
    } else {
      await button.waitFor({ state: "detached" });
    }
    assert.equal(current.executions[0].status, "failed");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
 });
}

test("a resumed failed node keeps virtualized tool cards evenly spaced", { timeout: 45_000 }, async () => {
  const line = event => JSON.stringify(event) + "\n";
  const output = Array.from({ length: 80 }, (_, index) => {
    const id = `retry-tool-${index}`;
    return line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: `echo ${index}` } }) +
      line({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text: "done" }] } }) +
      line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n\n" } });
  }).join("");
  const bytes = Buffer.from(output);
  const failed = { id: "failed-attempt", node: "task", revision: 1, attempt: 1, sessionId: "session",
    worktree: "/workspace", before: "base", after: null, status: "failed", output: "", outputBytes: 0,
    startedAt: 1, completedAt: 2 };
  let current = { ...empty, ...failedRun(1, ["resume"]), config, planType: "graph", approved: true, phase: "needs_attention",
    originalGoal: "Recover", graph: { nodes: [{ id: "task", task: "Finish the task" }], edges: [] },
    plan: { rootNodes: ["task"], executionBatches: [["task"]], terminals: ["task"], warnings: [] },
    nodes: { task: { status: "failed", revision: 1, head: null, instruction: "", error: "Provider failed" } }, executions: [failed] };
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current, String(current.eventCursor));
    else if (command === "control") {
      assert.equal(body.action, "resume");
      current = { ...current, ...runFixture("fast", 2, workerActivity), phase: "running", nodes: { task: { ...current.nodes.task, status: "running", error: null } },
        executions: [failed, { ...failed, id: "retry", attempt: 2, status: "running", outputBytes: bytes.length, startedAt: 3, completedAt: null }] };
      result = current;
    } else if (command === "get_execution_output") {
      const content = body.executionId === "retry" ? bytes : Buffer.alloc(0);
      const start = body.tail ? 0 : Math.min(body.offset ?? 0, content.length);
      result = { runId: "fast", executionId: body.executionId, content: content.subarray(start).toString(),
        startOffset: start, nextOffset: content.length, totalBytes: content.length, complete: true,
        status: body.executionId === "retry" ? "running" : "failed" };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator('.task-node[data-node-id="task"] .status', { hasText: "Failed" }).waitFor();
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await page.locator('.task-node[data-node-id="task"] .status', { hasText: "Running" }).waitFor();
    await page.locator('.task-node[data-node-id="task"]').click();
    const retry = page.locator('[data-execution-id="retry"]');
    await retry.locator(".tool-call-card").first().waitFor();
    const scroll = page.locator(".initial-query-scroll");
    for (const fraction of [0, 0.5, 1]) {
      await scroll.evaluate((element, value) => { element.scrollTop = (element.scrollHeight - element.clientHeight) * value; }, fraction);
      await page.waitForTimeout(200);
      const metrics = await retry.evaluate(element => {
        const cards = [...element.querySelectorAll(".tool-call-card")].map(card => card.getBoundingClientRect());
        return { count: cards.length, gaps: cards.slice(1).map((card, index) => card.top - cards[index].bottom),
          blankRows: [...element.querySelectorAll("[data-transcript-id]")]
            .filter(row => row.querySelector(".chat-message-assistant") && !row.textContent.trim()).length };
      });
      assert.ok(metrics.count >= 3 && metrics.count < 80, `retry history must be virtualized: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.blankRows, 0);
      assert.ok(metrics.gaps.every(gap => Math.abs(gap - 10) < 0.6), `unexpected gaps after retry: ${JSON.stringify(metrics)}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const outcome of ["accepted", "refused"]) test(
  `Direct startup cannot send follow-ups before its own receipt (${outcome})`, { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const current = admittedDirect("starting", "First question");
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "start_direct") {
      await gate.promise;
      if (outcome === "accepted") await route.fulfill({ json: { result: current } });
      else await route.fulfill({ status: 400, json: { error: "Explicit refusal" } });
    } else if (command === "snapshot_if_changed" && body.runId === current.runId) {
      await route.fulfill({ json: { result: fixturePoll(body, current) } });
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill(current.originalGoal);
    await home.press("Enter");
    await until(() => calls.some(openingRequest));
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.waitFor();
    await page.locator(".chat-bubble-user", { hasText: current.originalGoal }).waitFor();
    if (await composer.isEditable()) {
      await composer.fill("Second question");
      await composer.press("Enter");
      assert.equal(await composer.inputValue(), "Second question");
    } else assert.equal(await composer.isDisabled(), true);
    assert.equal(calls.filter(openingRequest).length, 1);
    assert.equal(calls.some(call => ["control", "plan_goal_stream"].includes(call.command)), false);
    gate.resolve();
    if (outcome === "accepted") await page.locator('[data-run-id="starting"]').waitFor();
    else {
      await home.waitFor();
      assert.equal(await home.inputValue(), current.originalGoal);
    }
    assert.equal(calls.filter(openingRequest).length, 1);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

for (const [newer, quota, storageFailure = false] of [["", false], ["Another draft", false], ["", true], ["", false, true]]) test(
  `Direct rejection after leaving restores only its own Home draft (newer=${!!newer}, quota=${quota}, storageFailure=${storageFailure})`, { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command === "write_workspace_attachment") {
      await route.fulfill({ json: { result: { name: "notes.txt",
        path: "/mock/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt" } } });
    } else if (command === "start_direct") {
      await gate.promise;
      if (storageFailure) {
        const error = "Cannot store Direct input";
        const data = { error, errorInfo: { code: "DIRECT_NOT_ADMITTED", status: 500, message: error } };
        await route.fulfill({ status: 500, json: data });
      } else await route.fulfill({ status: 400, json: { error: "Rejected before admission" } });
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    const file = page.locator(".landing-screen .prompt-box-file-badge");
    const goal = "Keep my rejected question";
    if (storageFailure) await page.evaluate(() => localStorage.setItem("pi_n_landing_goal_drafts:__unbound__", "unrelated"));
    if (quota) {
      await home.fill("old");
      await page.evaluate(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key.includes("pi_n_landing_goal_drafts:") && value.length > 5) throw new DOMException("full", "QuotaExceededError");
          return write.call(this, key, value);
        };
      });
    }
    await home.fill(goal);
    await page.locator(".landing-screen input[type=file]").setInputFiles({
      name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
    });
    await file.waitFor();
    await home.press("Enter");
    await until(() => calls.some(c => c.command === "start_direct"));
    const pending = page.locator('[data-run-id^="pending-"]');
    await pending.waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await home.waitFor();
    if (newer) await home.fill(newer);
    gate.resolve();
    await pending.waitFor({ state: "detached" });
    assert.equal(await home.inputValue(), newer || goal);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_goal_drafts:/responsiveness")), quota ? "old" : newer || goal);
    assert.equal(await file.count(), newer ? 0 : 1);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("Direct lost opening reply never invents a failed Run or restores a submitted draft", { timeout: 30_000 }, async () => {
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "start_direct") await route.abort();
    else if (command === "operation_status") {
      await route.fulfill({ json: { result: { operationId: body.operationId, state: "unknown" } } });
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill("Send this once");
    await home.press("Enter");
    await until(() => calls.some(c => c.command === "start_direct"));
    await page.getByText(/open the conversation.*Refresh the conversation list/i).first().waitFor();
    await home.waitFor();
    assert.equal(await home.inputValue(), "");
    assert.equal(await page.locator('[data-run-id^="pending-"], .landing-delivery-warning').count(), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /Delivery unknown|outcome is unknown/i);
    assert.equal(calls.filter(c => c.command === "start_direct").length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const outcome of ["unknown", "deleted", "malformed", "gateway", "empty-error"]) test(
  `Direct ${outcome} receipt after navigation cannot re-arm a submitted draft`, { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    // Keep the fixture's single backend epoch through attachment upload
    // and Home selection. A restart here would cancel the send before
    // the intentionally delayed receipt can exercise navigation.
    if (command === "write_workspace_attachment") {
      await route.fulfill({ json: { result: { name: "notes.txt",
        path: "/mock/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt" } } });
    } else if (command === "start_direct") {
      await gate.promise;
      if (outcome === "malformed") await route.fulfill({ json: { result: null } });
      else if (outcome === "gateway") await route.fulfill({ status: 502, json: { error: "Bad Gateway" } });
      else if (outcome === "empty-error") await route.fulfill({ status: 500, json: {} });
      else await route.abort();
    } else if (command === "operation_status") {
      const result = { operationId: body.operationId, response: null, ...(outcome !== "deleted"
        ? { state: "unknown" }
        : { state: "completed", outcome: { status: 200, runId: "gone", planningId: null, projection: "snapshot" } }) };
      await route.fulfill({ json: { result } });
    } else if (command === "snapshot" && body.runId === "gone") {
      await route.fulfill(missingRun);
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill("Never repeat without checking");
    await page.locator(".landing-screen input[type=file]").setInputFiles({
      name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
    });
    await page.locator(".landing-screen .prompt-box-file-badge").waitFor();
    await home.press("Enter");
    await until(() => calls.some(c => c.command === "start_direct"));
    const pending = page.locator('[data-run-id^="pending-"]');
    await pending.waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await home.waitFor();
    const newer = outcome === "gateway" ? "Another question" : "";
    if (newer) await home.fill(newer);
    gate.resolve();
    await pending.waitFor({ state: "detached" });
    assert.equal(calls.filter(c => c.command === "start_direct").length, 1);
    assert.equal(calls.some(c => c.command === "snapshot" && c.body.runId === "gone"), outcome === "deleted");
    assert.equal(await home.inputValue(), newer);
    assert.equal(await page.locator(".landing-screen .prompt-box-file-badge").count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_goal_drafts:/responsiveness")), newer || null);
    assert.equal(await page.locator(".landing-delivery-warning").count(), 0);
    assert.equal(await page.getByRole("alert").filter({ hasText: /unknown|Bad Gateway/i }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

const fileOnlyGoal = '@"/mock/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt"';
for (const [action, hint, reason, goal = "/display-only"] of [
  ["wait", null, "verification_pending"],
  ["wait", null, "exiting"],
  ["new", "Start a new conversation and check the message and attachments"],
  ["new", "Start a new conversation and check the message and attachments", undefined, fileOnlyGoal],
  ["reinvoke", "Run the extension again in a new conversation"],
]) test(`Direct recovery action ${goal === fileOnlyGoal ? "file-only" : reason ?? action} cannot silently replay an opening`, { timeout: 30_000 }, async () => {
  // Durable hints deliberately still allow resume. The current host verdict
  // is stricter and must also guard the prompt-box keyboard shortcut.
  const current = { ...admittedDirect("interrupted", goal, 7, true),
    ...runFixture("interrupted", 7, { direct: action, canResume: true, allow: ["resume"] }) };
  if (reason) current.workbench.directRecovery.reason = reason;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "bootstrap") await route.fulfill({ json: { result: recoveryBootstrap(current) } });
    else if (["snapshot", "history", "load_run"].includes(command)) await route.fulfill({ json: { result: current } });
    else if (command === "snapshot_if_changed") await route.fulfill({ json: { result: fixturePoll(body, current) } });
    else return false;
    return true;
  });
  try {
    await page.locator('[data-run-id="interrupted"]').click();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.waitFor();
    const notice = page.locator(".pane-bottom-chat .followup-queue-banner");
    if (action === "wait") {
      assert.equal(await notice.count(), 0);
      await page.clock.fastForward(10_000);
      assert.equal(await notice.count(), 0, "even a prolonged wait must not show a card");
    } else {
      await notice.filter({ hasText: hint }).waitFor();
    }
    assert.equal(await continueAgent(page).count(), 0);
    assert.equal(await composer.isEditable(), true, "Host loss must not lock the local draft");
    await composer.press("Enter");
    if (action !== "wait") {
      await composer.fill("local draft after host exit");
      await composer.press("Enter");
      assert.equal(await composer.inputValue(), "local draft after host exit");
      assert.equal(await page.getByRole("button", { name: "Send message", exact: true }).isDisabled(), true);
    }
    const fresh = page.getByRole("button", { name: "New Direct", exact: true });
    const copy = page.getByRole("button", { name: "Copy text to a new draft", exact: true });
    assert.equal(await copy.count(), action === "new" && goal !== fileOnlyGoal ? 1 : 0);
    if (action === "wait") assert.equal(await fresh.count(), 0);
    else {
      await fresh.click();
      const home = page.locator(".landing-screen textarea");
      await home.waitFor();
      assert.equal(await home.inputValue(), "");
    }
    assert.equal(calls.some(openingRequest), false);
    assert.equal(calls.some(call => call.command === "control"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const previous of ["", "An unrelated draft"]) test(
  `Direct recovery copies only text with explicit consent and preserves existing drafts (${!!previous})`,
  { timeout: 30_000 }, async () => {
    const text = "Inspect this material";
    const goal = text + " " + fileOnlyGoal;
    const current = { ...admittedDirect("copyable", goal, 7, true),
      ...runFixture("copyable", 7, { direct: "new", canResume: true, allow: ["resume"] }) };
    const { context, page, errors, calls } = await app(async (route, command, body) => {
      if (command === "bootstrap") await route.fulfill({ json: { result: recoveryBootstrap(current) } });
      else if (["snapshot", "history", "load_run"].includes(command)) await route.fulfill({ json: { result: current } });
      else if (command === "snapshot_if_changed") await route.fulfill({ json: { result: fixturePoll(body, current) } });
      else return false;
      return true;
    });
    try {
      const home = page.locator(".landing-screen textarea");
      if (previous) await home.fill(previous);
      await page.locator('[data-run-id="copyable"]').click();
      await page.getByRole("button", { name: "Copy text to a new draft", exact: true }).click();
      await home.waitFor();
      assert.equal(await home.inputValue(), previous || text);
      assert.equal(await page.locator(".landing-screen .prompt-box-file-badge").count(), 0);
      assert.equal(calls.some(openingRequest), false);
      assert.equal(calls.some(c => c.command === "control"), false);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

test("Direct recovery waits for pending navigation to select its owner", { timeout: 30_000 }, async () => {
  const next = Promise.withResolvers();
  let direct = admittedDirect("direct", "Preparing");
  let loading = false, polled = false;
  const resumes = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: empty,
      runs: ["direct", "fast"], conversations: [summary(direct), summary(fast)] };
    else if (command === "snapshot" && body.runId === "fast") {
      loading = true;
      await next.promise;
      result = fast;
    } else if (command === "snapshot" && body.runId === "direct") result = direct;
    else if (command === "snapshot_if_changed" && body.runId === "direct") {
      polled ||= direct.phase === "paused";
      result = { version: direct.phase, snapshot: direct };
    } else if (command === "control") {
      resumes.push([body.action, body.runId, body.recoverySequence]);
      direct = admittedDirect(direct.runId, direct.originalGoal, 8);
      result = direct;
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const first = page.locator('[data-run-id="direct"]');
    await first.click();
    await page.locator('[data-run-id="direct"][aria-current="true"]').waitFor();
    // The sidebar selection can commit before the Direct workbench mounts.
    await page.locator(".workspace-view-wrapper:not([inert]) .pane-bottom-chat textarea").waitFor();
    await page.locator('[data-run-id="fast"]').click();
    await until(() => loading);
    direct = admittedDirect(direct.runId, direct.originalGoal, 7, true);
    await page.clock.runFor(5_000);
    await until(() => polled);
    await page.locator('.workspace-view-wrapper[inert] .pane-bottom-chat textarea').waitFor();
    await page.clock.runFor(2_000);
    next.resolve();
    await page.locator('[data-run-id="fast"][aria-current="true"]').waitFor();
    assert.deepEqual(resumes, [], "the inert workbench cannot start a Run while navigating away");
    await first.click();
    await continueAgent(page).waitFor();
    assert.deepEqual(resumes, []);
    await continueAgent(page).click();
    await until(() => resumes.length > 0);
    assert.deepEqual(resumes, [["resume_node", "direct", 7]]);
    assert.deepEqual(errors, []);
  } finally { next.resolve(); await context.close(); }
});

for (const delayed of [false, true]) test(`Direct failed recovery remains manual across another Run's recovery (delayed=${delayed})`, { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const runs = ["first", "second"].map(runId => admittedDirect(runId, runId, 7, true));
  const resumes = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    const current = runs.find(run => run.runId === body.runId);
    if (command === "bootstrap") await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty,
      runs: runs.map(run => run.runId), conversations: runs.map(summary) } } });
    else if (current && ["snapshot", "history", "load_run"].includes(command)) await route.fulfill({ json: { result: current } });
    else if (current && command === "snapshot_if_changed") {
      await route.fulfill({ json: { result: fixturePoll(body, current, String(current.eventCursor)) } });
    } else if (current && command === "control") {
      assert.deepEqual([body.action, body.node, body.recoverySequence], ["resume_node", "task", 7]);
      resumes.push(body.runId);
      if (resumes.length === 1) {
        if (delayed) await gate.promise;
        await route.fulfill({ status: 400, json: { error: "Continue rejected" } });
      } else {
        Object.assign(current, admittedDirect(current.runId, current.originalGoal, 8));
        await route.fulfill({ json: { result: current } });
      }
    } else return false;
    return true;
  });
  try {
    const manual = page.getByRole("button", { name: "Continue this agent (without adding a message)", exact: true });
    await page.locator('[data-run-id="first"]').click();
    await manual.click();
    await until(() => resumes.length === 1);
    if (!delayed) await manual.waitFor();
    await page.locator('[data-run-id="second"]').click();
    await page.locator('.run-item.chosen[data-run-id="second"]').waitFor();
    await manual.click();
    await until(() => resumes.length === 2);
    await page.locator('[data-run-id="first"]').click();
    await page.locator('.run-item.chosen[data-run-id="first"]').waitFor();
    gate.resolve();
    await manual.waitFor();
    assert.deepEqual(resumes, ["first", "second"]);
    await manual.click();
    await until(() => resumes.length === 3);
    assert.deepEqual(resumes, ["first", "second", "first"]);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

for (const action of ["create", "edit", "approve", "reopened"]) {
  test(action === "reopened" ? "a confirmed graph write cannot close another Run's editor" :
    `a confirmed graph ${action} closes its dialog when the receipt snapshot cannot be read`, { timeout: 30_000 }, async () => {
    const epoch = "12345678-1234-4234-8234-123456789abc";
    const switching = action === "reopened";
    const creating = action === "create" || switching;
    const target = creating ? "created" : fast.runId;
    const graphSource = runId => runFixture(runId, 1, creating
      ? { allow: ["editGraph"], turnOutcome: { status: "completed", sequence: 1 } }
      : { allow: action === "approve" ? ["approve"] : ["editGraph"], approvalSequence: 1,
        turnOutcome: { status: "awaiting_approval", sequence: 1 } });
    const source = { ...fast, ...graphSource(fast.runId), planType: "graph", approved: creating, phase: creating ? "completed" : "awaiting_approval",
      graph: { nodes: [{ id: "task", task: "Work" }], edges: [] },
      nodes: { task: { status: creating ? "completed" : "waiting", revision: 1 } },
      events: [{ type: "created", sequence: 1, timestamp: 1 }] };
    const other = { ...source, ...graphSource("other"), originalGoal: "Other graph" };
    const gate = Promise.withResolvers();
    const writes = [], reads = [], refreshes = [];
    const { context, page, errors } = await app(async (route, command, body) => {
      const reply = result => route.fulfill({ json: { result }, headers: { "x-pi-n-instance": epoch } });
      if (command === "bootstrap") await reply({ ...bootstrap, snapshot: empty, runs: [source.runId, other.runId], conversations: [summary(source), summary(other)] });
      else if (command === "save_graph" || command === "control") {
        writes.push([command, route.request().headers()["x-pi-n-operation"], body.runId, body.action]);
        await route.abort("failed");
      } else if (command === "operation_status") {
        await reply({ operationId: body.operationId, state: "completed",
          outcome: { status: 200, runId: target, projection: "snapshot" } });
      } else if (command === "snapshot" && writes.length && body.runId === target) {
        reads.push(body.runId);
        if (switching) await gate.promise;
        await route.fulfill({ status: 503, json: { error: "Projection temporarily unavailable" } });
      } else if (command === "snapshot_if_changed") {
        if (reads.length) refreshes.push(body.runId);
        await reply({ version: body.version ?? "", busy: true, snapshot: null, activity: [] });
      } else if (["history", "snapshot", "load_run"].includes(command)) await reply(body.runId === other.runId ? other : source);
      else return false;
      return true;
    });
    try {
      await page.locator('[data-run-id="fast"]').click();
      const button = name => page.getByRole("button", { name, exact: true });
      await button(action === "approve" ? "Approve" : "Edit Graph IR").click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      await button(action === "approve" ? "Approve and start" : "Validate and apply")
        .evaluate(element => { element.click(); element.click(); });
      if (switching) {
        await until(() => reads.length === 1);
        // Simulate navigation while the modal is busy (e.g. a notification).
        await page.locator('[data-run-id="other"]').evaluate(item => item.click());
        await page.locator('[data-run-id="other"][aria-current="true"]').waitFor();
        await dialog.waitFor({ state: "detached" });
        await button("Edit Graph IR").click();
        await page.locator(".json-editor").fill("Unsaved in B");
        gate.resolve();
      } else {
        await page.locator(".floating-error-text").filter({ hasText: "operation completed" }).waitFor();
        await dialog.waitFor({ state: "detached" });
      }
      await until(() => refreshes.includes(target));
      assert.equal(writes.length, 1);
      const [command, token, runId, control] = writes[0];
      assert.equal(command, action === "approve" ? "control" : "save_graph");
      assert.ok(token.startsWith(epoch + ":"));
      assert.equal(runId, creating ? undefined : target);
      assert.equal(control, action === "approve" ? "approve" : undefined);
      assert.deepEqual(reads, [target]);
      const visible = switching ? "other" : "fast";
      assert.equal(await page.locator(`[data-run-id="${visible}"][aria-current="true"]`).count(), 1);
      if (switching) assert.equal(await page.locator(".json-editor").inputValue(), "Unsaved in B");
      if (creating) assert.equal(await page.locator('[data-run-id="created"]').count(), 1);
      assert.deepEqual(errors, []);
    } finally { gate.resolve(); await context.close(); }
  });
}

test("Direct admission confirmed without its projection only requests a fresh read", { timeout: 30_000 }, async () => {
  const direct = admittedDirect("confirmed", "Keep this opening");
  let reads = 0;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "start_direct") {
      await route.abort();
    } else if (command === "operation_status") {
      const result = { operationId: body.operationId, state: "completed", response: null,
        outcome: { status: 200, runId: direct.runId, planningId: null, projection: "snapshot" } };
      await route.fulfill({ json: { result } });
    } else if (command === "snapshot" && body.runId === direct.runId) {
      reads++;
      await route.fulfill({ json: { result: direct } });
    } else if (command === "snapshot_if_changed" && body.runId === direct.runId) {
      await route.fulfill({ json: { result: fixturePoll(body, direct) } });
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill(direct.originalGoal);
    await home.press("Enter");
    await until(() => reads > 0);
    await page.locator('[data-run-id="confirmed"]').waitFor();
    await page.clock.runFor(1_000);
    assert.equal(await continueAgent(page).count(), 0);
    assert.equal(calls.filter(c => c.command === "operation_status").length, 1);
    assert.deepEqual(calls.filter(openingRequest).map(c => c.command), ["start_direct"]);
    assert.equal(calls.filter(c => c.command === "control").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Direct recovery rejection keeps Continue explicit and never retries automatically", { timeout: 30_000 }, async () => {
  let current = admittedDirect("recover", "Wait for dispatch", 8, true);
  const resumes = [];
  let retry = false;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") await route.fulfill({ json: { result: recoveryBootstrap(current) } });
    else if (["snapshot", "history", "load_run"].includes(command)) await route.fulfill({ json: { result: current } });
    else if (command === "snapshot_if_changed") await route.fulfill({ json: { result: fixturePoll(body, current) } });
    else if (command === "control") {
      assert.equal(body.action, "resume_node");
      resumes.push(body.recoverySequence);
      if (!retry) await route.fulfill({ status: 400, json: { error: "Recovery rejected" } });
      else {
        current = admittedDirect(current.runId, current.originalGoal, 9);
        await route.fulfill({ json: { result: current } });
      }
    } else return false;
    return true;
  });
  try {
    await page.locator('[data-run-id="recover"]').click();
    const button = continueAgent(page);
    await button.click();
    await page.locator(".floating-error-text").filter({ hasText: "Recovery rejected" }).waitFor();
    await button.waitFor();
    await page.clock.runFor(2_000);
    assert.deepEqual(resumes, [8]);
    retry = true;
    await button.click();
    // Continue shows a disabled Stop before dispatch. Leave the pointer
    // guard and wait for the resumed Run to actually grant Stop.
    await page.mouse.move(0, 0);
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true })
      .and(page.locator(":enabled")).waitFor();
    assert.deepEqual(resumes, [8, 8]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Direct editing an admitted opening stays in its Run and does not consume the Home composer", { timeout: 30_000 }, async () => {
  const goal = fast.originalGoal;
  let current = { ...admittedDirect("edit", goal), ...settledFixture("edit", 2), phase: "completed",
    nodes: { task: { status: "completed", revision: 1 } },
    executions: [{ id: "first", node: "task", attempt: 1, revision: 1, sessionId: "s", worktree: repository,
      startedAt: 1, completedAt: 2, output: "", status: "completed", before: "", after: "" }] };
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "bootstrap") await route.fulfill({ json: { result: recoveryBootstrap(current) } });
    else if (command === "edit_node") {
      assert.deepEqual([body.runId, body.executionId, body.branchSequence, body.oldText], ["edit", "first", 2, goal]);
      current = { ...current, ...settledFixture("edit", 3), originalGoal: body.instruction };
      await route.fulfill({ json: { result: current } });
    } else if (command === "snapshot_if_changed") await route.fulfill({ json: { result: fixturePoll(body, current) } });
    else if (["snapshot", "history", "load_run"].includes(command)) await route.fulfill({ json: { result: current } });
    else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill("Unrelated draft");
    await page.locator(".landing-screen input[type=file]").setInputFiles({
      name: "later.txt", mimeType: "text/plain", buffer: Buffer.from("later"),
    });
    const attachment = page.locator(".landing-screen .prompt-box-file-badge");
    await attachment.waitFor();
    await page.locator('[data-run-id="edit"]').click();
    await page.locator(".chat-user-message-card-wrapper").first().hover();
    await page.locator(".chat-message-edit-btn").first().click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    await editor.fill("Launch edited request");
    await editor.press("Enter");
    await until(() => calls.some(c => c.command === "edit_node" && c.body.instruction === "Launch edited request"));
    await page.locator(".chat-bubble-user", { hasText: "Launch edited request" }).waitFor();
    assert.equal(calls.filter(openingRequest).length, 0);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    assert.equal(await home.inputValue(), "Unrelated draft");
    assert.equal(await attachment.count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const fileOnly of [false, true]) test(fileOnly
  ? "Direct opening editor retries a file-only message without exposing its managed path"
  : "Direct opening editor preserves literal addresses and Markdown when resending unchanged", { timeout: 30_000 }, async () => {
  const goal = fileOnly ? '@"/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes v2.txt"'
    : "[@scope/pkg] Read [README.md](./README.md) first";
  const current = { ...admittedDirect("fast", goal), ...settledFixture("fast", 2), phase: "completed",
    graph: { nodes: [{ id: "task", task: goal }], edges: [] }, nodes: { task: { status: "completed", revision: 1 } },
    executions: [{ id: "first", node: "task", attempt: 1, revision: 1, sessionId: "s", worktree: repository,
      startedAt: 1, completedAt: 2, output: "", status: "completed", before: "", after: "" }] };
  let sent;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: current, conversations: [summary(current)] } } });
      return true;
    }
    if (command === "snapshot_if_changed") {
      await route.fulfill({ json: { result: fixturePoll(body, current) } });
      return true;
    }
    if (command === "edit_node") sent = body;
    else if (!["snapshot", "history", "load_run"].includes(command)) return false;
    await route.fulfill({ json: { result: current } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator(".chat-user-message-card-wrapper").first().hover();
    await page.locator(".chat-message-edit-btn").first().click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    assert.equal(await editor.inputValue(), fileOnly ? "" : goal);
    assert.ok(await page.locator(".chat-bubble-action-btn.send").isEnabled());
    await editor.press("Enter");
    await until(() => sent);
    assert.deepEqual([sent.oldText, sent.instruction], [goal, goal]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const detach of [false, true]) test(detach
  ? "Direct startup Stop stays with its submission after navigating home"
  : "Direct startup Stop waits for its own Run identity and retains the queued turn", { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const goal = "Stop before admission";
  const started = admittedDirect("direct-start", goal);
  const paused = { ...admittedDirect("direct-start", goal, 2, true), stopRequested: true };
  const actions = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "start_direct") {
      await gate.promise;
      await route.fulfill({ json: { result: started } });
    } else if (command === "control") {
      actions.push([body.action, body.runId, body.node, body.directStartIndex, body.directStartSequence]);
      await route.fulfill({ json: { result: body.action === "stop" ? paused : { ...started, ...runFixture(started.runId, 3, { active: true, live: true }), events: [...paused.events,
        { type: "paused", paused: false, sequence: 3, timestamp: 3 }] } } });
    } else return false;
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill(goal);
    const sent = page.waitForRequest("**/api/start_direct");
    await home.press("Enter");
    await sent;
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.waitFor();
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    if (detach) {
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await home.fill("Unrelated draft");
    }
    gate.resolve();
    await until(() => actions.length > 0);
    assert.deepEqual(actions, [["stop", started.runId, undefined, 0, 0]]);
    if (detach) {
      await page.locator('[data-run-id="direct-start"]').waitFor();
      assert.equal(await home.inputValue(), "Unrelated draft");
    } else {
      await page.getByRole("button", { name: "Continue this agent (without adding a message)", exact: true }).click();
      await until(() => actions.length === 2);
      assert.deepEqual(actions[1], ["resume_node", started.runId, "task", undefined, undefined]);
    }
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("Direct startup Stop can address an older pending conversation after another send", { timeout: 30_000 }, async () => {
  const gates = new Map(["first", "second"].map(goal => [goal, Promise.withResolvers()]));
  const actions = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "start_direct") {
      await gates.get(body.goal).promise;
      const runId = `run-${body.goal}`;
      await route.fulfill({ json: { result: admittedDirect(runId, body.goal) } });
    } else if (command === "control") {
      actions.push([body.action, body.runId]);
      await route.fulfill({ json: { result: admittedDirect(body.runId, "first", 2, true) } });
    } else return false;
    return true;
  });
  try {
    for (const goal of gates.keys()) {
      if (goal === "second") await page.getByRole("button", { name: "New conversation", exact: true }).click();
      const home = page.locator(".landing-screen textarea");
      await home.fill(goal);
      const sent = page.waitForRequest("**/api/start_direct");
      await home.press("Enter");
      await sent;
      await page.locator(".chat-bubble-user").filter({ hasText: goal }).waitFor();
    }
    await page.locator('[data-run-id^="pending-"]').filter({ hasText: "first" }).click();
    await page.locator(".chat-bubble-user").filter({ hasText: "first" }).waitFor();
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    gates.get("second").resolve();
    await page.locator('[data-run-id="run-second"]').waitFor();
    gates.get("first").resolve();
    await until(() => actions.length > 0);
    assert.deepEqual(actions, [["stop", "run-first"]]);
    assert.deepEqual(errors, []);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await context.close();
  }
});

test("Compile startup Stop waits for its own Planner instead of choosing another active Run", { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const goal = "Cancel before run_started";
  const admitted = { ...empty, ...runFixture("compile-start", 1, planningActivity), planType: "graph", config, phase: "planning",
    planningId: "compile-turn", planning: { planningId: "compile-turn", status: "running" },
    originalGoal: goal, graph: empty.graph };
  const actions = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "plan_goal_stream") {
      await gate.promise;
      await route.fulfill({ contentType: "text/event-stream",
        body: `event: run_started\ndata: {"runId":"compile-start"}\n\nevent: run_started\ndata: {"runId":"compile-start","planningId":"compile-turn"}\n\nevent: complete\ndata: ${completeFrame(admitted)}\n\n` });
    } else if (command === "control") {
      actions.push([body.action, body.runId, body.planningId]);
      await route.fulfill({ json: { result: { ...admitted, ...runFixture(admitted.runId, 2, { turnOutcome: { status: "failed", sequence: 2 } }), planning: { ...admitted.planning, status: "failed" }, phase: "planning_failed", events: [{ type: "planning_failed", sequence: 2, timestamp: 2 }] } } });
    } else return false;
    return true;
  });
  try {
    await page.getByRole("button", { name: "Compile", exact: true }).click();
    const home = page.locator(".landing-screen textarea");
    await home.fill(goal);
    await home.press("Enter");
    await page.locator(".pane-bottom-chat textarea").waitFor();
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    gate.resolve();
    await until(() => actions.length > 0);
    assert.deepEqual(actions, [["stop_planner", admitted.runId, "compile-turn"]]);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("serial continuation waits for writer drain and targets only its agent", { timeout: 30_000 }, async () => {
  const execution = { id: "worker", node: "task", revision: 1, attempt: 1, sessionId: "session", worktree: "/workspace",
    before: "", after: null, status: "running", output: "", outputBytes: 0, startedAt: 10, completedAt: null };
  let current = { ...empty, ...runFixture("fast", 1, workerActivity), config, planType: "serial", paused: true, phase: "paused", events: [directOpened],
    originalGoal: "Pause safely", graph: { nodes: [{ id: "task", task: "Work" }], edges: [] },
    nodes: { task: { status: "running", revision: 1, head: null, instruction: "", error: null } }, executions: [execution] };
  let polls = 0, resumes = 0;
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") { polls++; result = { version: JSON.stringify(current), snapshot: current }; }
    else if (command === "control") {
      assert.equal(body.action, "resume_node"); assert.equal(body.node, "task"); assert.equal(body.runId, "fast");
      assert.equal(body.instruction, undefined);
      resumes++;
      current = { ...current, ...runFixture("fast", 3, workerActivity), paused: false, phase: "running",
        nodes: { task: { ...current.nodes.task, canResume: false, status: "running", error: null } },
        // The system clock moved back between Stop and Continue. The final
        // appended execution, not the largest timestamp, owns the controls.
        executions: [...current.executions, { ...execution, id: "continued", startedAt: 5 }] };
      result = current;
    } else if (command === "get_execution_output") {
      const status = current.executions.find(execution => execution.id === body.executionId)?.status;
      result = { runId: "fast", executionId: body.executionId, content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: status !== "running", status };
    }
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator(".pane-bottom-chat textarea").waitFor();
    assert.equal(await page.getByRole("button", { name: "Resume", exact: true }).count(), 0);
    const button = page.getByRole("button", { name: "Continue this agent (without adding a message)", exact: true });
    assert.equal(await button.count(), 0, "a draining writer cannot be resumed yet");
    current = { ...current, ...runFixture("fast", 2, { canResume: true, direct: "resume" }), nodes: { task: { ...current.nodes.task, canResume: true, status: "paused", failureKind: "user_paused", error: "Execution paused by the user" } },
      executions: [{ ...execution, status: "paused", failureKind: "user_paused", completedAt: 11 }] };
    await page.clock.runFor(5_000);
    await until(() => polls > 0);
    await button.waitFor();
    assert.equal(await button.isEnabled(), true);
    assert.equal(resumes, 0, "a recoverable snapshot does not resume automatically");
    assert.equal(await page.getByRole("button", { name: "Resume", exact: true }).count(), 0);
    await button.click();
    await until(() => resumes === 1);
    await button.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).waitFor();
    assert.equal(current.executions[0].status, "paused", "continuation preserves the interrupted attempt");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const rejectResume of [false, "draining", "upload", "confirmed"]) test(
  rejectResume === "confirmed" ? "a paused node intervention never offers to retry a confirmed resume without its projection" :
  rejectResume === "upload" ? "a paused node intervention keeps the original pause across an attachment upload" :
  rejectResume ? "a paused node intervention stays submitted when automatic resume fails" :
    "a paused node intervention does not automatically retry an unrelated unknown failure",
  { timeout: 30_000 }, async () => {
  const execution = (id, node, status) => ({ id, node, revision: 1, attempt: 1, sessionId: id,
    worktree: "/workspace", before: "base", after: null, status, output: "", outputBytes: 0, startedAt: 1, completedAt: 2 });
  const pausedDecision = cursor => runFixture("fast", cursor, { canResume: true, allow: ["resume"] });
  let current = { ...empty, ...pausedDecision(1), config, planType: "graph", approved: true, paused: true, phase: "paused",
    events: [{ type: "paused", paused: true, sequence: 1, timestamp: 1 }],
    originalGoal: "Recover one node", graph: { nodes: [{ id: "task", task: "Work" }, { id: "other", task: "Other" }], edges: [] },
    plan: { rootNodes: ["task", "other"], executionBatches: [["task", "other"]], terminals: ["task", "other"], warnings: [] },
    nodes: { task: { status: "paused", failureKind: "user_paused", revision: 1, head: null, instruction: "", error: "Execution paused by the user" },
      other: { status: "failed", failureKind: "unknown", revision: 1, head: null, instruction: "", error: "Unrecognized failure" } },
    executions: [execution("stopped", "task", "paused"), execution("failed", "other", "failed")] };
  const actions = [], resumeVersions = [];
  const upload = Promise.withResolvers();
  let uploading = false;
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (command === "history" || command === "snapshot" || command === "load_run") result = current;
    else if (command === "snapshot_if_changed") result = { version: JSON.stringify(current), snapshot: current };
    else if (command === "write_workspace_attachment") {
      uploading = true;
      await upload.promise;
      result = { name: "notes.txt", path: "/data/attachment-inputs/00000000-0000-4000-8000-000000000003/notes.txt" };
    } else if (command === "control") {
      actions.push(body.action);
      if (body.action === "intervene") {
        assert.equal(body.node, "task");
        assert.ok(body.requestId);
        // Runtime records the exact human intervention. A dirty node alone
        // cannot distinguish our accepted turn from unrelated invalidation.
        current = { ...current, ...pausedDecision(current.eventCursor + 1), nodes: { ...current.nodes, task: { ...current.nodes.task, status: "dirty", error: null } },
          events: [...current.events, { type: "invalidated", sequence: current.eventCursor + 1, timestamp: Date.now(),
            nodes: ["task"], target: "task", human: true, instruction: body.instruction, request_id: body.requestId }] };
      } else {
        assert.equal(body.action, "resume_after_intervention");
        resumeVersions.push(body.recoverySequence);
        if (rejectResume && actions.length === 2) {
          if (rejectResume === "confirmed") {
            await route.fulfill({ json: { result: { ...current, phase: "invalid" } } });
          } else if (rejectResume === "upload") {
            const message = "Recovery target changed; reload and review before continuing";
            await route.fulfill({ status: 409, json: { error: message, errorInfo: { code: "CONFLICT", message, retryable: false } } });
          } else await route.fulfill({ status: 400, json: { error: "Wait for paused executions to stop before continuing" } });
          return true;
        }
        current = { ...current, ...runFixture("fast", current.eventCursor + 1, workerActivity), paused: false, phase: "running",
          nodes: { ...current.nodes, task: { ...current.nodes.task, status: "running" } },
          executions: [...current.executions, { ...execution("retry", "task", "running"), attempt: 2, completedAt: null }] };
      }
      result = current;
    } else if (command === "get_execution_output") {
      result = { runId: "fast", executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0,
        complete: body.executionId !== "retry", status: current.executions.find(item => item.id === body.executionId)?.status };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator('.task-node[data-node-id="task"]').click();
    const composer = page.locator('.pane-bottom-chat textarea');
    if (rejectResume === "upload") {
      await page.locator('.pane-bottom-chat input[type="file"]').setInputFiles({
        name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
      });
      await page.locator(".prompt-box-file-badge").waitFor();
    }
    await composer.fill("Continue this node"); await composer.press("Enter");
    if (rejectResume === "upload") {
      await until(() => uploading);
      // Hold the upload until the replacement pause is visibly committed.
      current = { ...current, ...pausedDecision(2), events: [...current.events,
        { type: "dispatch_paused", sequence: 2, timestamp: 2, error: "New pause during upload" }] };
      await page.clock.runFor(5_000);
      await page.locator(".graph-bottom").getByRole("alert").filter({ hasText: "New pause during upload" }).waitFor();
      upload.resolve();
    }
    await until(() => actions.length === 2);
    assert.deepEqual(actions, ["intervene", "resume_after_intervention"]);
    if (rejectResume === "confirmed") {
      await page.locator(".floating-error-text").filter({ hasText: "operation completed" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Retry resuming execution" }).count(), 0);
      assert.equal(await composer.inputValue(), "");
      assert.deepEqual(resumeVersions, [1]);
      assert.deepEqual(errors, []);
      return;
    }
    if (rejectResume) {
      const retry = page.getByRole("button", { name: "Retry resuming execution" });
      await retry.waitFor();
      await until(() => composer.isEnabled());
      assert.equal(await composer.inputValue(), "", "a resume error must not restore the accepted instruction");
      assert.equal(current.paused, true);
      await retry.click();
      await until(() => !current.paused);
      assert.deepEqual(actions, ["intervene", "resume_after_intervention", "resume_after_intervention"]);
    }
    assert.deepEqual(resumeVersions, rejectResume === "upload" ? [1, 3] : rejectResume ? [1, 2] : [1],
      "automatic resume belongs to the send gesture; an explicit retry uses the new view");
    assert.equal(current.nodes.other.status, "failed");
    assert.deepEqual(errors, []);
  } finally { upload.resolve(); await context.close(); }
});

test("queued input for waiting or feedback-dirty nodes never resumes the Run or steers the Planner", { timeout: 45_000 }, async () => {
  for (const status of ["waiting", "dirty", "completed"]) {
    const planning = { planningId: "revision", status: "running", goal: "Revise the graph", planType: "graph",
      runId: "fast", repository, createdAt: 2, roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
    // completed is a stale browser: feedback has made it dirty by acceptance.
    const activity = status === "waiting" ? planningActivity : {};
    let current = { ...empty, ...runFixture("fast", 1, activity), config, planType: "graph", approved: true, paused: true, phase: "paused",
      ...(status === "waiting" ? { planningId: planning.planningId, planning } : {}),
      originalGoal: "Wait for upstream", graph: { nodes: [{ id: "parent", task: "Parent" }, { id: "task", task: "Original task" }],
        edges: [{ from: "parent", to: "task", feedback: false }] },
      plan: { rootNodes: ["parent"], executionBatches: [["parent"], ["task"]], terminals: ["task"], warnings: [] },
      nodes: { parent: { status: "dirty", revision: 2, instruction: "Feedback: repair" },
        task: { status, revision: 2, head: null, instruction: "", pendingMessages: [], error: null } } };
    const actions = [];
    const { context, page, errors } = await app(async (route, command, body) => {
      let result;
      if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
      else if (["history", "snapshot", "load_run"].includes(command)) result = current;
      else if (command === "snapshot_if_changed") result = { version: JSON.stringify(current), snapshot: current };
      else if (command === "list_plannings") result = status === "waiting" ? [planning] : [];
      else if (command === "get_planning") result = planning;
      else if (command === "get_planning_output") result = { planningId: planning.planningId, role: "planner", content: "",
        startOffset: 0, nextOffset: 0, totalBytes: 0, complete: false, running: true };
      else if (command === "control") {
        actions.push(body.action);
        assert.equal(body.action, "intervene");
        assert.equal(body.node, "task");
        const sequence = current.eventCursor + 1;
        current = { ...current, ...runFixture("fast", sequence + 1, activity), nodes: { ...current.nodes, task: { ...current.nodes.task,
          status: status === "completed" ? "dirty" : status,
          pendingMessages: [...current.nodes.task.pendingMessages, { sequence, instruction: body.instruction }] } },
          events: [...current.events,
            { type: "node_messaged", sequence, timestamp: Date.now(), node: "task", instruction: body.instruction, queued: true, request_id: body.requestId },
            // A replayed acknowledgement need not be the latest Run event.
            { type: "paused", sequence: sequence + 1, timestamp: Date.now(), paused: true }] };
        result = current;
      } else return false;
      await route.fulfill({ json: { result } }); return true;
    });
    try {
      await page.locator('[data-run-id="fast"]').click();
      await page.locator('.task-node[data-node-id="task"]').click();
      const composer = page.locator('.pane-bottom-chat textarea');
      for (const [index, text] of ["Additional constraint one", "Additional constraint two"].entries()) {
        await composer.fill(text); await composer.press("Enter");
        // The composer clears optimistically, before the mocked API accepts it.
        await until(async () => await composer.inputValue() === ""
          && current.nodes.task.pendingMessages.length === index + 1);
      }
      assert.deepEqual(actions, ["intervene", "intervene"]);
      assert.equal(current.paused, true);
      assert.equal(current.executions.length, 0);
      assert.equal(current.nodes.task.pendingMessages.length, 2);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("a successful node instruction clears the composer after a newer poll arrives first", { timeout: 30_000 }, async () => {
  let current = { ...empty, ...runFixture("fast", 1), config, planType: "graph", approved: true, paused: true, phase: "paused",
    originalGoal: "Wait for upstream", graph: { nodes: [{ id: "parent", task: "Parent" }, { id: "task", task: "Task" }],
      edges: [{ from: "parent", to: "task", feedback: false }] },
    plan: { rootNodes: ["parent"], executionBatches: [["parent"], ["task"]], terminals: ["task"], warnings: [] },
    nodes: { parent: { status: "dirty", revision: 1 }, task: { status: "waiting", revision: 1, pendingMessages: [] } } };
  const reply = Promise.withResolvers();
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = recoveryBootstrap(current);
    else if (command === "snapshot") result = current;
    else if (command === "snapshot_if_changed") result = { version: String(current.events.length), snapshot: current };
    else if (command === "control") {
      assert.equal(body.action, "intervene");
      const receipt = { ...current, ...runFixture("fast", 2), nodes: { ...current.nodes, task: { ...current.nodes.task,
        pendingMessages: [{ sequence: 2, instruction: body.instruction }] } },
        events: [{ type: "node_messaged", sequence: 2, timestamp: 1, node: "task", instruction: body.instruction,
          queued: true, request_id: body.requestId }] };
      current = { ...receipt, ...runFixture("fast", 3), title: "Newer Run title", events: [...receipt.events,
        { type: "conversation_renamed", sequence: 3, timestamp: 2, title: "Newer Run title" }] };
      await reply.promise;
      result = receipt;
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const card = page.locator('[data-run-id="fast"]');
    await card.click();
    await page.locator('.task-node[data-node-id="task"]').click();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("Additional constraint");
    await composer.press("Enter");
    await until(() => current.events.length === 2);
    await page.clock.runFor(3_000);
    const newTitle = card.getByText("Newer Run title");
    await newTitle.waitFor();
    assert.equal(await composer.isDisabled(), true, "the newer poll arrived before the submit response");
    reply.resolve();
    await until(() => composer.isEnabled());
    assert.equal(await composer.inputValue(), "", "a settled submission must not restore the accepted draft");
    assert.equal(await newTitle.count(), 1, "the successful receipt must not roll back the newer view");
    assert.deepEqual(errors, []);
  } finally { reply.resolve(); await context.close(); }
});

test("Graph and Serial replay place the shared response after all pre-dispatch queued messages", { timeout: 45_000 }, async () => {
  const response = "Processed both pre-start constraints";
  const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: response }] } }) + "\n";
  for (const planType of ["graph", "serial"]) {
    const execution = { id: "first-attempt", node: "task", revision: 1, attempt: 1, sessionId: "session",
      worktree: "/workspace", before: "", after: "", status: "completed", output, outputBytes: Buffer.byteLength(output),
      startedAt: 3, completedAt: 4 };
    const messages = ["First pre-start constraint", "Second pre-start constraint"];
    const current = { ...empty, ...runFixture("fast", 5, { turnOutcome: { status: "completed", sequence: 5 } }), config, planType, ...(planType === "graph" && { approved: true }), phase: "completed",
      originalGoal: "Queued constraints", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
      plan: { rootNodes: ["task"], executionBatches: [["task"]], terminals: ["task"], warnings: [] },
      nodes: { task: { status: "completed", revision: 1, instruction: "", head: "", error: null, pendingMessages: [] } },
      executions: [execution], events: [
        ...(planType === "serial" ? [directOpened] : []),
        ...messages.map((instruction, index) => ({ type: "node_messaged", sequence: index + 2,
          timestamp: index + 1, node: "task", instruction, queued: true })),
        { type: "started", sequence: 4, timestamp: 3, execution, message_sequences: [2, 3] },
        { type: "settled", sequence: 5, timestamp: 4 },
      ] };
    const { context, page, errors } = await app(async (route, command, body) => {
      let result;
      if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
      else if (["history", "snapshot", "load_run"].includes(command)) result = current;
      else if (command === "snapshot_if_changed") result = { version: "completed", snapshot: current };
      else if (command === "get_execution_output") result = { runId: "fast", executionId: body.executionId,
        content: output, startOffset: 0, nextOffset: Buffer.byteLength(output), totalBytes: Buffer.byteLength(output), complete: true, status: "completed" };
      else return false;
      await route.fulfill({ json: { result } }); return true;
    });
    try {
      for (let reload = 0; reload < 2; reload++) {
        if (reload) await page.reload({ waitUntil: "domcontentloaded" });
        else await page.locator('[data-run-id="fast"]').click();
        if (planType === "graph") await page.locator('.task-node[data-node-id="task"]').click();
        await page.getByText(response, { exact: true }).waitFor();
        for (const text of messages) {
          const message = page.getByText(text, { exact: true });
          await message.waitFor();
          assert.equal(await message.count(), 1);
          assert.equal(await message.evaluate((element, response) => {
            const output = [...document.querySelectorAll(".chat-message-assistant")].find(row => row.textContent.includes(response));
            return !!output && !!(element.compareDocumentPosition(output) & Node.DOCUMENT_POSITION_FOLLOWING);
          }, response), true, `${planType}: the batch response must follow every claimed input, including after reload`);
        }
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("model-specific thinking levels update global defaults when Settings is outside a conversation", { timeout: 30_000 }, async () => {
  let saved;
  const otherProvider = { id: "other", name: "Other", methods: [], configured: true };
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "provider_auth") {
      await route.fulfill({ json: { result: { ...catalog, providers: [...catalog.providers, otherProvider],
        models: [...catalog.models, { ...catalog.models[0], provider: "other" }] } } }); return true;
    }
    if (command !== "save_config") return false;
    saved = body.config;
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: saved } } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor(); await openSettings(page);
    const thinking = i => roleField(page, i, "Reasoning level");
    assert.deepEqual(await choices(thinking(0)), ["off", "low", "high"]);
    await choose(roleField(page), "test/new");
    for (const i of [0, 1]) {
      assert.deepEqual(await choices(thinking(i)), ["low", "high", "max"], "inherited model capabilities follow Node Agent");
      assert.equal(await thinking(i).getAttribute("value"), "low", "Pi clamps unsupported off to low");
    }
    await choose(thinking(0), "max");
    await choose(roleField(page, 1), "test/old"); await choose(thinking(1), "high");
    await choose(roleField(page), "test/plain");
    assert.equal(await thinking(0).isDisabled(), true);
    assert.equal(await thinking(0).getAttribute("value"), "off");
    assert.deepEqual(await choices(thinking(1)), ["off", "low", "high"]);
    assert.equal(await thinking(1).getAttribute("value"), "high", "an explicitly selected Planner model stays independent");
    assert.ok((await choices(roleField(page))).includes("other/old"), "models from all configured providers appear in the unified picker");
    assert.equal(await modelValue(page), "test/plain");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(saved.model, "test/plain"); assert.equal(saved.thinkingLevel, "off");
    assert.equal(saved.roleModels.planner.model, "test/old"); assert.equal(saved.roleModels.planner.thinkingLevel, "high");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/plain"); assert.equal(await thinking(0).getAttribute("value"), "off");
    assert.equal(await modelValue(page, 1), "test/old"); assert.equal(await thinking(1).getAttribute("value"), "high");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("saving an incompatible legacy level updates defaults to the Pi-adjusted value", { timeout: 30_000 }, async () => {
  const old = { ...config, thinkingLevel: "max" };
  let saved;
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, config: old } } }); return true;
    }
    if (command !== "save_config") return false;
    saved = body.config;
    await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: saved } } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor(); await openSettings(page);
    const thinking = roleField(page, 0, "Reasoning level");
    assert.equal(await thinking.getAttribute("value"), "high");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).thinkingLevel), "max", "opening settings must not persist corrections");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(saved.thinkingLevel, "high");
    assert.equal(saved.roleModels.nodeAgent.thinkingLevel, "high");
    await openSettings(page);
    assert.equal(await thinking.getAttribute("value"), "high");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Settings edits the conversation profile even while a node with an override is selected", { timeout: 30_000 }, async () => {
  const node = { status: "failed", revision: 1, head: null, instruction: "", error: "quota" };
  let current = { ...empty, ...runFixture("fast", 1), config, planType: "graph", approved: true, phase: "needs_attention",
    originalGoal: "Node scope", graph: { nodes: [{ id: "a", task: "a" }, { id: "b", task: "b" }], edges: [] },
    plan: { executionBatches: [["a", "b"]], rootNodes: ["a", "b"], terminals: ["a", "b"], warnings: [] },
    nodes: { a: { ...node }, b: { ...node } },
  };
  const { context, page, errors } = await app(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { ...bootstrap, snapshot: current };
    else if (["history", "snapshot", "load_run"].includes(command)) result = current;
    else if (command === "snapshot_if_changed") result = fixturePoll(body, current, String(current.eventCursor));
    else if (command === "composer_command") { await route.fulfill({ status: 400, json: { error: "Pi session is not active" } }); return true; }
    else if (command === "composer_models") {
      assert.equal(body.runId, "fast"); assert.equal(body.node, "a"); assert.equal(body.role, "nodeAgent");
      current = { ...current, ...runFixture(current.runId, current.eventCursor + 1), nodes: { ...current.nodes, a: { ...current.nodes.a, modelConfig: body.settings, modelOverride: true } } };
      result = current;
    } else if (command === "save_config") {
      assert.equal(body.runId, "fast");
      assert.equal(body.config.model, "test/plain", "Settings changes the Run profile, not the selected node");
      current = { ...current, ...runFixture(current.runId, current.eventCursor + 1), modelConfig: { model: body.config.model, thinkingLevel: body.config.thinkingLevel, roleModels: body.config.roleModels } };
      result = { ...bootstrap, snapshot: current };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').click();
    await page.locator('.graph-canvas .react-flow__node[data-id="a"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("/model test/new"); await input.press("Escape"); await input.press("Enter");
    await until(() => current.nodes.a.modelConfig?.model === "test/new");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/old", "Settings never displays the selected node override");
    await choose(roleField(page), "test/plain");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(current.nodes.a.modelConfig.model, "test/new", "an explicit node override remains independent");
    assert.equal(current.modelConfig.roleModels.nodeAgent.model, "test/plain");
    assert.equal(current.config.model, "test/old", "original execution config remains historical");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).model), "test/old", "conversation edits do not change global defaults");
    await page.locator('.graph-canvas .react-flow__node[data-id="b"]').click();
    await openSettings(page);
    assert.equal(await modelValue(page), "test/plain", "the same Run profile appears from another node");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scoped models persist globally, hide Settings choices and reject manual hidden selections", { timeout: 30_000 }, async () => {
  const hidden = new Set();
  let failSave = true;
  const handler = async (route, command, body) => {
    if (command !== "provider_auth") return false;
    let result;
    if (body.operation === "set_model_visibility") {
      if (failSave) { failSave = false; await route.fulfill({ status: 500, json: { error: "visibility save failed" } }); return true; }
      if (body.reset) hidden.clear();
      for (const change of body.changes) { if (change.hidden) hidden.add(change.model); else hidden.delete(change.model); }
      result = { hiddenModels: [...hidden] };
    } else if (body.operation === "model_visibility") result = { hiddenModels: [...hidden] };
    else result = { ...catalog, hiddenModels: [...hidden], models: catalog.models.map(model => ({ ...model, hidden: hidden.has(`${model.provider}/${model.id}`) })) };
    await route.fulfill({ json: { result } }); return true;
  };
  const { context, page, errors, calls } = await app(handler);
  let second;
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const input = page.locator("textarea").first();
    const submit = async text => { await input.fill(text); await input.press("Escape"); await input.press("Enter"); };
    await submit("/scoped model");
    const scope = page.getByRole("dialog", { name: "Global model visibility" });
    assert.equal(await scope.locator(".scoped-model-search, .scoped-model-toolbar, input:not([type='checkbox'])").count(), 0);
    assert.equal(await scope.getByRole("button", { name: "Show all", exact: true }).count(), 0);
    assert.doesNotMatch(await scope.innerText(), /Existing selections and running calls|Checked models appear/);
    const cancelStyle = await scope.getByRole("button", { name: "Cancel", exact: true }).evaluate(button => {
      const style = getComputedStyle(button);
      return { background: style.backgroundColor, borderWidth: style.borderTopWidth, height: style.height };
    });
    assert.deepEqual(cancelStyle, { background: "rgba(0, 0, 0, 0)", borderWidth: "0px", height: "36px" });
    const choice = id => scope.locator(".scoped-model-row", { hasText: id }).getByRole("checkbox");
    await choice("test/new").uncheck();
    await scope.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(hidden.size, 0, "cancel does not change global visibility");
    await submit("/scoped-models");
    await choice("test/new").uncheck(); await choice("test/old").uncheck();
    await scope.getByRole("button", { name: "Save", exact: true }).click();
    await scope.getByRole("alert").waitFor();
    assert.equal(hidden.size, 0, "failed save keeps the committed catalog unchanged");
    assert.equal(await choice("test/new").isChecked(), false, "failure retains the user's draft");
    await scope.getByRole("button", { name: "Save", exact: true }).click();
    await scope.waitFor({ state: "detached" });
    await submit("/model test/new");
    const notice = page.locator('.prompt-command-notice[role="alert"]');
    await notice.waitFor();
    assert.match(await notice.innerText(), /unique, available provider\/model/);
    assert.equal(await input.inputValue(), "/model test/new");
    assert.equal(await page.locator(".prompt-box-attachment-error").count(), 0);
    const noticeBox = await notice.boundingBox();
    const inputBox = await page.locator(".prompt-box-container").boundingBox();
    assert.ok(noticeBox.y >= inputBox.y && noticeBox.y + noticeBox.height <= (await input.boundingBox()).y,
      "command errors stay inside the composer above the input");
    await openSettings(page);
    assert.deepEqual(await choices(roleField(page)), ["test/plain"]);
    assert.equal(await modelValue(page), "test/old", "hiding never rewrites existing model configuration");
    assert.ok(!(await page.locator(".role-model-settings").innerText()).includes("test/old"));
    assert.ok(!(await page.locator(".role-model-settings").innerText()).includes("test/new"));
    assert.equal(calls.filter(call => call.command === "save_config").length, 0);

    second = await app(handler);
    await second.page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(second.page);
    assert.deepEqual(await choices(roleField(second.page)), ["test/plain"], "another browser session reads the global backend selection");
    assert.deepEqual(second.errors, []);

    const manageModels = page.getByRole("button", { name: "Manage visible models", exact: true });
    await manageModels.scrollIntoViewIfNeeded();
    const manageBox = await manageModels.boundingBox();
    const lastRoleBox = await page.locator(".role-model-group").last().boundingBox();
    assert.ok(manageBox.y >= lastRoleBox.y + lastRoleBox.height, "scoped models control is below all role model settings");
    await manageModels.click();
    await choice("test/new").check();
    await choice("test/old").check();
    await scope.getByRole("button", { name: "Save", exact: true }).click();
    await scope.waitFor({ state: "detached" });
    assert.equal((await choices(roleField(page))).length, 3, "restoring updates already-open Settings immediately");
    assert.equal(hidden.size, 0);
    assert.deepEqual(errors, []);
  } finally { await second?.context.close(); await context.close(); }
});

test("prompt cache keys only appear on compatible models and save independently of visibility", { timeout: 30_000 }, async () => {
  let promptCacheKeys = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command !== 'provider_auth') return false;
    if (body.operation === 'set_model_visibility') {
      assert.deepEqual(body.changes, []);
      promptCacheKeys = body.cacheChanges.filter(row => row.mode !== 'auto');
    }
    const models = catalog.models.map((m, i) => ({ ...m, api: ['openai-responses', 'openai-completions', 'mock'][i] }));
    await route.fulfill({ json: { result: { ...catalog, models, hiddenModels: [], promptCacheKeys } } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const input = page.locator('textarea').first();
    const scope = page.getByRole('dialog', { name: 'Global model visibility' });
    const toggle = scope.getByRole('button', { name: 'Cache key settings' });
    const group = id => scope.getByRole('radiogroup', { name: `Prompt cache key for test/${id}` });
    const choice = (id, name) => group(id).getByRole('radio', { name, exact: true });
    const open = async () => { await input.fill('/scoped-models'); await input.press('Escape'); await input.press('Enter'); await scope.waitFor(); };
    const save = async () => { await scope.getByRole('button', { name: 'Save', exact: true }).click(); await scope.waitFor({ state: 'detached' }); };
    await open();
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await scope.getByRole('radiogroup').count(), 0);
    assert.doesNotMatch(await scope.innerText(), /prompt_cache_key|Cache key:/);
    await toggle.click();
    assert.equal(await choice('old', 'Auto').isChecked(), true);
    assert.equal(await group('plain').count(), 0);
    await choice('new', 'Send').check();
    await choice('old', 'Auto').press('ArrowLeft');
    assert.equal(await choice('old', 'Omit').isChecked(), true);
    await toggle.click();
    assert.equal(await scope.getByText('Cache key: Send').count(), 1);
    assert.equal(await scope.getByText('Cache key: Omit').count(), 1);
    await save();
    assert.deepEqual(promptCacheKeys, [{ provider: 'test', id: 'new', mode: 'enabled' }, { provider: 'test', id: 'old', mode: 'disabled' }]);
    await open();
    await toggle.click();
    assert.equal(await choice('new', 'Send').isChecked(), true);
    assert.equal(await choice('old', 'Omit').isChecked(), true);
    await page.setViewportSize({ width: 390, height: 680 });
    assert.equal(await scope.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await choice('new', 'Auto').check();
    await choice('old', 'Auto').check();
    await save();
    assert.deepEqual(promptCacheKeys, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scoped models dialog animates entrance and exit like Settings", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await app(async (route, command) => {
    if (command !== "provider_auth") return false;
    await route.fulfill({ json: { result: catalog } });
    return true;
  }, undefined, undefined, false, "no-preference");
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(page);
    const manageModels = page.getByRole("button", { name: "Manage visible models", exact: true });
    await manageModels.scrollIntoViewIfNeeded();
    await manageModels.click();
    const scope = page.getByRole("dialog", { name: "Global model visibility" });
    await scope.waitFor({ state: "attached" });
    const startOpacity = parseFloat(await scope.evaluate(el => getComputedStyle(el).opacity));
    assert.ok(startOpacity < 1, `expected entrance fade-in from low opacity, got ${startOpacity}`);
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".scoped-models-modal")).opacity === "1");
    await scope.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector(".scoped-models-modal");
      return el && parseFloat(getComputedStyle(el).opacity) < 1;
    });
    await scope.waitFor({ state: "detached" });
    assert.equal(await manageModels.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("slash model menu matches all Settings choices and tracks catalog refresh without retyping", { timeout: 30_000 }, async () => {
  let models = [...catalog.models, ...Array.from({ length: 65 }, (_, index) => ({
    ...catalog.models[0], id: `model-${index + 1}`, name: `Model ${index + 1}`,
  })), { ...catalog.models[0], id: "unavailable", available: false }];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "save_config") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: body.config } } });
      return true;
    }
    if (command !== "provider_auth") return false;
    await route.fulfill({ json: { result: { ...catalog, models } } });
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await openSettings(page);
    const field = roleField(page);
    const expected = await choices(field);
    assert.equal(expected.length, 68);
    await field.press("End");
    const menu = page.getByRole("listbox", { name: "Model" });
    const weights = items => items.evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).fontWeight))]);
    assert.deepEqual(await weights(menu.getByRole("option")), ["500"]);
    assert.ok(await menu.evaluate(el => el.scrollTop > 0 && el.getBoundingClientRect().bottom <= innerHeight));
    await field.press("Home");
    await field.pressSequentially("model");
    assert.equal(await menu.locator('[data-active="true"]').getAttribute("data-value"), "test/model-65");
    await page.locator(".settings-modal-header h2").click();
    assert.equal(await menu.count(), 0);
    assert.equal(await modelValue(page), "test/old", "outside click discards keyboard navigation");
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    const input = page.locator("textarea").first();
    const items = page.locator(".prompt-box-suggestion-item .suggestion-item-title");
    await input.fill("/model ");
    await until(async () => await items.count() === expected.length);
    assert.deepEqual(await items.allTextContents(), expected, "all available models, in the same order as Settings");
    assert.deepEqual(await weights(items), ["500"]);
    await input.fill("/model model-65");
    await until(async () => await items.count() === 1);
    await items.first().click();
    await input.press("Escape"); await input.press("Enter");
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/model-65");
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();

    // Leave /model open while Settings refreshes the catalog (opening Manage
    // visible models calls `providerAuth.catalog(true)`). The command trigger
    // and scope don't change, so a one-time local copy would go stale.
    await input.fill("/model ");
    await openSettings(page);
    models = [...catalog.models, { ...catalog.models[0], id: "fresh-only", name: "Fresh" }];
    const manageModels = page.getByRole("button", { name: "Manage visible models", exact: true });
    await manageModels.scrollIntoViewIfNeeded();
    await manageModels.click();
    const scope = page.getByRole("dialog", { name: "Global model visibility" });
    await scope.waitFor();
    await scope.getByText("test/fresh-only", { exact: true }).waitFor();
    await scope.getByRole("button", { name: "Cancel", exact: true }).click();
    await scope.waitFor({ state: "detached" });
    const refreshed = await choices(roleField(page));
    assert.equal(refreshed.length, 4);
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    assert.equal(await input.inputValue(), "/model ");
    // Blur dismisses suggestions; Enter reopens the picker without changing
    // its text or retriggering catalog loading.
    await input.press("Enter");
    await until(async () => await items.count() === refreshed.length);
    assert.deepEqual(await items.allTextContents(), refreshed);
    assert.ok(refreshed.includes("test/fresh-only"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Home selection expiry during send keeps the draft without a banner or automatic replay", { timeout: 30000 }, async () => {
  const start = Promise.withResolvers(), select = Promise.withResolvers();
  const { context, page, calls, errors } = await app(async (_, command) => {
    if (command === "bootstrap") await start.promise;
    return false;
  });
  try {
    await page.route("**/api/workbench_session", async route => {
      if (route.request().postDataJSON().operation !== "select") return route.fallback();
      await select.promise;
      await route.fulfill({ status: 409, json: { errorInfo: {
        code: "SESSION_BINDING_STALE", message: "private binding details", retryable: false,
      } } });
    });
    start.resolve();
    const input = page.locator(".landing-screen textarea");
    await input.fill("Keep my draft");
    await page.locator('[data-run-id="fast"]').waitFor();
    await input.press("Enter");
    await page.locator(".conversation-ready .chat-bubble-user", { hasText: "Keep my draft" }).waitFor();
    select.resolve();
    const banners = page.locator(".floating-error-banner-container");
    const send = page.locator(".landing-screen").getByRole("button", { name: "Send message", exact: true });
    await send.locator(".lucide-arrow-up").waitFor();
    await until(() => send.isEnabled());
    assert.equal(await banners.getByRole("alert").count(), 0);
    assert.equal(await page.locator(".landing-delivery-warning").count(), 0);
    assert.doesNotMatch(await banners.textContent(), /private binding details/);
    assert.equal(await input.inputValue(), "Keep my draft");
    assert.ok(!calls.some(openingRequest));
    assert.deepEqual(errors, []);
  } finally { start.resolve(); select.resolve(); await context.close(); }
});

test("a plain Home send uses the selected session even if the command catalog never replies", { timeout: 30000 }, async () => {
  const catalogGate = Promise.withResolvers();
  const { context, page, calls, errors } = await app(async (route, command, body) => {
    if (command === "extension_command" && body.operation === "catalog") {
      await catalogGate.promise;
      await route.fulfill({ json: { result: { instance: body.workbenchSessionId, commands: [] } } }).catch(() => {});
      return true;
    }
    if (command !== "start_direct") return false;
    await route.fulfill({ json: { result: admittedDirect("plain", body.goal) } });
    return true;
  });
  try {
    const input = page.locator(".landing-composer textarea").first();
    await input.waitFor();
    await page.locator('[data-run-id="fast"]').waitFor();
    // Leave an actual menu read in flight to prove an ordinary submission
    // does not wait on it. Startup itself must not fetch get_commands.
    assert.ok(!calls.some(c => c.command === "extension_command" && c.body.operation === "catalog"));
    await input.fill("/");
    await until(() => calls.some(c => c.command === "extension_command" && c.body.operation === "catalog"));
    await input.fill("Only the typed message");
    await Promise.all([page.waitForResponse("**/api/start_direct"), input.press("Enter")]);
    const sent = calls.filter(call => call.command === "start_direct");
    assert.equal(sent.length, 1);
    const { body } = sent[0];
    assert.equal(body.goal, "Only the typed message");
    assert.equal(body.mode, undefined);
    assert.ok(body.workbenchSessionId?.startsWith("home:") && body.sessionBinding);
    assert.equal(body.openingTicket, undefined);
    assert.equal(body.config.workbenchSessionId, undefined);
    assert.equal(body.config.sessionBinding, undefined);
    assert.ok(!calls.some(call => call.command === "extension_command" && call.body.operation === "execute"));
    assert.deepEqual(errors, []);
  } finally {
    catalogGate.resolve();
    await context.close();
  }
});

test("a Home extension opening keeps its role and ticket across the application boundary", { timeout: 30000 }, async () => {
  for (const mode of ["serial", "graph"]) {
    const ticket = crypto.randomUUID();
    const { context, page, calls } = await app(async (route, command, body) => {
      if (command === "extension_command") {
        const result = body.operation === "catalog"
          ? { instance: body.workbenchSessionId, commands: [{ name: "sample", source: "extension" }] }
          : body.operation === "poll"
            ? { status: "complete", events: [], opening: { instance: body.instance, ticket, goal: "/literal from Pi" } }
            : body.operation === "pending_opening" ? null : { status: "pending" };
        await route.fulfill({ json: { result } });
        return true;
      }
      if (command !== openingCommand(mode)) return false;
      if (mode === "serial") await route.fulfill({ json: { result: admittedDirect("plugin", body.goal) } });
      else await route.fulfill({ contentType: "text/event-stream", body:
        `event: run_started\ndata: ${JSON.stringify({ runId: fast.runId })}\n\nevent: complete\ndata: ${completeFrame(fast)}\n\n` });
      return true;
    });
    try {
      const input = page.locator(".landing-composer textarea").first();
      await input.waitFor();
      if (mode === "graph") await page.getByRole("button", { name: "Compile", exact: true }).click();
      assert.ok(!calls.some(openingRequest));
      await input.fill("/sample private-arguments");
      await input.press("Enter");
      await until(() => calls.some(openingRequest));
      const requests = calls.filter(openingRequest);
      assert.equal(requests.length, 1);
      const { body } = requests[0];
      assert.equal(requests[0].command, openingCommand(mode));
      assert.equal(body.mode, mode === "graph" ? mode : undefined);
      const invocation = calls.find(call => call.command === "extension_command" && call.body.operation === "execute").body;
      assert.ok(invocation.instance?.startsWith("home:") && invocation.sessionBinding);
      assert.equal(body.workbenchSessionId, invocation.instance);
      assert.equal(body.sessionBinding, invocation.sessionBinding);
      assert.equal(body.openingTicket, ticket);
      assert.equal(body.literalSlash, true);
      assert.equal(body.goal, "/literal from Pi");
      assert.ok(!JSON.stringify(body).includes("private-arguments"));
      assert.equal(calls.filter(c => c.command === "extension_command" && c.body.operation === "execute").length, 1);
    } finally { await context.close(); }
  }
});

test("an accepted plugin opening without a usable Run restores only the unsent Home draft", { timeout: 30_000 }, async () => {
  const gate = Promise.withResolvers();
  const { context, page, calls, errors } = await app(async (route, command) => {
    if (command !== "start_direct") return false;
    await gate.promise;
    await route.fulfill({ json: { result: null } });
    return true;
  });
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill("My unsent notes");
    const ticket = crypto.randomUUID();
    let offered = false;
    await routeFixtureApi(page, async route => {
      const request = route.request();
      if (!request.url().endsWith("/extension_command") || request.postDataJSON().operation !== "pending_opening" || offered) {
        return route.fallback();
      }
      offered = true;
      const instance = request.postDataJSON().workbenchSessionId;
      await route.fulfill({ json: { result: { instance, ticket, goal: "/plugin" } } });
    }, { pendingOpening: true });
    await until(() => calls.some(c => c.command === "start_direct"));
    const pending = page.locator('[data-run-id^="pending-"]');
    await pending.waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await home.waitFor();
    gate.resolve();
    await pending.waitFor({ state: "detached" });
    assert.equal(await home.inputValue(), "My unsent notes");
    assert.equal(await page.locator(".landing-delivery-warning").count(), 0);
    const sends = calls.filter(c => c.command === "start_direct");
    assert.deepEqual(sends.map(c => [c.body.openingTicket, c.body.goal]), [[ticket, "/plugin"]]);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a refused Home opening waits for explicit retry on the original binding without rerunning the handler", { timeout: 30_000 }, async () => {
  const ticket = crypto.randomUUID();
  for (const [mode, newer] of [["serial", ""], ["serial", "keep this newer draft"], ["graph", "keep this newer draft"]]) {
    let attempt = 0;
    const { context, page, calls, errors } = await app(async (route, command, body) => {
      if (command === "extension_command") {
        const result = body.operation === "catalog"
          ? { instance: body.workbenchSessionId, commands: [{ name: "sample", source: "extension" }] }
          : body.operation === "poll"
            ? { status: "complete", events: [], opening: { instance: body.instance, ticket, goal: "/prepared" } }
            : { status: "pending" };
        await route.fulfill({ json: { result } });
        return true;
      }
      if (command !== openingCommand(mode)) return false;
      if (++attempt === 1) await route.fulfill({ status: 400, json: { error: "Refused before admission" } });
      else if (mode === "serial") await route.fulfill({ json: { result: admittedDirect("retried-plugin", body.goal) } });
      else await route.fulfill({ contentType: "text/event-stream", body:
        `event: run_started\ndata: ${JSON.stringify({ runId: fast.runId, planningId: "retry" })}\n\nevent: complete\ndata: ${completeFrame(fast)}\n\n` });
      return true;
    });
    try {
      const editor = page.locator(".landing-composer textarea").first();
      await editor.waitFor();
      if (mode === "graph") await page.getByRole("button", { name: "Compile", exact: true }).click();
      await editor.fill("/sample private");
      await editor.press("Escape");
      await editor.press("Enter");
      await page.getByText(/Refused before admission/).first().waitFor();
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      const retry = page.locator(".landing-delivery-warning").getByRole("button", { name: "Retry", exact: true });
      await retry.waitFor();
      assert.equal(await editor.inputValue(), "", "the handler already consumed its private arguments");
      if (newer) await editor.fill(newer);
      await editor.press("Enter");
      assert.equal(attempt, 1);
      await retry.click();
      await until(() => attempt === 2);
      const sends = calls.filter(openingRequest).map(c => c.body);
      assert.equal(sends[0].openingTicket, ticket);
      assert.equal(sends[0].mode, mode === "graph" ? mode : undefined);
      assert.equal(sends[0].goal, "/prepared");
      assert.deepEqual(sends[1], sends[0]);
      assert.equal(calls.filter(c => c.command === "extension_command" && c.body.operation === "execute").length, 1);
      await page.locator(".pane-bottom-chat textarea").first().waitFor();
      assert.equal(await page.locator(".pane-bottom-chat textarea").first().inputValue(), newer);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("home extension state accompanies the first Direct or Compile message without changing settings", { timeout: 30_000 }, async () => {
  for (const mode of ["serial", "graph"]) {
    const { context, page, calls } = await app(async (route, command, body) => {
      if (command === "extension_command") {
        const result = body.operation === "catalog" ? { instance: body.workbenchSessionId, commands: [{ name: "codex-fast", source: "extension" }] }
          : body.operation === "pending_opening" ? null : body.operation === "poll" ? { status: "complete", events: [] } : {};
        await route.fulfill({ json: { result } });
        return true;
      }
      if (openingRequest({ command })) {
        if (body.goal === "Retry first message") {
          if (command === "start_direct") await route.fulfill({ json: { result: admittedDirect("retried", body.goal) } });
          else await route.fulfill({ contentType: "text/event-stream", body:
            `event: run_started\ndata: ${JSON.stringify({ runId: fast.runId })}\n\nevent: complete\ndata: ${completeFrame(fast)}\n\n` });
          return true;
        }
        await route.fulfill({ status: 400, json: { error: "fixture rejected before dispatch" } });
        return true;
      }
      return false;
    });
    try {
      await page.locator('[data-run-id="fast"]').waitFor();
      if (mode === "graph") await page.getByRole("button", { name: "Compile", exact: true }).click();
      const input = page.locator(".landing-composer textarea").first();
      await input.fill("/codex-fast"); await input.press("Escape"); await input.press("Enter");
      await until(async () => await input.inputValue() === "");
      const invocation = calls.find(call => call.command === "extension_command" && call.body.operation === "execute")?.body;
      assert.equal(invocation?.text, "/codex-fast");
      assert.ok(invocation.instance?.startsWith("home:") && invocation.sessionBinding);
      assert.ok(!calls.some(call => call.command === "save_config" || openingRequest(call)));
      await input.fill("First message"); await input.press("Enter");
      await until(() => calls.some(openingRequest));
      const { body } = calls.find(openingRequest);
      assert.equal(calls.find(openingRequest).command, openingCommand(mode));
      assert.equal(body.mode, mode === "graph" ? mode : undefined);
      assert.equal(body.goal, "First message");
      assert.equal(body.workbenchSessionId, invocation.instance);
      assert.equal(body.sessionBinding, invocation.sessionBinding);
      assert.equal(body.openingTicket, undefined);
      assert.equal(body.config.workbenchSessionId, undefined);
      assert.equal(body.config.sessionBinding, undefined);
      // A definite refusal retains the original binding for an explicit retry.
      await page.getByText(/fixture rejected before dispatch/).first().waitFor();
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      if (mode === "graph") await page.getByRole("button", { name: "Compile", exact: true }).click();
      await input.fill("Retry first message");
      await input.press("Enter");
      await until(() => calls.filter(openingRequest).length === 2);
      const retry = calls.filter(openingRequest)[1].body;
      assert.equal(retry.workbenchSessionId, body.workbenchSessionId, "a pre-dispatch failure keeps the logical Home");
      assert.ok(retry.sessionBinding);
      await page.locator('.pane-bottom-chat textarea').first().waitFor();
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await input.fill("Independent conversation"); await input.press("Enter");
      await until(() => calls.filter(openingRequest).length === 3);
      const third = calls.filter(openingRequest)[2].body.workbenchSessionId;
      assert.ok(third && third !== body.workbenchSessionId, "a new Home cannot reuse the admitted session");
    } finally { await context.close(); }
  }
});

test("composer uses the environment model for capabilities but never persists it on a thinking edit", async () => {
  const { context, page, calls, errors } = await app(async (route, command, body) => {
    if (command === "save_config") {
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, config: body.config } } });
      return true;
    }
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { ...bootstrap, envOverrides: { nodeAgent: "test/new" } } } });
    return true;
  });
  try {
    // test/old supports the saved off level, but Pi maps off to low on test/new.
    const selector = page.getByTestId("composer-model-selector");
    await selector.getByText("new", { exact: true }).waitFor();
    assert.equal(await selector.locator(".prompt-box-model-trigger-level").innerText(), "low");
    await page.locator("textarea").first().fill("/thinking low");
    assert.equal(await page.locator(".prompt-box-suggestion-item .suggestion-item-subtitle").innerText(), "Current");
    assert.ok(!calls.some(call => call.command === "save_config"));
    const input = page.locator("textarea").first();
    await input.fill("/thinking high"); await input.press("Escape"); await input.press("Enter");
    await until(() => calls.some(call => call.command === "save_config"));
    const saved = calls.find(call => call.command === "save_config").body.config;
    assert.equal(saved.model, config.model);
    assert.equal(saved.roleModels.nodeAgent.model || saved.model, config.model);
    assert.equal(saved.roleModels.nodeAgent.thinkingLevel, "high");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("composer preserves an inherited Planner model and leaves environment thinking out of model changes", async () => {
  const saves = [];
  const { context, page, errors } = await app(async (route, command, body) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, envOverrides: { nodeAgentThinking: "high" } } } });
    } else if (command === "save_config") {
      saves.push(body.config);
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, config: body.config } } });
    } else return false;
    return true;
  });
  try {
    await page.getByRole("button", { name: "Compile", exact: true }).click();
    const picker = page.getByTestId("composer-model-selector");
    await picker.click();
    await page.locator('[data-model-key="test/old"].composer-model-item').click();
    await page.locator('[data-thinking-level="high"]').click();
    await until(() => saves.length === 1);
    assert.equal(saves[0].roleModels.planner.model, "", "level edits do not pin an inherited model");
    await page.getByRole("button", { name: "Direct", exact: true }).click();
    await picker.click();
    await page.locator('[data-model-key="test/new"].composer-model-item').click();
    await until(() => saves.length === 2);
    assert.equal(saves[1].model, "test/new");
    assert.equal(saves[1].roleModels.nodeAgent.thinkingLevel ?? saves[1].thinkingLevel, "off");
    await page.getByRole("button", { name: "Compile", exact: true }).click();
    await picker.getByText("new", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("home slash model changes are reflected in Settings and persist as global defaults", { timeout: 30_000 }, async () => {
  let savedConfig = config;
  const { context, page, errors, calls } = await app(async (route, command, body) => {
    if (command === "save_config") {
      savedConfig = body.config;
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: savedConfig } } });
      return true;
    }
    return false;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const input = page.locator("textarea").first();
    // Home defaults to Direct (`serial`), so `/model` updates and persists Node Agent defaults.
    await input.fill("/model test/new"); await input.press("Escape"); await input.press("Enter");
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/new");
    assert.equal(await modelValue(page, 1), "");
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();

    // Switching Home to Compile (`graph`) routes `/model` to Planner while leaving Node Agent unchanged.
    await page.getByRole("button", { name: "Compile", exact: true }).click();
    await input.fill("/model test/plain"); await input.press("Escape"); await input.press("Enter");
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    await openSettings(page);
    assert.equal(await modelValue(page, 1), "test/plain");
    assert.equal(await modelValue(page), "test/new");
    assert.equal(calls.filter(call => call.command === "save_config").length, 2);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")));
    assert.equal(stored.model, "test/new");
    assert.equal(stored.roleModels?.planner?.model, "test/plain");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const secondSaveFails of [false, true]) test(
  secondSaveFails ? "a failed queued model save restores the last saved default" : "home model saves reach the backend in selection order",
  { timeout: 30_000 }, async () => {
  let firstSave;
  let savedModel = config.model;
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "save_config") return false;
    if (body.config.model === "test/new") firstSave = { route, config: body.config };
    else if (secondSaveFails) await route.fulfill({ status: 400, json: { error: "Unable to save model" } });
    else {
      savedModel = body.config.model;
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: body.config } } });
    }
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await page.evaluate(() => {
      window.modelSaves = [];
      const originalFetch = window.fetch;
      window.fetch = (url, options) => {
        if (String(url).endsWith("/api/save_config")) window.modelSaves.push(JSON.parse(options.body).config.model);
        return originalFetch(url, options);
      };
    });
    const select = async model => {
      await page.getByTestId("composer-model-selector").click();
      await page.getByTestId("composer-model-menu").locator(`[data-model-key="test/${model}"]`).click();
    };
    await select("new");
    await until(() => !!firstSave);
    await select("plain");
    await openSettings(page);
    assert.equal(await modelValue(page), "test/plain");
    assert.deepEqual(await page.evaluate(() => window.modelSaves), ["test/new"]);
    savedModel = firstSave.config.model;
    await firstSave.route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, config: firstSave.config } } });
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.getByTestId("composer-model-selector").getByText(secondSaveFails ? "new" : "plain", { exact: true }).waitFor();
    const expected = secondSaveFails ? "test/new" : "test/plain";
    await page.waitForFunction(model => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).model === model, expected);
    assert.deepEqual(await page.evaluate(() => window.modelSaves), ["test/new", "test/plain"]);
    assert.equal(savedModel, expected);
  } finally { await context.close(); }
});

test("a queued Planner selection does not persist a rejected Node default", { timeout: 30_000 }, async () => {
  let nodeSave, plannerConfig;
  const { context, page } = await app(async (route, command, body) => {
    if (command !== "save_config") return false;
    if (!body.config.roleModels?.planner) nodeSave = route;
    else {
      plannerConfig = body.config;
      await route.fulfill({ json: { result: { ...bootstrap, snapshot: body.runId ? fast : empty, config: plannerConfig } } });
    }
    return true;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const select = async model => {
      await page.getByTestId("composer-model-selector").click();
      await page.getByTestId("composer-model-menu").locator(`[data-model-key="test/${model}"]`).click();
    };
    await select("new");
    await until(() => !!nodeSave);
    await page.getByRole("button", { name: "Compile", exact: true }).click();
    await select("plain");
    await openSettings(page);
    await until(async () => await modelValue(page, 1) === "test/plain");
    await nodeSave.fulfill({ status: 400, json: { error: "Unable to save Node model" } });
    await until(() => !!plannerConfig);
    assert.equal(plannerConfig.model, "test/old");
    assert.equal(plannerConfig.roleModels.planner.model, "test/plain");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).roleModels?.planner?.model === "test/plain");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_config")).model), "test/old");
  } finally { await context.close(); }
});

test("Provider catalog resolution does not shift the first Settings layout", { timeout: 30_000 }, async () => {
  let catalogRequest;
  const { context, page, errors } = await app(async (route, command) => {
    if (command === "provider_auth") { catalogRequest = route; return true; }
    return false;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await until(() => !!catalogRequest);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".settings-modal").waitFor();
    const providerListTop = await page.locator(".providers-grid-title").evaluate(element => element.getBoundingClientRect().top);
    await page.locator(".configured-card-header").waitFor();
    assert.match(await page.locator(".configured-card-header").innerText(), /…/,
      "the credentials header reserves its final position while the catalog is pending");
    await catalogRequest.fulfill({ json: { result: catalog } });
    await page.waitForFunction(() => document.querySelector(".configured-card-header")?.textContent?.includes("1)"));
    const settledProviderListTop = await page.locator(".providers-grid-title").evaluate(element => element.getBoundingClientRect().top);
    assert.ok(Math.abs(settledProviderListTop - providerListTop) <= 1,
      `catalog resolution shifted provider controls by ${settledProviderListTop - providerListTop}px`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a stalled Provider catalog cannot leave settings controls permanently busy", { timeout: 30_000 }, async () => {
  let catalogs = 0;
  const { context, page, errors } = await app(async (_route, command) => {
    if (command === "provider_auth") { catalogs++; return true; }
    return false;
  });
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    await until(() => catalogs > 0);
    assert.equal(await page.locator(".settings-modal").count(), 0,
      "Provider/Auth catalog should be requested during startup before Settings is opened");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    assert.equal(await page.locator(".save-config-btn").isDisabled(), true);
    await page.clock.fastForward(15_001);
    await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);
    assert.match(await page.locator(".settings-modal").innerText(), /backend response timed out/i);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("restored workspace and conversation cards paint at their final state instead of replaying a launch entrance", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await app(async () => false, undefined, { [repository]: ["fast"] }, false, "no-preference");
  try {
    // The harness freezes the animation clock, so a replayed entrance would stay
    // at opacity 0 here even though the cards are already in the DOM.
    const workspaceCard = page.locator(".project-workspace-item");
    const conversationCard = page.locator('[data-run-id="fast"]');
    await workspaceCard.waitFor();
    await conversationCard.waitFor();
    assert.equal(await workspaceCard.evaluate(element => getComputedStyle(element).opacity), "1");
    assert.equal(await conversationCard.evaluate(element => getComputedStyle(element).opacity), "1");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("new conversation entrances do not translate inside the scroll viewport", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await app(async () => false, undefined, undefined, false, "no-preference");
  try {
    const conversation = page.locator('[data-run-id="fast"]');
    await conversation.waitFor();
    const transforms = await conversation.evaluate(element => element.getAnimations()
      .flatMap(animation => animation.effect?.getKeyframes() ?? [])
      .map(frame => frame.transform)
      .filter(Boolean));
    assert.deepEqual(transforms, [], "entrance opacity must not expand the scrollable overflow and flash a scrollbar thumb");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("home and workbench sends show the bubble without a flight overlay", { timeout: 30_000 }, async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = Array.from({ length: 14 }, (_, i) => `First turn, line ${i + 1}`).join("\n");
  const done = { ...admittedDirect("fresh", first), ...settledFixture("fresh", 2), phase: "completed",
    nodes: { task: { status: "completed", revision: 1 } } };
  const { context, page } = await app(async (route, command) => {
    if (command === "start_direct") {
      await gate;
      await route.fulfill({ json: { result: done } });
    } else if (command === "control" || command === "history") await route.fulfill({ json: { result: done } });
    else return false;
    return true;
  }, undefined, undefined, false, "no-preference");
  try {
    await page.locator(".prompt-box-mode-btn").filter({ hasText: "Direct" }).click();
    await page.evaluate(() => {
      window.sawFlight = false;
      new MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(node => node instanceof Element && node.matches(".user-turn-flight")))) {
          window.sawFlight = true;
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const send = async (selector, text) => {
      const input = page.locator(selector);
      await input.fill(text);
      await input.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await input.press("Enter");
      await page.locator(".conversation-ready .chat-bubble-user").filter({ hasText: text }).waitFor();
    };
    await send(".landing-screen textarea", first);
    const workbench = await page.locator(".workbench").elementHandle();
    const openingFade = () => page.locator(".conversation-ready").evaluate(el =>
      parseFloat(getComputedStyle(el).transitionDuration));
    const duration = await openingFade();
    assert.equal(duration, 0.3, "the transcript keeps its 300ms reveal transition");
    release();
    await page.locator('[data-run-id="fresh"]').waitFor();
    assert.equal(await openingFade(), duration, "confirming the run must not change its entrance timing");
    await send(".pane-bottom-chat textarea", "Next turn");
    assert.ok(await workbench.evaluate(el => el.isConnected), "a follow-up must not remount the workbench");
    assert.equal(await page.evaluate(() => window.sawFlight), false);
  } finally { release(); await context.close(); }
});

test("synchronous preflight rejection on landing keeps the composer draft and avoids workbench flash", { timeout: 30_000 }, async () => {
  const { context, page, errors, calls } = await app(async (route, command) => {
    if (command === "bootstrap") {
      await route.fulfill({ json: { result: { ...bootstrap, config: { ...config, model: "" } } } });
      return true;
    }
    return false;
  }, undefined, undefined, false, "no-preference");
  try {
    await page.locator('[data-run-id="fast"]').waitFor();
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Keep this landing draft");
    await composer.press("Enter");
    await page.locator(".settings-modal").waitFor();
    assert.equal(await page.locator(".workbench-view").count(), 0);
    assert.equal(await page.locator('[data-run-id^="pending-"]').count(), 0);
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.getByRole("alert").filter({ hasText: /Configure a model for/i }).waitFor();
    assert.equal(await composer.inputValue(), "Keep this landing draft");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_goal_drafts:/responsiveness")), "Keep this landing draft");
    assert.equal(calls.filter(call => call.command === "plan_goal").length, 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
});
