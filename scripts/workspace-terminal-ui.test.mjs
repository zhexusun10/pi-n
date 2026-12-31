import { fixtureFileChanges } from "./fixtures/current-api.mjs";
import { homeFixture, settledFixture } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

let server;
let browser;
let origin;

async function openComposerTerminal(page) {
  await page.getByTestId("composer-tools").click();
  await page.getByTestId("composer-terminal-action").click();
}

const repoA = "/mock/workspace-alpha";
const repoB = "/mock/workspace-beta";

const baseConfig = (repository) => ({
  repository,
  model: "test/model",
  thinkingLevel: "off",
  maxParallel: 2,
  maxFeedback: 3,
  autoApprove: false,
});

const emptySnapshot = homeFixture();

const runA1 = {
  ...emptySnapshot,
  ...settledFixture("run-alpha-1", 2),
  config: baseConfig(repoA),
  planType: "serial",
  phase: "completed",
  originalGoal: "Alpha conversation one",
  graph: {
    nodes: [{ id: "task", task: "Do work" }],
    edges: [],
  },
  nodes: { task: { status: "completed" } },
};

const runA2 = {
  ...emptySnapshot,
  ...settledFixture("run-alpha-2", 2),
  config: baseConfig(repoA),
  planType: "serial",
  phase: "completed",
  originalGoal: "Alpha conversation two",
  graph: {
    nodes: [{ id: "task", task: "Do more work" }],
    edges: [],
  },
  nodes: { task: { status: "completed" } },
};

before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-workspace-terminal-ui",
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

async function setupDesktopPage({ platform = "macos", tauriMode = true, reducedMotion = "reduce", earlyExit = false, createDelay = 0, earlyCursorQuery = false, failExitListener = false, ptyBackend, deviceScaleFactor = 1 } = {}) {
  const hostPtyBackend = ptyBackend ?? (platform === "windows" ? "conpty" : "unix");
  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    locale: "en-US",
    reducedMotion,
    deviceScaleFactor,
  });

  const platformConfig = platform === "windows"
    ? { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", uaPlatform: "Windows", shell: "pwsh" }
    : { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", uaPlatform: "macOS", shell: "zsh" };

  await context.addInitScript(({ tauriMode, platformConfig, repoA, repoB, origin, earlyExit, createDelay, earlyCursorQuery, failExitListener, ptyBackend }) => {
    Object.defineProperty(navigator, "platform", { value: platformConfig.platform, configurable: true });
    Object.defineProperty(navigator, "userAgent", { value: platformConfig.userAgent, configurable: true });
    Object.defineProperty(navigator, "userAgentData", {
      value: { platform: platformConfig.uaPlatform },
      configurable: true,
    });
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([
      { id: repoA, path: repoA, name: "workspace-alpha", lastOpened: 2 },
      { id: repoB, path: repoB, name: "workspace-beta", lastOpened: 1 },
    ]));
    localStorage.setItem("pi_n_last_workspace", repoA);

    if (!tauriMode) return;

    let nextSessionNum = 1;
    let nextCallbackId = 1;
    const callbacks = new Map();
    const eventListeners = new Map();
    const terminalCalls = [];
    const channels = new Map();

    window.__terminalTest = {
      calls: terminalCalls,
      pendingStarts: new Map(),
      holdStarts: false,
      channelCount: () => channels.size,
      emit(eventName, payload) {
        const channel = channels.get(payload.sessionId);
        if (channel) {
          channel.onmessage(eventName === "pi-n://terminal-output"
            ? Uint8Array.from(atob(payload.data), c => c.charCodeAt(0)).buffer : payload);
          return;
        }
        const ids = eventListeners.get(eventName) || [];
        for (const id of ids) {
          const fn = callbacks.get(id);
          if (fn) fn({ event: eventName, id, payload });
        }
      },
    };

    window.isTauri = true;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main", windowLabel: "main" },
      },
      transformCallback(callback, once = false) {
        const id = nextCallbackId++;
        callbacks.set(id, (data) => {
          if (once) callbacks.delete(id);
          return callback(data);
        });
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      async invoke(cmd, args = {}) {
        if (cmd === "backend_url") return origin;
        if (cmd === "git_bootstrap_status") return { phase: "not_needed", gitPath: null, error: null };
        if (cmd === "desktop_notification_permission_status") return "granted";
        if (cmd === "take_pending_notification_click") return null;
        if (cmd === "plugin:window|is_fullscreen") return false;
        if (cmd === "plugin:window|is_maximized") return false;
        if (cmd === "plugin:window|show" || cmd === "plugin:window|set_theme") return null;
        if (cmd === "plugin:event|listen") {
          const list = eventListeners.get(args.event) || [];
          list.push(args.handler);
          eventListeners.set(args.event, list);
          return args.handler;
        }
        if (cmd === "plugin:event|unlisten") {
          const list = eventListeners.get(args.event) || [];
          eventListeners.set(args.event, list.filter((id) => id !== args.eventId));
          callbacks.delete(args.eventId);
          return null;
        }
        if (cmd === "terminal_create") {
          if (failExitListener) {
            failExitListener = false;
            throw new Error("Terminal channel unavailable");
          }
          const sessionId = `pty-${nextSessionNum++}`;
          channels.set(sessionId, args.output);
          const { output, ...options } = args;
          terminalCalls.push({ cmd, args: options, sessionId });
          if (earlyCursorQuery) {
            window.__terminalTest.emit("pi-n://terminal-output", { sessionId, data: btoa("\x1b[6n") });
            await new Promise(resolve => setTimeout(resolve, 50));
            return { sessionId, shell: platformConfig.shell, cwd: args.workspacePath, ptyBackend };
          }
          if (earlyExit) {
            window.__terminalTest.emit("pi-n://terminal-output", { sessionId, data: btoa("FAST_STARTUP_ERROR\r\n") });
            window.__terminalTest.emit("pi-n://terminal-exit", { sessionId, exitCode: 1 });
            await new Promise(resolve => setTimeout(resolve, 50));
            return { sessionId, shell: platformConfig.shell, cwd: args.workspacePath, ptyBackend };
          }
          // Emit a welcome prompt shortly after creation.
          setTimeout(() => {
            window.__terminalTest.emit("pi-n://terminal-output", {
              sessionId,
              data: btoa(`welcome:${args.workspacePath}\r\n$ `),
            });
          }, 15);
          if (window.__terminalTest.holdStarts) {
            await new Promise((resolve, reject) => window.__terminalTest.pendingStarts.set(sessionId, { resolve, reject }));
          }
          if (createDelay) await new Promise(resolve => setTimeout(resolve, createDelay));
          return {
            sessionId,
            shell: platformConfig.shell,
            cwd: args.workspacePath,
            ptyBackend,
          };
        }
        if (cmd === "terminal_kill") channels.delete(args.sessionId);
        if (cmd === "terminal_write" || cmd === "terminal_resize" || cmd === "terminal_kill" || cmd === "open_external_url") {
          terminalCalls.push({ cmd, args });
          return null;
        }
        return null;
      },
    };
  }, { tauriMode, platformConfig, repoA, repoB, origin, earlyExit, createDelay, earlyCursorQuery, failExitListener, ptyBackend: hostPtyBackend });

  let currentRepo = repoA;
  const snapshotsById = { [runA1.runId]: runA1, [runA2.runId]: runA2 };
  const webCalls = [];
  const webSessions = new Map();

  await routeFixtureApi(context, async (route) => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON() || {};
    let result = null;
    switch (command) {
      case "terminal_create": {
        const sessionId = `web-pty-${webCalls.filter(c => c.command === command).length + 1}`;
        webCalls.push({ command, body, sessionId });
        webSessions.set(sessionId, { chunks: [Buffer.from(`welcome:${body.workspacePath}\r\n$ `).toString("base64")], exitCode: null, exited: false });
        result = { sessionId, shell: "bash", cwd: body.workspacePath, ptyBackend: hostPtyBackend };
        break;
      }
      case "terminal_stream": {
        webCalls.push({ command, body });
        // Playwright fulfills finite responses. EOF exercises reconnect/replay.
        const frames = [];
        for (const { sessionId, cursor } of body.sessions) {
          const session = webSessions.get(sessionId);
          if (session?.failures) {
            session.failures -= 1;
            await route.fulfill({ status: 503, json: { error: "Temporary connection failure" } });
            return;
          }
          const chunks = session?.chunks ?? [];
          const page = { sessionId, chunks: chunks.slice(cursor), cursor: chunks.length, truncated: false,
            exited: session?.exited ?? true, exitCode: session?.exitCode ?? null };
          frames.push(`data: ${JSON.stringify(page)}\n\n`);
        }
        await route.fulfill({ contentType: "text/event-stream", body: frames.join("") });
        return;
      }
      case "terminal_write":
      case "terminal_resize":
      case "terminal_kill":
        webCalls.push({ command, body });
        if (command === "terminal_kill") webSessions.delete(body.sessionId);
        break;
      case "bootstrap": {
        const repo = currentRepo;
        const isA = repo === repoA;
        result = {
          config: baseConfig(repo),
          snapshot: emptySnapshot,
          runs: isA ? [runA1.runId, runA2.runId] : [],
          conversations: isA
            ? [
                { runId: runA1.runId, repository: repoA, title: runA1.originalGoal, phase: "completed", planType: "serial", hasActiveExecutions: false },
                { runId: runA2.runId, repository: repoA, title: runA2.originalGoal, phase: "completed", planType: "serial", hasActiveExecutions: false },
              ]
            : [],
          repositoryInfo: { path: repo, name: isA ? "workspace-alpha" : "workspace-beta", branch: "main", head: "", clean: true },
          dataPath: "/mock/data",
          envOverrides: {},
        };
        break;
      }
      case "save_config": {
        if (body.repository) currentRepo = body.repository;
        const isA = currentRepo === repoA;
        result = {
          config: baseConfig(currentRepo),
          snapshot: body.runId ? snapshotsById[body.runId] : emptySnapshot,
          runs: isA ? [runA1.runId, runA2.runId] : [],
          conversations: isA
            ? [
                { runId: runA1.runId, repository: repoA, title: runA1.originalGoal, phase: "completed", planType: "serial", hasActiveExecutions: false },
                { runId: runA2.runId, repository: repoA, title: runA2.originalGoal, phase: "completed", planType: "serial", hasActiveExecutions: false },
              ]
            : [],
          repositoryInfo: { path: currentRepo, name: isA ? "workspace-alpha" : "workspace-beta", branch: "main", head: "", clean: true },
          dataPath: "/mock/data",
        };
        break;
      }
      case "load_run":
      case "snapshot":
      case "history":
        result = snapshotsById[body.runId] ?? emptySnapshot;
        break;
      case "snapshot_if_changed":
        result = { version: "1", snapshot: snapshotsById[body.runId] ?? null };
        break;
      case "get_execution_output":
        result = { lines: [], bytesRead: 0, totalBytes: 0, startOffset: 0, endOffset: 0, truncated: false };
        break;
      case "get_file_changes":
        result = fixtureFileChanges(body);
        break;
      case "repository_status":
        result = { repository: body.repository || currentRepo, valid: true, error: null };
        break;
      case "detect_repository":
        result = { path: body.repository || currentRepo, name: "workspace", branch: "main", head: "", clean: true };
        break;
      case "host_preflight":
        result = { gitAvailable: true, gitPath: "/usr/bin/git", gitError: null };
        break;
      case "list_plannings":
        result = [];
        break;
      case "list_files":
        result = { files: [] };
        break;
      case "list_skills":
        result = { skills: [] };
        break;
      case "provider_auth":
        result = { providers: [], models: [], warning: null };
        break;
      case "pi_extensions":
        result = { globalDirectory: "/mock/extensions", extensions: [] };
        break;
      default:
        result = null;
    }
    try {
      await route.fulfill({ json: { result } });
    } catch {
      // Ignore cancelled requests during teardown.
    }
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.goto(origin, { waitUntil: "networkidle" });
  return { context, page, pageErrors, webCalls, webSessions };
}

const waitForTerminalText = (page, expected, options) =>
  page.waitForFunction(
    (text) => {
      const host = document.querySelector(".workspace-terminal-xterm");
      const lines = host?.__readXtermViewportLines?.();
      const content = lines ? lines.join("\n") : host?.textContent ?? "";
      return content.includes(text);
    },
    expected,
    options,
  );

const readTerminalLines = (page) =>
  page.evaluate(() => {
    const host = document.querySelector(".workspace-terminal-xterm");
    const lines = host?.__readXtermViewportLines?.();
    if (lines) return lines;
    return Array.from(document.querySelectorAll(".xterm-rows > div"), (el) => el.textContent ?? "");
  });

test("browser terminal icon stays centered while the dock loads on first click", async () => {
  const { context, page } = await setupDesktopPage({ tauriMode: false, reducedMotion: "no-preference" });
  const dock = Promise.withResolvers();
  try {
    await page.route("**/WorkspaceTerminalHost.tsx*", async route => {
      await dock.promise;
      await route.continue();
    });
    const toggle = page.getByTestId("composer-terminal-toggle");
    const iconOffset = () => toggle.evaluate(button => {
      const icon = button.querySelector("svg").getBoundingClientRect();
      return icon.x - button.getBoundingClientRect().x;
    });
    assert.equal(await toggle.count(), 0);
    await page.getByTestId("composer-tools").click();
    const action = page.getByTestId("composer-terminal-action");
    const frames = await action.evaluate(async button => {
      await Promise.all(button.getAnimations().map(animation => animation.finished));
      const svg = button.querySelector("svg");
      const tools = button.closest(".prompt-box-left-actions");
      const sample = () => {
        const rect = svg.getBoundingClientRect();
        return { width: rect.width, height: rect.height, x: rect.x - tools.getBoundingClientRect().x,
          same: tools.querySelector('[data-terminal] svg') === svg, opacity: getComputedStyle(button).opacity };
      };
      const samples = [sample()];
      button.click();
      const started = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        samples.push(sample());
      } while (performance.now() - started < 260);
      return samples;
    });
    assert.ok(frames.every(f => f.same && Math.abs(f.width - 18) < 0.01 && Math.abs(f.height - 18) < 0.01 && f.opacity === "1"));
    const travel = frames.at(-1).x - frames[0].x;
    assert.ok(Math.abs(travel - 4) < 0.1, `expected 4px of travel, got ${travel}`);
    for (let i = 1; i < frames.length; i++) assert.ok(frames[i].x >= frames[i - 1].x - 0.1);

    await toggle.locator(".prompt-box-terminal-dot").waitFor({ state: "attached" });
    const before = await iconOffset();
    dock.resolve();
    await waitForTerminalText(page, "welcome:");
    assert.equal(await iconOffset(), before);

    const shortcut = page.locator('.composer-tool-items [data-terminal]');
    await shortcut.evaluate(button => {
      button.addEventListener('transitionstart', event => {
        if (event.target === button && event.propertyName === 'opacity') {
          button.dataset.fadeLeft = getComputedStyle(button).left;
        }
      });
    });
    const pinnedLeft = await shortcut.evaluate(button => getComputedStyle(button).left);
    await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
    await shortcut.waitFor({ state: 'hidden' });
    assert.equal(await shortcut.getAttribute('data-fade-left'), pinnedLeft, 'shortcut must not jump before fading out');
  } finally {
    dock.resolve();
    await context.close();
  }
});

test("composer tool icons stay on fixed device pixels at fractional Windows scaling", { timeout: 30_000 }, async () => {
  const { context, page, pageErrors } = await setupDesktopPage({ platform: "windows", tauriMode: false, reducedMotion: "no-preference", deviceScaleFactor: 1.25 });
  try {
    await page.getByTestId("composer-tools").waitFor();
    const frames = await page.evaluate(async () => {
      const trigger = document.querySelector('[data-testid="composer-tools"]');
      const pill = document.querySelector(".composer-tools-pill");
      const rect = element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height];
      };
      const sample = () => ({
        pill: rect(pill),
        trigger: rect(trigger.querySelector("svg")),
        items: [...document.querySelectorAll(".composer-tool-items button")].map(button => ({
          tool: button.dataset.tool,
          left: getComputedStyle(button).left,
          svg: rect(button.querySelector("svg")),
          opacity: Number(getComputedStyle(button).opacity),
        })),
      });
      const frames = [sample()];
      trigger.click();
      const started = performance.now();
      do { await new Promise(requestAnimationFrame); frames.push(sample()); } while (performance.now() - started < 260);
      return frames;
    });
    const settled = frames.at(-1);
    assert.ok(settled.pill[2] > frames[0].pill[2], "the pill expands to reveal the tools");
    assert.equal(new Set(frames.map(frame => frame.pill[2])).size, 2,
      "only the backdrop animates; the toolbar lays out at the closed and open widths");
    for (const frame of frames) {
      assert.deepEqual(frame.trigger, frames[0].trigger, "the plus icon fades without scaling or shifting");
      for (const [index, item] of frame.items.entries()) {
        const first = frames[0].items[index];
        assert.equal(item.left, first.left, `${item.tool} keeps its layout slot`);
        assert.deepEqual(item.svg, settled.items[index].svg, `${item.tool} must fade in at its final pixel position`);
      }
    }
    assert.ok(frames.some(frame => frame.items.some(item => item.opacity > 0 && item.opacity < 1)),
      "tools fade in during the expansion");

    await page.keyboard.press("Escape");
    await page.getByTestId("composer-tools").click();
    await page.getByTestId("composer-terminal-action").click();
    await waitForTerminalText(page, "welcome:");
    // Let the dock's open animation finish and focus the terminal before
    // opening the pill, otherwise that focus change closes the menu mid-sample.
    await page.waitForTimeout(300);
    const pinned = await page.evaluate(async () => {
      const trigger = document.querySelector('[data-testid="composer-tools"]');
      const button = document.querySelector(".composer-tool-items [data-terminal]");
      const svg = button.querySelector("svg");
      const sample = () => ({
        left: getComputedStyle(button).left,
        transform: getComputedStyle(button).transform,
        opacity: Number(getComputedStyle(button).opacity),
        x: svg.getBoundingClientRect().x,
      });
      const samples = [sample()];
      trigger.click();
      const started = performance.now();
      do { await new Promise(requestAnimationFrame); samples.push(sample()); } while (performance.now() - started < 280);
      return samples;
    });
    const first = pinned[0], last = pinned.at(-1);
    assert.ok(pinned.every(sample => sample.left === first.left),
      "the pinned terminal keeps its layout slot and moves with a composited transform");
    assert.ok(pinned.every(sample => sample.opacity === 1), "the pinned terminal stays visible while the pill expands");
    assert.ok(last.x <= first.x - 3.5, "the terminal icon travels from its pinned shortcut to its expanded slot");
    assert.ok(pinned.every((sample, index) => index === 0 || sample.x <= pinned[index - 1].x + 0.1),
      "the terminal icon moves monotonically");
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test("theme changes recolor the running terminal without losing its buffer", async () => {
  const { context, page, pageErrors, webCalls } = await setupDesktopPage({ tauriMode: false });
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    const rows = await page.locator(".xterm-rows").elementHandle();
    const color = () => rows.evaluate(el => getComputedStyle(el).color);
    const light = await color();
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    assert.notEqual(await color(), light);
    assert.match(await rows.textContent(), /welcome:/);
    await page.getByRole("button", { name: "Switch to light mode" }).click();
    assert.equal(await color(), light);
    assert.equal(webCalls.filter(call => call.command === "terminal_create").length, 1);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("browser terminal uses SSE for output and JSON for creation, input, resize and close", async () => {
  const { context, page, pageErrors, webCalls } = await setupDesktopPage({ tauriMode: false });
  try {
    await page.locator(".prompt-box-left-actions").waitFor();
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    assert.equal(webCalls.find(c => c.command === "terminal_create").body.workspacePath, repoA);
    const maximize = page.getByRole("button", { name: "Maximize terminal", exact: true });
    assert.equal(await maximize.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(39, 201, 63)");
    await page.locator('.workspace-terminal-xterm').click();
    await page.keyboard.type('pwd');
    await page.waitForTimeout(200);
    assert.ok(webCalls.some(c => c.command === "terminal_write" && c.body.data.includes('p')));
    assert.ok(webCalls.some(c => c.command === "terminal_resize" && c.body.cols > 0 && c.body.rows > 0));
    await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
    await page.getByTestId("composer-terminal-toggle").waitFor({ state: "detached" });
    assert.ok(webCalls.some(c => c.command === "terminal_kill" && c.body.sessionId === "web-pty-1"));
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

for (const { mode, platform, tauriMode, modifier } of [
  { mode: "browser", platform: "windows", tauriMode: false, modifier: "Control" },
  { mode: "desktop", platform: "macos", tauriMode: true, modifier: "Meta" },
]) {
  test(`${mode} terminal opens loopback links on modified click and Ctrl+K`, async () => {
    const { context, page, webSessions } = await setupDesktopPage({ platform, tauriMode });
    try {
      await page.evaluate(() => {
        window.__terminalOpenedUrls = [];
        window.open = (url) => { window.__terminalOpenedUrls.push(url); return null; };
      });
      const openedUrls = () => page.evaluate((desktop) => desktop
        ? window.__terminalTest.calls.filter(c => c.cmd === "open_external_url").map(c => c.args.url)
        : window.__terminalOpenedUrls, tauriMode);

      await openComposerTerminal(page);
      await waitForTerminalText(page, "welcome:");
      const url = "http://127.0.0.1:1420/";
      const data = Buffer.from(`\r\n${url}\r\n$ `).toString("base64");
      if (tauriMode) {
        await page.evaluate(data => window.__terminalTest.emit("pi-n://terminal-output", { sessionId: "pty-1", data }), data);
      } else {
        webSessions.get("web-pty-1").chunks.push(data);
      }

      const row = page.locator(".xterm-rows > div").filter({ hasText: url });
      const { x, y, width, height } = await row.boundingBox({ timeout: 3_000 });
      const midY = y + height / 2;
      await page.mouse.click(x + 12, midY);
      assert.deepEqual(await openedUrls(), [], "plain click must not open the URL");
      await page.keyboard.down(modifier);
      await page.mouse.click(x + 12, midY);
      await page.keyboard.up(modifier);
      assert.deepEqual(await openedUrls(), [url]);

      await page.mouse.move(x + 1, midY);
      await page.mouse.down();
      await page.mouse.move(x + width / 2, midY, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.press("Control+k");
      assert.deepEqual(await openedUrls(), [url, url]);

      if (tauriMode) {
        await page.mouse.click(x + width / 2, midY);
        await page.keyboard.press("Control+k");
        await page.waitForFunction(() => window.__terminalTest.calls.some(c =>
          c.cmd === "terminal_write" && c.args.data === "\x0b"), null, { timeout: 3_000 });
        assert.deepEqual(await openedUrls(), [url, url], "unselected Ctrl+K must reach the shell");
      }
    } finally { await context.close(); }
  });
}

test("desktop terminal recovers when opening the native channel fails", { timeout: 15_000 }, async () => {
  const { context, page, pageErrors } = await setupDesktopPage({ platform: "windows", failExitListener: true });
  try {
    await openComposerTerminal(page);
    await visiblePanes(page).getByRole("alert").waitFor({ timeout: 3_000 });
    await page.waitForFunction(() => window.__terminalTest.channelCount() === 0);
    assert.equal(await page.evaluate(() => window.__terminalTest.calls.length), 0);
    await page.getByRole("button", { name: "Restart terminal", exact: true }).click();
    await waitForTerminalText(page, "welcome:");
    assert.equal(await page.evaluate(() => window.__terminalTest.channelCount()), 1);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("native credit waits for lazy xterm and preserves a startup burst larger than the browser buffer", { timeout: 20000 }, async () => {
  const { page, context, pageErrors } = await setupDesktopPage();
  const gate = Promise.withResolvers();
  try {
    await page.route("**/WorkspaceTerminalHost.tsx*", async route => {
      await gate.promise;
      await route.continue();
    });
    await page.evaluate(() => {
      const host = window.__TAURI_INTERNALS__;
      const invoke = host.invoke.bind(host);
      window.credits = [];
      host.invoke = async (cmd, args) => {
        if (cmd === "terminal_ack") { window.credits.push(args.through); return; }
        if (cmd !== "terminal_create") return invoke(cmd, args);
        const sessionId = "burst";
        const send = data => args.output.onmessage(data);
        send(new TextEncoder().encode("FIRST_MARKER\r\n").buffer);
        // NUL padding exercises the byte cap without scrolling the marker away.
        for (let i = 0; i < 5; i++) send(new ArrayBuffer(64 * 1024));
        send(new TextEncoder().encode("END_MARKER").buffer);
        send({ sessionId, exitCode: 0 });
        window.sentBurst = true;
        return { sessionId, ptyBackend: "unix", shell: "zsh", cwd: args.workspacePath };
      };
    });
    await openComposerTerminal(page);
    await page.waitForFunction(() => window.sentBurst);
    assert.deepEqual(await page.evaluate(() => window.credits), []);
    gate.resolve();
    await waitForTerminalText(page, "END_MARKER", { timeout: 6000 });
    await waitForTerminalText(page, "FIRST_MARKER", { timeout: 2000 });
    await page.locator(".workspace-terminal-status-pill.is-exited").waitFor();
    assert.deepEqual(await page.evaluate(() => window.credits), [4]);
    assert.deepEqual(pageErrors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("startup output and exit arriving before create reply remain visible", async () => {
  const { context, page, pageErrors } = await setupDesktopPage({ earlyExit: true });
  try {
    await openComposerTerminal(page);
    await page.locator('.workspace-terminal-status-pill.is-exited').waitFor();
    await waitForTerminalText(page, "FAST_STARTUP_ERROR");
    assert.equal(await page.locator('.workspace-terminal-restart-btn').count(), 1);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("browser terminal resumes at its cursor after a failed stream and drains final UTF-8 output", async () => {
  const { context, page, webSessions, webCalls } = await setupDesktopPage({ tauriMode: false });
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    const session = webSessions.get("web-pty-1");
    session.failures = 1;
    session.chunks.push(Buffer.from("恢复输出 🚀\r\n").toString("base64"));
    session.exited = true;
    session.exitCode = 7;
    await page.locator('.workspace-terminal-status-pill.is-exited').waitFor();
    await waitForTerminalText(page, "恢复输出 🚀");
    assert.equal((await readTerminalLines(page)).join("\n").split("恢复输出").length - 1, 1);
    assert.deepEqual(webCalls.filter(c => c.command === "terminal_stream").slice(-2).map(c => c.body.sessions[0].cursor), [1, 1]);
    assert.match(await page.locator('.workspace-terminal-status-pill').textContent(), /7/);
    await page.waitForTimeout(100);
    assert.ok(webCalls.some(c => c.command === "terminal_kill" && c.body.sessionId === "web-pty-1"));
  } finally { await context.close(); }
});

test("closing a terminal while create is pending kills the late session", async () => {
  const { context, page } = await setupDesktopPage({ createDelay: 150, reducedMotion: "no-preference" });
  try {
    await openComposerTerminal(page);
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_create"));
    await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_kill" && c.args.sessionId === "pty-1"));
    await page.locator('[data-testid="workspace-terminal-card"]').waitFor({ state: "hidden" });
  } finally { await context.close(); }
});

const sessionSidebar = page => page.getByRole("complementary", { name: "Terminal sessions" });
const visiblePanes = page => page.getByTestId("workspace-terminal-dock").locator(".workspace-terminal-panel:visible");

test("one failed xterm mount only releases that tab and the other shell stays usable", { timeout: 20_000 }, async () => {
  const { context, page, pageErrors } = await setupDesktopPage();
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    // Fail only the next term.open(host), after the first terminal is working.
    await page.evaluate(() => {
      const append = Element.prototype.appendChild;
      Element.prototype.appendChild = function (child) {
        if (this.classList.contains("workspace-terminal-xterm")) {
          delete Element.prototype.appendChild;
          throw new Error("test terminal mount failure");
        }
        return append.call(this, child);
      };
    });
    await page.getByRole("button", { name: "New terminal", exact: true }).click();
    await visiblePanes(page).getByRole("alert").waitFor({ timeout: 4000 });
    const sessions = sessionSidebar(page).locator(".workspace-terminal-session");
    assert.equal(await sessions.count(), 2);
    await sessions.first().click();
    await visiblePanes(page).getByText(/welcome:/).first().waitFor();
    await page.keyboard.type("x");
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_write" && c.args.sessionId === "pty-1" && c.args.data === "x"));
    await sessions.nth(1).click();
    await page.getByRole("button", { name: "Restart terminal" }).click();
    await visiblePanes(page).getByText(/welcome:/).first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.__terminalTest.calls.filter(c => c.cmd === "terminal_kill").map(c => c.args.sessionId)), ["pty-2"]);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("terminal sidebar opens optimistically and isolates cancelled, failed and retried starts", async () => {
  const { context, page, pageErrors } = await setupDesktopPage();
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    await page.getByRole("button", { name: "Maximize terminal" }).click();
    await page.evaluate(() => { window.__terminalTest.holdStarts = true; });
    const add = page.getByRole("button", { name: "New terminal", exact: true });
    const sidebar = sessionSidebar(page);
    const sessions = sidebar.locator(".workspace-terminal-session");
    assert.equal(await sidebar.count(), 0);
    await add.click();
    await add.click();
    await page.waitForFunction(() => window.__terminalTest.pendingStarts.size === 2);
    assert.equal(await sessions.nth(2).getAttribute("aria-pressed"), "true");
    assert.equal(await visiblePanes(page).getAttribute("aria-busy"), "true");
    assert.equal(await visiblePanes(page).innerText(), "");
    assert.equal(await page.getByTestId("workspace-terminal-dock").getAttribute("data-terminal-mode"), "maximized");
    const thirdRow = sidebar.locator(".workspace-terminal-row").nth(2);
    await thirdRow.hover();
    await thirdRow.getByRole("button", { name: "Delete terminal" }).click();
    assert.equal(await sessions.nth(1).getAttribute("aria-pressed"), "true");
    await sessions.nth(1).focus();
    await sessions.nth(1).press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      const host = window.__terminalTest;
      host.pendingStarts.get("pty-3").resolve();
      host.pendingStarts.get("pty-2").reject(new Error("No shell available"));
      host.holdStarts = false;
    });
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_kill" && c.args.sessionId === "pty-3"));
    assert.equal(await sessions.first().getAttribute("aria-pressed"), "true", "late replies must not steal selection");
    await sessions.nth(1).click();
    const failure = visiblePanes(page).getByRole("alert").filter({ hasText: "No shell available" });
    await failure.waitFor();
    assert.equal(await failure.evaluate(el => getComputedStyle(el).width), "1px");
    await page.getByRole("button", { name: "Restart terminal" }).click();
    await visiblePanes(page).getByText(/welcome:/).first().waitFor();
    await page.keyboard.type("x");
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_write" && c.args.sessionId === "pty-4" && c.args.data === "x"));
    assert.deepEqual(await sessions.allInnerTexts(), ["zsh", "zsh"]);
    assert.equal(await sessions.nth(1).getAttribute("aria-pressed"), "true");
    const survivor = await sessions.nth(1).getAttribute("aria-controls");
    await sessions.first().click({ button: "middle" });
    assert.equal(await sidebar.count(), 0);
    assert.equal(await visiblePanes(page).getAttribute("id"), survivor);
    assert.deepEqual(await page.evaluate(() => window.__terminalTest.calls.filter(c => c.cmd === "terminal_kill").map(c => c.args.sessionId)), ["pty-3", "pty-1"]);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("browser terminal sidebar retains separate output and selection across minimize and workspace switches", async () => {
  const { context, page, webSessions, webCalls, pageErrors } = await setupDesktopPage({ tauriMode: false });
  try {
    const toggle = page.getByTestId("composer-terminal-toggle");
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    await page.getByRole("button", { name: "New terminal" }).click();
    const panel = visiblePanes(page);
    await panel.locator(".xterm").waitFor();
    webSessions.get("web-pty-1").chunks.push(Buffer.from("FIRST_ONLY\r\n").toString("base64"));
    webSessions.get("web-pty-2").chunks.push(Buffer.from("SECOND_ONLY\r\n").toString("base64"));
    await panel.getByText("SECOND_ONLY", { exact: false }).first().waitFor();
    assert.doesNotMatch(await panel.innerText(), /FIRST_ONLY/);
    await page.getByTestId("workspace-terminal-card").getByRole("button", { name: "Minimize terminal" }).click();
    await toggle.click();
    assert.equal(await sessionSidebar(page).getByRole("button", { name: "bash", exact: true }).nth(1).getAttribute("aria-pressed"), "true");
    await page.locator("button.project-workspace-item", { hasText: "workspace-beta" }).click();
    await sessionSidebar(page).waitFor({ state: "hidden" });
    await openComposerTerminal(page);
    await panel.getByText(/welcome:/).first().waitFor();
    assert.equal(await sessionSidebar(page).count(), 0);
    await page.locator("button.project-workspace-item", { hasText: "workspace-alpha" }).click();
    await panel.getByText(/SECOND_ONLY/).first().waitFor();
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/terminal_kill")),
      page.getByRole("button", { name: "Close terminal", exact: true }).click(),
    ]);
    await panel.getByText(/FIRST_ONLY/).first().waitFor();
    assert.doesNotMatch(await panel.innerText(), /SECOND_ONLY/);
    assert.deepEqual(webCalls.filter(c => c.command === "terminal_kill").map(c => c.body.sessionId), ["web-pty-2"]);
    assert.deepEqual(webCalls.filter(c => c.command === "terminal_create").map(c => c.body.workspacePath), [repoA, repoA, repoB]);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("terminal sidebar divider resizes live down to selectable session icons", async () => {
  const { context, page, pageErrors } = await setupDesktopPage();
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    const divider = page.getByRole("separator", { name: "Resize terminal sidebar" });
    assert.equal(await divider.count(), 0);
    await page.getByRole("button", { name: "New terminal" }).click();
    const sidebar = sessionSidebar(page);
    const sessions = sidebar.getByRole("button", { name: "zsh", exact: true });
    await sessions.nth(1).waitFor();
    const centerX = async locator => {
      const box = await locator.boundingBox();
      return box.x + box.width / 2;
    };
    const addIcon = page.getByRole("button", { name: "New terminal", exact: true }).locator("svg");
    const addX = await centerX(addIcon);
    const start = await sidebar.boundingBox();
    const pane = visiblePanes(page);
    const paneWidth = (await pane.boundingBox()).width;
    const handle = await divider.boundingBox();
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 36, y, { steps: 4 });
    assert.ok(Math.abs((await sidebar.boundingBox()).width - (start.width - 36)) <= 1);
    assert.ok(Math.abs((await pane.boundingBox()).width - (paneWidth + 36)) <= 1);
    await page.mouse.move(start.x + start.width - 2, y, { steps: 5 });
    await page.mouse.up();
    const min = Number(await divider.getAttribute("aria-valuemin"));
    assert.equal((await sidebar.boundingBox()).width, min);
    await sessions.first().hover();
    assert.deepEqual(await sessions.allInnerTexts(), ["", ""]);
    assert.equal(await sidebar.locator("svg:visible").count(), 2, "one icon per session, even on hover");
    assert.equal(await centerX(addIcon), addX, "resizing must not move the add button");
    for (const icon of await sessions.locator("svg").all()) {
      assert.ok(Math.abs(await centerX(icon) - addX) <= 0.5, "minimum-width session icons align with the add button");
    }
    await sessions.first().click();
    assert.equal(await sessions.first().getAttribute("aria-pressed"), "true");
    await page.keyboard.type("x");
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_write" && c.args.sessionId === "pty-1" && c.args.data === "x"));
    await divider.press("End");
    assert.equal((await sidebar.boundingBox()).width, Number(await divider.getAttribute("aria-valuemax")));
    assert.ok((await pane.boundingBox()).width >= 160, "a wide sidebar must leave space for the shell");
    await divider.dblclick();
    assert.equal((await sidebar.boundingBox()).width, start.width);
    assert.deepEqual(await sessions.allInnerTexts(), ["zsh", "zsh"]);
    await sessions.first().focus();
    await sidebar.getByRole("button", { name: "Split terminal" }).waitFor();
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("terminal sidebar splits the targeted shell side by side and deletes only the targeted pane", async () => {
  const { context, page, pageErrors } = await setupDesktopPage();
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    const add = page.getByRole("button", { name: "New terminal" });
    const title = await page.locator(".workspace-terminal-title-group").boundingBox();
    assert.ok((await add.boundingBox()).x > title.x + title.width);
    await add.click();
    const sidebar = sessionSidebar(page);
    const rows = sidebar.locator(".workspace-terminal-row");
    const panes = visiblePanes(page);
    await rows.nth(1).getByRole("button", { name: "zsh", exact: true }).waitFor();
    assert.equal(await rows.first().getByRole("button", { name: "Split terminal" }).isVisible(), false);
    await page.evaluate(() => { window.__terminalTest.holdStarts = true; });
    await rows.first().hover(); // Split the background shell, not the current one.
    await rows.first().getByRole("button", { name: "Split terminal" }).click();
    await page.waitForFunction(() => window.__terminalTest.pendingStarts.has("pty-3"));
    assert.equal(await panes.count(), 2);
    assert.equal(await panes.nth(1).innerText(), "");
    const left = await panes.first().boundingBox(), right = await panes.nth(1).boundingBox();
    assert.ok(left.x + left.width <= right.x + 1 && right.x + right.width <= (await sidebar.boundingBox()).x + 1);
    await panes.first().locator(".xterm").click();
    await page.evaluate(() => window.__terminalTest.pendingStarts.get("pty-3").resolve());
    await panes.nth(1).locator(".xterm").waitFor();
    await page.keyboard.type("a");
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_write" && c.args.sessionId === "pty-1" && c.args.data === "a"));
    await panes.nth(1).locator(".xterm").click();
    await page.keyboard.type("b");
    await page.waitForFunction(() => window.__terminalTest.calls.some(c => c.cmd === "terminal_write" && c.args.sessionId === "pty-3" && c.args.data === "b"));
    await rows.nth(2).getByRole("button", { name: "zsh" }).click();
    assert.equal(await panes.count(), 1);
    await rows.nth(1).getByRole("button", { name: "zsh" }).click();
    assert.equal(await panes.count(), 2);
    await rows.nth(1).getByRole("button", { name: "zsh" }).focus(); // Keyboard access reveals actions too.
    await rows.nth(1).getByRole("button", { name: "Delete terminal" }).click();
    assert.equal(await panes.count(), 1);
    assert.equal(await rows.first().getByRole("button", { name: "zsh" }).getAttribute("aria-pressed"), "true");
    assert.deepEqual(await page.evaluate(() => window.__terminalTest.calls.filter(c => c.cmd === "terminal_kill").map(c => c.args.sessionId)), ["pty-3"]);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("Windows startup cursor query arriving before create reply gets an xterm response", async () => {
  const { context, page } = await setupDesktopPage({ platform: "windows", earlyCursorQuery: true });
  try {
    await openComposerTerminal(page);
    await page.waitForFunction(() => window.__terminalTest.calls.some(c =>
      c.cmd === "terminal_write" && /\x1b\[\d+;\d+R/.test(c.args.data)));
  } finally { await context.close(); }
});

for (const platform of ["macos", "windows"]) {
  test(`${platform} desktop terminal docks under composer, persists across conversations, scopes per workspace, minimizes, maximizes to workbench bounds, and kills on close`, async () => {
    const { context, page, pageErrors } = await setupDesktopPage({ platform, tauriMode: true });
    try {
      const leftButtons = page.locator(".landing-composer .prompt-box-left-actions").getByRole("button");
      await leftButtons.first().waitFor();
      assert.equal(await leftButtons.count(), 1);
      const composerBefore = await page.locator(".landing-composer .prompt-box-container").boundingBox();
      await openComposerTerminal(page);
      assert.equal(await leftButtons.nth(1).getAttribute("data-testid"), "composer-terminal-toggle");

      const dock = page.locator('[data-testid="workspace-terminal-dock"]');
      const card = page.locator('[data-testid="workspace-terminal-card"]');
      await card.waitFor({ state: "visible" });
      await page.locator(".workspace-terminal-xterm .xterm").waitFor({ state: "visible" });
      // Verify streamed PTY output arrived and rendered in xterm, and typing forwards to terminal_write.
      await waitForTerminalText(page, `welcome:${repoA}`);
      await page.locator(".workspace-terminal-xterm").click();
      await page.keyboard.type("ls");
      await page.waitForFunction(() =>
        window.__terminalTest.calls.some((c) => c.cmd === "terminal_write" && c.args.sessionId === "pty-1"),
      );

      const composerAfter = await page.locator(".landing-composer .prompt-box-container").boundingBox();
      const cardBox = await card.boundingBox();
      assert.ok(composerAfter.y + composerAfter.height < composerBefore.y + composerBefore.height - 100,
        "docked terminal must push the composer upward");
      assert.ok(cardBox.y >= composerAfter.y + composerAfter.height - 2,
        "terminal card must sit below the composer");

      // The terminal and workbench rely on the shell's shared corner clip.
      const cardRadius = await card.evaluate((el) => getComputedStyle(el).borderRadius);
      assert.equal(cardRadius, "0px");
      const dividerStyle = () => card.evaluate(el => getComputedStyle(el).borderTopStyle);
      assert.equal(await dividerStyle(), "solid", "the docked terminal has a straight top divider");
      const rowsFont = await page.locator(".workspace-terminal-xterm .xterm-rows").evaluate((el) => getComputedStyle(el).fontFamily);
      if (platform === "macos") {
        assert.match(rowsFont, /^"?PiTermBlocks"?\b/, `macOS terminal must prepend PiTermBlocks for block-element alignment, got: ${rowsFont}`);
      } else {
        assert.doesNotMatch(rowsFont, /PiTermBlocks/, `non-macOS terminal must keep native font stack, got: ${rowsFont}`);
      }

      // 3. Switching conversations keeps the exact same terminal open without recreating or killing it.
      await page.locator(`[data-run-id="${runA1.runId}"]`).click();
      await page.locator(".workbench").waitFor({ state: "visible" });
      assert.equal(await dock.isVisible(), true, "terminal must stay open when entering Conversation 1");
      assert.equal(await dock.getAttribute("data-terminal-mode"), "open");

      const workbenchBox = await page.locator(".workbench").boundingBox();
      const workbenchRadius = await page.locator(".workbench").evaluate((el) => getComputedStyle(el).borderRadius);
      assert.equal(cardRadius, workbenchRadius, "terminal corner radius must match workbench");

      // The resize handle shares the sidebar divider's stacking context.
      const sidebarAboveTerminal = () => card.evaluate(el => {
        const { left, top, height } = el.getBoundingClientRect();
        return document.elementFromPoint(left + 2, top + height / 2)?.matches(".sidebar-resizer");
      });
      assert.ok(await sidebarAboveTerminal(), "the dock must not cover the sidebar edge");
      const wbCardBox = await card.boundingBox();
      assert.ok(Math.abs(wbCardBox.x - workbenchBox.x) <= 1, "terminal left edge aligns with workbench");
      assert.ok(Math.abs(wbCardBox.width - workbenchBox.width) <= 1, "terminal width aligns with workbench");
      assert.ok(Math.abs(wbCardBox.y - (workbenchBox.y + workbenchBox.height)) < 1,
        "the terminal meets the workbench without an outer gap");
      assert.equal(wbCardBox.y + wbCardBox.height, page.viewportSize().height, "the terminal meets the bottom of the window");

      // Switch to Conversation 2: terminal stays open with the same single PTY session.
      await page.locator(`[data-run-id="${runA2.runId}"]`).click();
      await page.waitForTimeout(100);
      assert.equal(await dock.isVisible(), true, "terminal must stay open when switching conversations");
      const callsAfterConvSwitch = await page.evaluate(() => window.__terminalTest.calls);
      assert.equal(callsAfterConvSwitch.filter((c) => c.cmd === "terminal_create").length, 1);
      assert.equal(callsAfterConvSwitch.filter((c) => c.cmd === "terminal_kill").length, 0);

      // 4. Green maximize button expands the terminal to the exact workbench bounds.
      // First measure full-height workbench bounds when terminal is minimized vs maximized.
      await page.locator('[data-terminal-action="minimize"]').click();
      assert.equal(await dock.isVisible(), false, "yellow minimize button must hide the terminal card");
      const callsAfterMin = await page.evaluate(() => window.__terminalTest.calls);
      assert.equal(callsAfterMin.filter((c) => c.cmd === "terminal_kill").length, 0,
        "minimize must NOT kill the terminal PTY");
      assert.equal(await page.locator(".prompt-box-terminal-dot").count(), 1,
        "minimized terminal retains active session dot on composer button");

      // The terminal shares the transparent macOS titlebar rather than stacking below it.
      const fullWorkbenchBox = await page.locator(".workbench").boundingBox();

      // Restore via composer terminal button -> still same single PTY session.
      await page.getByTestId("composer-terminal-toggle").click();
      await dock.waitFor({ state: "visible" });
      assert.equal(
        (await page.evaluate(() => window.__terminalTest.calls)).filter((c) => c.cmd === "terminal_create").length,
        1,
      );

      const header = card.locator(".workspace-terminal-header");
      const dockedHeaderHeight = (await header.boundingBox()).height;
      // Maximizing should fill the entire workbench.
      await page.locator('[data-terminal-action="maximize"]').click();
      assert.equal(await dock.getAttribute("data-terminal-mode"), "maximized");
      assert.equal(await dividerStyle(), "none", "no divider in maximized mode");
      assert.ok(await sidebarAboveTerminal(), "the maximized terminal must not cover the sidebar edge");
      const maxCardBox = await card.boundingBox();
      assert.ok(Math.abs(maxCardBox.x - fullWorkbenchBox.x) <= 1, `max x (${maxCardBox.x}) matches workbench x (${fullWorkbenchBox.x})`);
      assert.ok(Math.abs(maxCardBox.y - fullWorkbenchBox.y) <= 1, `max y (${maxCardBox.y}) matches workbench y (${fullWorkbenchBox.y})`);
      assert.ok(Math.abs(maxCardBox.width - fullWorkbenchBox.width) <= 1, `max width (${maxCardBox.width}) matches workbench width (${fullWorkbenchBox.width})`);
      assert.ok(Math.abs(maxCardBox.height - fullWorkbenchBox.height) <= 1, `max height (${maxCardBox.height}) matches workbench height (${fullWorkbenchBox.height})`);
      assert.equal(await card.evaluate((el) => getComputedStyle(el).borderRadius), workbenchRadius);

      assert.equal((await header.boundingBox()).height, dockedHeaderHeight, "maximizing keeps a single compact toolbar");

      // Click green button again -> restores docked height.
      await page.locator('[data-terminal-action="maximize"]').click();
      assert.equal(await dock.getAttribute("data-terminal-mode"), "open");
      assert.equal(await dividerStyle(), "solid", "restoring the terminal restores the divider");

      // 5. Switching workspace hides workspace-alpha's terminal and scopes a separate terminal to workspace-beta.
      await page.locator("button.project-workspace-item", { hasText: "workspace-beta" }).click();
      await page.waitForTimeout(100);
      assert.equal(await page.locator('[data-testid="workspace-terminal-dock"]').count(), 0,
        "workspace-beta should not display workspace-alpha's terminal");
      assert.equal(
        (await page.evaluate(() => window.__terminalTest.calls)).filter((c) => c.cmd === "terminal_kill").length,
        0,
        "switching workspaces keeps workspace-alpha's terminal alive for when returning",
      );

      // Open workspace-beta's own terminal.
      await openComposerTerminal(page);
      await page.locator('[data-testid="workspace-terminal-card"]').waitFor({ state: "visible" });
      const callsAfterBeta = await page.evaluate(() => window.__terminalTest.calls);
      const creates = callsAfterBeta.filter((c) => c.cmd === "terminal_create");
      assert.equal(creates.length, 2);
      assert.equal(creates[0].args.workspacePath, repoA);
      assert.equal(creates[1].args.workspacePath, repoB);

      // Red close button kills workspace-beta's terminal PTY and removes its card.
      await page.locator('[data-testid="workspace-terminal-card"] [data-terminal-action="close"]').click();
      assert.equal(await page.locator('[data-testid="workspace-terminal-dock"]').count(), 0);
      const callsAfterKillBeta = await page.evaluate(() => window.__terminalTest.calls);
      const kills = callsAfterKillBeta.filter((c) => c.cmd === "terminal_kill");
      assert.equal(kills.length, 1);
      assert.equal(kills[0].args.sessionId, "pty-2");

      // Switching back to workspace-alpha restores workspace-alpha's terminal immediately without spawning a 3rd PTY.
      await page.locator("button.project-workspace-item", { hasText: "workspace-alpha" }).click();
      await page.locator('[data-testid="workspace-terminal-card"]').waitFor({ state: "visible" });
      const callsAfterReturn = await page.evaluate(() => window.__terminalTest.calls);
      assert.equal(callsAfterReturn.filter((c) => c.cmd === "terminal_create").length, 2);

      // Red close kills workspace-alpha's terminal too.
      await page.locator('[data-testid="workspace-terminal-card"] [data-terminal-action="close"]').click();
      assert.equal(await page.locator('[data-testid="workspace-terminal-dock"]').count(), 0);
      const finalKills = (await page.evaluate(() => window.__terminalTest.calls)).filter((c) => c.cmd === "terminal_kill");
      assert.equal(finalKills.length, 2);
      assert.equal(finalKills[1].args.sessionId, "pty-1");

      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });
}

for (const tauriMode of [true, false]) {
  test(`${tauriMode ? 'Windows desktop' : 'macOS browser with a Windows host'} retains ConPTY history across viewport repaint`, async () => {
    const { context, page, webCalls, webSessions, pageErrors } = await setupDesktopPage({
      platform: tauriMode ? 'windows' : 'macos', tauriMode, ptyBackend: 'conpty',
    });
    try {
      await openComposerTerminal(page);
      await waitForTerminalText(page, "welcome:");
      await page.locator('.workspace-terminal-xterm').click();
      await page.keyboard.press('Shift+PageUp');
      assert.match((await readTerminalLines(page))[0] ?? "", /welcome:/,
        'a fresh terminal must not have blank rows above the startup prompt');
      const lastRows = async () => tauriMode
        ? page.evaluate(() => window.__terminalTest.calls.filter(c => c.cmd === 'terminal_resize').at(-1)?.args.rows)
        : webCalls.filter(c => c.command === 'terminal_resize').at(-1)?.body.rows;
      const emit = async text => {
        const data = Buffer.from(text).toString('base64');
        if (tauriMode) await page.evaluate(data => window.__terminalTest.emit('pi-n://terminal-output', { sessionId: 'pty-1', data }), data);
        else webSessions.get('web-pty-1').chunks.push(data);
      };
      const maximize = page.locator('[data-terminal-action="maximize"]');
      await maximize.click();
      await page.waitForTimeout(100);
      const bigRows = await lastRows();
      assert.ok(bigRows > 20);
      const lines = Array.from({ length: bigRows }, (_,i) => `WINDOWS_HISTORY_${i}`);
      await emit('\x1b[2J\x1b[H' + lines.join('\r\n'));
      await waitForTerminalText(page, lines.at(-1));
      await maximize.click();
      await page.waitForTimeout(100);
      const smallRows = await lastRows();
      assert.ok(smallRows < bigRows);
      await maximize.click();
      await page.waitForTimeout(100);
      // ConPTY keeps rows already sent to scrollback there and redraws its
      // smaller viewport at the top, leaving new rows below it empty.
      const visible = lines.slice(-smallRows);
      await emit('\x1b[H' + visible.join('\r\n') + '\x1b[J');
      await page.waitForFunction(
        (first) => {
          const host = document.querySelector(".workspace-terminal-xterm");
          const rows = host?.__readXtermViewportLines?.();
          const line = rows ? rows[0] : document.querySelector(".xterm-rows > div")?.textContent;
          return line?.trim() === first;
        },
        visible[0],
        { timeout: 3000 },
      );
      await page.locator('.workspace-terminal-xterm').click();
      await page.keyboard.press('Shift+PageUp');
      await waitForTerminalText(page, "WINDOWS_HISTORY_0", { timeout: 3000 });
      await page.locator('[data-terminal-action="close"]').click();
      assert.deepEqual(pageErrors, []);
    } finally { await context.close(); }
  });
}

test("terminal transitions keep the screen stable and fit the PTY only after settling", async () => {
  const { context, page, pageErrors } = await setupDesktopPage({ reducedMotion: "no-preference" });
  try {
    await openComposerTerminal(page);
    await waitForTerminalText(page, "welcome:");
    await page.waitForTimeout(360);

    const sample = (action) => page.evaluate(async (action) => {
      const card = document.querySelector('[data-testid="workspace-terminal-card"]');
      const host = card.querySelector('.workspace-terminal-xterm');
      const surface = card.querySelector('.xterm');
      const calls = window.__terminalTest.calls;
      const before = calls.filter(c => c.cmd === 'terminal_resize').length;
      const frames = [];
      card.querySelector(`[data-terminal-action="${action}"]`).click();
      await new Promise(resolve => {
        const start = performance.now();
        const frame = () => {
          frames.push({ height: card.getBoundingClientRect().height, screen: surface.querySelector('.xterm-screen').getBoundingClientRect().height });
          if (performance.now() - start < 400) requestAnimationFrame(frame);
          else resolve();
        };
        requestAnimationFrame(frame);
      });
      const rows = host?.__readXtermViewportLines?.();
      return { frames, resizes: calls.filter(c => c.cmd === 'terminal_resize').length - before,
        sameSurface: card.querySelector('.xterm') === surface,
        text: rows ? rows.join('\n') : surface.textContent };
    }, action);

    for (const direction of [1, -1]) {
      const result = await sample('maximize');
      assert.ok(result.resizes >= 1, 'the PTY must receive the settled grid size');
      assert.ok(result.resizes <= 2, `mode change must not resize/reflow the PTY every frame (${result.resizes} resizes)`);
      assert.ok(new Set(result.frames.map(frame => frame.screen)).size <= 2, 'the screen grid stays fixed until the card settles');
      assert.ok(result.sameSurface, 'mode changes preserve the terminal surface');
      assert.match(result.text, /welcome:/);
      assert.ok(result.frames.some((frame, i, frames) => i && Math.abs(frame.height - frames[i - 1].height) > 1), 'mode changes animate through intermediate sizes');
      for (let i = 1; i < result.frames.length; i++) {
        assert.ok(direction * (result.frames[i].height - result.frames[i - 1].height) >= -1,
          'the card must move continuously toward its target without a last-frame jump');
      }
    }
    const minimized = await sample('minimize');
    for (let i = 1; i < minimized.frames.length; i++) {
      assert.ok(minimized.frames[i].height <= minimized.frames[i - 1].height + 1,
        'minimize must not flash back to its expanded height at completion');
    }
    await page.locator('[data-testid="composer-terminal-toggle"]').click();
    await page.waitForTimeout(300);
    await page.locator('[data-terminal-action="maximize"]').click();
    await page.waitForTimeout(300);
    // Reverse the fade before it finishes. A normal Playwright click would
    // wait for layout stability and miss this interrupted transition.
    const reversed = await page.evaluate(async () => {
      const card = document.querySelector('[data-testid="workspace-terminal-card"]');
      const toggle = document.querySelector('[data-testid="composer-terminal-toggle"]');
      card.querySelector('[data-terminal-action="minimize"]').click();
      await new Promise(resolve => setTimeout(resolve, 70));
      const before = card.getBoundingClientRect().height;
      toggle.click();
      await new Promise(resolve => requestAnimationFrame(resolve));
      const animations = card.getAnimations();
      for (const animation of animations) { animation.pause(); animation.currentTime = 0; }
      const after = card.getBoundingClientRect().height;
      for (const animation of animations) animation.play();
      return { before, after };
    });
    assert.ok(Math.abs(reversed.before - reversed.after) <= 1,
      'restoring during a maximized minimize must continue from the visible window');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('[data-testid="workspace-terminal-dock"]').getAttribute('data-terminal-mode'), 'open');
    assert.equal((await page.evaluate(() => window.__terminalTest.calls)).filter(c => c.cmd === 'terminal_create').length, 1);
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

test("macOS maximized terminal shares the drag strip and clears native controls with the sidebar collapsed", async () => {
  const { context, page } = await setupDesktopPage();
  try {
    await openComposerTerminal(page);
    const maximize = page.locator('[data-terminal-action="maximize"]');
    await maximize.click();
    const header = page.locator(".workspace-terminal-header");
    assert.equal(await header.getAttribute("data-tauri-drag-region"), "deep", "drag from the title, icons and gaps");
    const isDragRegion = (x, y) => page.evaluate(([x, y]) =>
      !!document.elementFromPoint(x, y)?.closest("[data-tauri-drag-region]"), [x, y]);
    const add = page.locator(".workspace-terminal-add");
    await add.click({ trial: true, position: { x: 12, y: 1 } });
    for (const y of [2, 21, 40]) {
      assert.equal(await isDragRegion(640, y), true, "the entire toolbar height is draggable");
    }
    assert.equal(await isDragRegion(640, 50), false, "terminal output stays selectable");
    assert.equal(await isDragRegion(120, 24), true, "the sidebar keeps its full drag strip");

    await page.setViewportSize({ width: 640, height: 840 });
    await page.locator(".sidebar.is-collapsed").waitFor({ state: "attached" });
    const close = page.locator('[data-terminal-action="close"]');
    const nativeWidth = await page.locator(".desktop-titlebar").evaluate(el => parseFloat(getComputedStyle(el, "::before").width));
    assert.ok((await close.boundingBox()).x >= nativeWidth, "terminal lights stay beside the native ones");
    await close.click({ trial: true });

    // Tauri handles native window zoom on the second press/release at document level.
    await page.evaluate(() => {
      window.nativeZoomEvents = [];
      for (const type of ["mousedown", "mouseup"]) {
        document.addEventListener(type, event => {
          if (event.detail === 2) window.nativeZoomEvents.push(type);
        });
      }
    });
    await header.locator(".workspace-terminal-title-name").dblclick();
    assert.deepEqual(await page.evaluate(() => window.nativeZoomEvents), [], "double-click only restores the terminal");
    assert.equal(await page.getByTestId("workspace-terminal-dock").getAttribute("data-terminal-mode"), "open");
    assert.equal(await header.getAttribute("data-tauri-drag-region"), null, "a docked terminal cannot move the window");
    assert.equal(await isDragRegion(320, 24), true, "restoring releases the drag strip");
  } finally { await context.close(); }
});

test("desktop terminal animates open, maximize, restore, minimize, and close with macOS traffic-light glyphs", async () => {
  const { context, page, pageErrors } = await setupDesktopPage({
    platform: "macos",
    tauriMode: true,
    reducedMotion: "no-preference",
  });
  try {
    // 1. Open plays a live Web Animation on the dock and settles cleanly.
    // Freeze the opening dock animation at its final frame before it can finish
    // while lazy terminal chunks load under heavy CPU.
    await page.evaluate(() => {
      const orig = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const anim = orig.apply(this, args);
        if (this.dataset?.testid === "workspace-terminal-dock") {
          Element.prototype.animate = orig;
          anim.pause();
          anim.currentTime = anim.effect.getComputedTiming().endTime;
        }
        return anim;
      };
    });
    await openComposerTerminal(page);
    const dock = page.locator('[data-testid="workspace-terminal-dock"]');
    const card = page.locator('[data-testid="workspace-terminal-card"]');
    await card.waitFor({ state: "visible" });
    const dividerClip = await dock.evaluate(el => {
      const [opening] = el.getAnimations();
      if (!opening) return null;
      const { left, top } = el.getBoundingClientRect();
      return { x: Math.floor(left), y: Math.floor(top), width: 24, height: 4 };
    });
    assert.ok(dividerClip, "opening terminal must run a live animation");
    const animatingDivider = await page.screenshot({ clip: dividerClip });
    await dock.evaluate(el => el.getAnimations()[0].finish());
    await page.waitForFunction(() => !document.querySelector('[data-testid="workspace-terminal-dock"]').getAnimations().length);
    const settledDivider = await page.screenshot({ clip: dividerClip });
    assert.ok(animatingDivider.equals(settledDivider), "the divider must not pop in after the terminal opens");

    // macOS places the triangles along the top-left to bottom-right diagonal.
    const glyphDiagonal = glyph => card
      .locator(`[data-terminal-action="maximize"] [data-traffic-glyph="${glyph}"] path`)
      .evaluateAll(paths => paths.map(path =>
        [3.5, 5, 7, 8.5].filter(n => path.isPointInFill(new DOMPoint(n, n)))
      ));
    assert.deepEqual(await glyphDiagonal("expand"), [[3.5, 5], [7, 8.5]], "expand reaches the outer corners");

    // 2. Maximize plays a live height animation on the card and switches glyph to restore.
    await card.locator('[data-terminal-action="maximize"]').click();
    const maxAnimCount = await card.evaluate((el) => el.getAnimations().length);
    assert.ok(maxAnimCount > 0, "maximizing terminal must run a live animation");
    assert.deepEqual(await glyphDiagonal("restore"), [[5], [7]], "restore points toward the center");
    await page.waitForTimeout(360);

    // 3. Restore plays a live height animation back down to docked height.
    await card.locator('[data-terminal-action="maximize"]').click();
    const restoreAnimCount = await card.evaluate((el) => el.getAnimations().length);
    assert.ok(restoreAnimCount > 0, "restoring terminal must run a live animation");
    await page.waitForTimeout(360);

    // 4. Minimize plays a live collapse animation and then hides without killing PTY.
    await card.locator('[data-terminal-action="minimize"]').click();
    const minAnimCount = await dock.evaluate((el) => el.getAnimations().length);
    assert.ok(minAnimCount > 0, "minimizing terminal must run a live animation");
    await page.waitForTimeout(320);
    assert.equal(await dock.isVisible(), false, "dock hides once minimize animation finishes");
    assert.equal(
      (await page.evaluate(() => window.__terminalTest.calls)).filter((c) => c.cmd === "terminal_kill").length,
      0,
    );

    // Restore again, then red close kills PTY immediately and animates out before unmount.
    await openComposerTerminal(page);
    await card.waitFor({ state: "visible" });
    await page.waitForTimeout(340);

    await card.locator('[data-terminal-action="close"]').click();
    // PTY kill fires immediately before the exit animation even completes.
    const killsDuringExit = (await page.evaluate(() => window.__terminalTest.calls)).filter((c) => c.cmd === "terminal_kill");
    assert.equal(killsDuringExit.length, 1);
    const closeAnimCount = await dock.evaluate((el) => el.getAnimations().length);
    assert.ok(closeAnimCount > 0, "closing terminal must run a live exit animation");
    await page.waitForTimeout(340);
    assert.equal(await page.locator('[data-testid="workspace-terminal-dock"]').count(), 0,
      "dock unmounts cleanly after close animation finishes");

    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
