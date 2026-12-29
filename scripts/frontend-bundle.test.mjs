import { homeFixture, runFixture } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { build, createServer, preview } from "vite";

let directory, server, browser, chunks, origin;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "pi-n-frontend-bundle-"));
  chunks = new Map();
  await build({
    logLevel: "error",
    build: { outDir: directory, emptyOutDir: true, reportCompressedSize: false },
    // Vite still rewrites preload dependencies during generateBundle. Inspect the emitted chunks.
    plugins: [{ name: "bundle-regression-metadata", writeBundle(_options, bundle) {
      for (const item of Object.values(bundle)) if (item.type === "chunk") chunks.set(item.fileName, {
        fileName: item.fileName, size: Buffer.byteLength(item.code), isEntry: item.isEntry,
        imports: item.imports, dynamicImports: item.dynamicImports, modules: Object.keys(item.modules),
      });
    } }],
  });
  server = await preview({ logLevel: "error", build: { outDir: directory },
    preview: { host: "127.0.0.1", port: 0, strictPort: false, open: false } });
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.httpServer ? server.httpServer.close(resolve) : resolve());
  if (directory) await rm(directory, { recursive: true, force: true });
});

function workbenchChunk() {
  const chunk = [...chunks.values()].find(item => item.modules.some(id => id.replaceAll("\\", "/").endsWith("/src/components/views/AppGraphWorkbench.tsx")));
  assert.ok(chunk, "the workbench has its own emitted chunk");
  return chunk;
}

function staticClosure(entry) {
  const found = new Set();
  const visit = item => {
    if (!item || found.has(item.fileName)) return;
    found.add(item.fileName);
    for (const name of item.imports) visit(chunks.get(name));
  };
  visit(entry);
  return found;
}

test("production entry keeps the graph and Markdown engines out of the initial JS", () => {
  const entry = [...chunks.values()].find(item => item.isEntry);
  assert.ok(entry);
  const startup = staticClosure(entry);
  const workbench = workbenchChunk();
  assert.ok(!startup.has(workbench.fileName), "the workbench is not eagerly imported");
  assert.ok([...chunks.values()].some(item => startup.has(item.fileName) && item.dynamicImports.includes(workbench.fileName)),
    "the workbench is reachable through a dynamic import");
  for (const name of startup) {
    const modules = chunks.get(name).modules.map(id => id.replaceAll("\\", "/"));
    assert.ok(!modules.some(id => id.includes("/node_modules/@xterm/") ||
      (!/\.css(?:\?|$)/.test(id) && /\/node_modules\/(?:@xyflow\/|katex\/|marked\/)/.test(id))),
      `${name} must not eagerly import the graph, terminal or Markdown engines`);
    const deferred = /\/src\/(?:hooks\/useGraphElements|lib\/(?:graphLayout|pendingSteers)|services\/(?:transcriptParser|codeModeGroups|ambientHook|plannerSteers|sessionTui)|utils\/imageCompress|components\/ambient-hook\/AmbientHookDialog|components\/modals\/(?:ImagePreviewModal|useImagePreviewZoom)|components\/ui\/SessionTui|components\/terminal\/(?:WorkspaceTerminalHost|XtermSurface))\.tsx?$/;
    for (const id of modules) assert.doesNotMatch(id, deferred, `${name} should defer ${id} until the feature is used`);
  }
  for (const name of startup) assert.doesNotMatch(name, /\/i18n-en-/);
  for (const name of staticClosure(workbench)) {
    const modules = chunks.get(name).modules.map(id => id.replaceAll("\\", "/"));
    assert.ok(!modules.some(id => !/\.css(?:\?|$)/.test(id) && /\/node_modules\/(?:@xyflow|katex)\//.test(id)), name);
  }
  for (const chunk of chunks.values()) {
    if (!/(?:Modal|UpgradeNotice|WorkspaceTerminalHost|XtermSurface|SessionTui|xterm)-[\w-]+\.js$/.test(chunk.fileName)) continue;
    for (const dependency of chunk.imports) assert.ok(startup.has(dependency),
      `${chunk.fileName} cannot retry a cached failure of static dependency ${dependency}`);
  }
  for (const item of chunks.values()) assert.ok(item.size < 500_000,
    `${item.fileName} is ${(item.size / 1000).toFixed(1)} kB, exceeding the default Vite warning limit`);
});

async function setupPage({ planType = "graph", running = false, twoRuns = false, twoProjects = false,
  language = "en", extraRuns = 0, math = false } = {}) {
  const repository = "/mock/lazy-project";
  const config = { repository, model: "test/model", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const graph = { nodes: [{ id: "task", task: "Task" }], edges: [] };
  const lazyRun = runId => runFixture(runId, 1, running
    ? { live: true, active: true, activity: ["nodeRunning"] } : {});
  const snapshot = { ...lazyRun("lazy-run"), config, planType, phase: running ? "running" : "completed", ...(planType === "graph" && { approved: true }), paused: false,
    originalGoal: "Load a conversation", graph, nodes: { task: { status: running ? "running" : "completed" } }, plan: null, executions: [], events: [], base: "", feedbackCounts: {} };
  const snapshots = { [snapshot.runId]: snapshot, ...(twoRuns ? {
    "other-run": { ...snapshot, ...lazyRun("other-run"), originalGoal: "Other conversation", graph },
  } : {}) };
  for (let i = 1; i <= extraRuns; i++) snapshots[`extra-${i}`] = { ...snapshot, ...lazyRun(`extra-${i}`), title: `Conversation ${i}` };
  if (math) {
    const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Answer: $x^2$" }] } }) + "\n";
    snapshots["other-run"].executions = [{ id: "math", node: "task", status: "completed", output, outputBytes: Buffer.byteLength(output),
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s", worktree: "/mock", before: "", after: "" }];
  }
  const empty = homeFixture();

  const repositoryInfo = { path: repository, name: "Project", branch: "main", head: "", clean: true };
  const context = await browser.newContext({ viewport: { width: 1280, height: 768 }, reducedMotion: "no-preference" });
  const projects = [{ id: repository, path: repository, name: "Project", lastOpened: 1 }];
  if (twoProjects) projects.push({ id: "/mock/other", path: "/mock/other", name: "Other", lastOpened: 0 });
  await context.addInitScript(({ projects, language }) => {
    localStorage.setItem("pi_n_language_v1", language);
    localStorage.setItem("pi_n_projects", JSON.stringify(projects));
  }, { projects, language });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": case "save_config": result = { config, snapshot: body.runId ? snapshots[body.runId] : empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, Object.values(snapshots)); break;
      case "load_run": case "history": case "snapshot": result = snapshots[body.runId] ?? empty; break;
      case "snapshot_if_changed": result = { version: "1", snapshot: snapshots[body.runId] ?? null }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "detect_repository": result = repositoryInfo; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [], models: [], warning: null }; break;
      case "pi_extensions": result = { globalDirectory: "/mock/extensions", extensions: [] }; break;
      default: result = null;
    }
    try { await route.fulfill({ json: { result } }); } catch { /* Navigation can cancel a request. */ }
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  return { context, page, errors };
}

async function setupComposerPicker(t) {
  const emitted = [...chunks.values()];
  const startup = staticClosure(emitted.find(item => item.isEntry));
  const menus = emitted.filter(item => item.modules.some(id =>
    id.replaceAll("\\", "/").endsWith("/src/components/ui/ComposerModelMenu.tsx")));
  assert.equal(menus.length, 1, "the production build must include the real model menu exactly once");
  const [chunk] = menus;
  assert.ok(!startup.has(chunk.fileName), "the model menu body must stay out of initial JS");
  assert.ok([...startup].some(name => chunks.get(name).dynamicImports.includes(chunk.fileName)),
    "the initial selector must load the menu dynamically");
  for (const dependency of chunk.imports) assert.ok(startup.has(dependency),
    `the picker cannot retry a cached failure of static dependency ${dependency}`);

  const { page, context, errors } = await setupPage();
  t.after(() => context.close());
  page.setDefaultTimeout(5000);
  const models = [["model", "Alpha"], ["other", "Beta"]].map(([id, name]) => ({ provider: "test", id, name,
    api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off"], thinkingLevelFallbacks: {} }));
  await page.route("**/api/provider_auth", route => route.fulfill({ json: { result: { providers: [], models, warning: null } } }));
  await page.route("**/api/save_config", route => route.fulfill({
    json: { result: { snapshot: homeFixture(), config: route.request().postDataJSON().config } },
  }));
  const assetPath = `/${chunk.fileName}`;
  const requests = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  const writes = () => requests.filter(path => /^\/api\/(save_config|composer_models|plan_goal|plan_goal_stream|start_direct)$/.test(path));
  await page.goto(origin, { waitUntil: "networkidle" });
  const draft = page.locator(".landing-screen textarea");
  const trigger = page.getByRole("button", { name: /Select model and thinking level: Alpha/ });
  const menu = page.getByRole("menu", { name: "Select model", exact: true });
  await draft.fill("Keep this draft");
  await trigger.hover();
  assert.equal(await trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert.ok(!requests.includes(assetPath), "startup, editing and hovering must not fetch the menu");
  return { page, errors, asset: origin + assetPath, draft, trigger, menu, writes };
}

test("composer model picker ignores a late first download after Escape and opens again by keyboard", { timeout: 20_000 }, async t => {
  const { page, errors, asset, draft, trigger, menu, writes } = await setupComposerPicker(t);
  const gate = Promise.withResolvers();
  // Hold both modulepreload and import if the browser requests the asset twice.
  await page.route(asset, async route => { await gate.promise; await route.continue(); });
  try {
    const started = page.waitForRequest(asset);
    await page.mouse.down();
    const request = await started;
    await page.mouse.up();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    assert.equal(await menu.getAttribute("aria-busy"), "true");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
    assert.equal(await draft.inputValue(), "Keep this draft");
    await draft.fill("Edited after Escape");
    gate.resolve();
    const response = await request.response();
    assert.ok(response?.ok(), "the held menu request must actually succeed");
    await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    assert.equal(await menu.count(), 0);
    assert.equal(await draft.evaluate(el => el === document.activeElement), true);
    assert.equal(await draft.inputValue(), "Edited after Escape");
    assert.deepEqual(writes(), []);

    await trigger.press("ArrowDown");
    const current = menu.getByRole("menuitem", { name: "Alpha" });
    await current.waitFor();
    assert.equal(await current.evaluate(el => el === document.activeElement), true);
    const menuId = await menu.getAttribute("id");
    assert.ok(menuId && await trigger.getAttribute("aria-controls") === menuId);
    await page.keyboard.press("ArrowDown");
    const save = page.waitForResponse("**/api/save_config");
    await page.keyboard.press("Enter");
    assert.equal((await save).request().postDataJSON().config.model, "test/other");
    await page.getByRole("button", { name: /Select model and thinking level: Beta/ }).waitFor();
    await menu.waitFor({ state: "hidden" });
    assert.deepEqual(writes(), ["/api/save_config"]);
    assert.equal(await draft.inputValue(), "Edited after Escape");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); }
});

test("composer model picker retries a failed download without losing the draft", { timeout: 20_000 }, async t => {
  const { page, errors, asset, draft, trigger, menu, writes } = await setupComposerPicker(t);
  let offline = true;
  await page.route(asset, route => offline ? route.fulfill({ status: 503, body: "offline" }) : route.continue());
  const failed = page.waitForResponse(asset);
  await trigger.press("Enter");
  assert.equal((await failed).status(), 503);
  const retry = menu.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  assert.equal(await retry.evaluate(el => el === document.activeElement), true);
  assert.equal(await draft.inputValue(), "Keep this draft");
  offline = false;
  const recovered = page.waitForResponse(response => response.url() === asset && response.ok());
  await retry.click();
  await recovered;
  await menu.getByRole("menuitem", { name: "Alpha" }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert.equal(await draft.inputValue(), "Keep this draft");
  assert.deepEqual(writes(), []);
  assert.deepEqual(errors, []);
});

test("composer model picker keeps an arrow through a slow workbench catalog and closes on Run navigation", { timeout: 20_000 }, async t => {
  const { page, context, errors } = await setupPage({ planType: "serial", twoRuns: true });
  t.after(() => context.close());
  page.setDefaultTimeout(5000);
  const catalog = Promise.withResolvers();
  await page.route("**/api/provider_auth", route => catalog.resolve(route));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator('[data-run-id="lazy-run"]').click();
  const composer = page.locator(".pane-bottom-chat");
  const trigger = composer.getByTestId("composer-model-selector");
  const menu = page.getByTestId("composer-model-menu");
  await composer.locator("textarea").fill("Keep this conversation draft");
  await trigger.press("ArrowDown");
  // Wait for the import but not the catalog: the spinner looks the same across the handoff.
  await menu.locator(".composer-model-list").waitFor();
  assert.equal(await menu.getAttribute("aria-busy"), "true");
  await page.keyboard.press("ArrowRight");
  const model = { provider: "test", id: "model", name: "Alpha", api: "mock", contextWindow: 1000,
    available: true, thinkingLevels: ["off", "low", "high"], thinkingLevelFallbacks: {} };
  await (await catalog.promise).fulfill({ json: { result: { providers: [], models: [model], warning: null } } });
  const submenu = page.getByTestId("composer-thinking-submenu");
  await submenu.locator('[role="menuitemradio"]:focus').waitFor();

  // No outside pointerdown: the body portals must also stop accepting keys when the Run becomes inert.
  const snapshot = Promise.withResolvers();
  await page.route("**/api/snapshot", route => route.request().postDataJSON().runId === "other-run"
    ? snapshot.resolve(route) : route.fallback());
  await page.locator('[data-run-id="other-run"]').press("Enter");
  const pending = await snapshot.promise;
  await page.locator(".workspace-view-wrapper[inert]").waitFor();
  await menu.waitFor({ state: "detached" });
  await submenu.waitFor({ state: "detached" });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert.equal(await composer.locator("textarea").inputValue(), "Keep this conversation draft");
  await pending.fulfill({ status: 503, json: { error: "Picker snapshot failed" } });
  await page.getByRole("alert").filter({ hasText: "Picker snapshot failed" }).waitFor();
  assert.equal(await trigger.getAttribute("aria-expanded"), "false", "restoring the Run must not reopen the menu");
  assert.deepEqual(errors, []);
});

// Simulate the missing Safari 15.1 APIs in a fresh realm before the entry module;
// this tests our production chunks (including dependencies), not WebKit itself.
test("Monterey startup, conversation input and Markdown work without Safari 15.4 APIs", { timeout: 20_000 }, async t => {
  const { context, page, errors } = await setupPage({ planType: "serial", twoRuns: true, math: true });
  t.after(() => context.close());
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    delete Object.hasOwn;
    delete Array.prototype.at;
    delete AbortSignal.prototype.throwIfAborted;
    delete AbortSignal.prototype.reason;
    delete AbortSignal.any;
    delete window.structuredClone;
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...args) => !args[0].includes(":focus-visible") && supports(...args);
    for (const name of ["matches", "querySelector"]) {
      const original = Element.prototype[name];
      Element.prototype[name] = function (selector) {
        if (/:focus-visible|:has\(/.test(selector)) throw new DOMException(selector, "SyntaxError");
        return original.call(this, selector);
      };
    }
  });
  await page.route("**/*.css", async route => {
    const css = await route.fetch();
    await route.fulfill({ response: css, body: (await css.text()).replace(/(\d)dvh\b/g, "$1unsupported") });
  });
  await page.goto(origin, { waitUntil: "networkidle" });
  const run = page.locator('[data-run-id="other-run"]');
  await run.focus();
  await run.press("Enter");
  await page.locator(".katex").first().waitFor();
  const draft = page.locator(".pane-bottom-chat textarea");
  await draft.fill("Follow up");
  assert.equal(await draft.inputValue(), "Follow up");
  await page.locator(".katex").first().evaluate(element => {
    element.tabIndex = 0;
    element.focus();
  });
  assert.equal(await page.locator(".app-background-root").evaluate(el => el.clientHeight), page.viewportSize().height);
  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => [Object.hasOwn, Array.prototype.at, AbortSignal.prototype.throwIfAborted]
    .every(value => value === undefined)), true, "the app must not patch global built-ins");
});

test("Chinese Direct conversations download neither English nor graph code, and typeset math on demand", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage({ language: "zh-CN", planType: "serial", twoRuns: true, math: true });
  const requests = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="lazy-run"]').click();
    await page.locator(".pane-bottom-chat textarea").waitFor();
    assert.ok(!requests.some(path => /\/(?:i18n-en|GraphCanvas|katex)-/.test(path)));
    await page.locator('[data-run-id="other-run"]').click();
    await page.locator(".katex").first().waitFor({ timeout: 5000 });
    assert.ok(requests.some(path => path.includes("/katex-")));
    assert.ok(!requests.some(path => /\/(?:i18n-en|GraphCanvas)-/.test(path)));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("failed KaTeX download recovers in place after reconnect, without reloading the page", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage({ planType: "serial", twoRuns: true, math: true });
  let offline = true;
  await page.route("**/assets/katex-*.js", route => offline ? route.fulfill({ status: 503, body: "offline" }) : route.continue());
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const failed = page.waitForEvent("console", message => message.text().includes("Could not typeset math"));
    await page.locator('[data-run-id="other-run"]').click();
    await failed;
    assert.equal(await page.locator(".math-pending").first().textContent(), "x^2");
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.locator(".katex").first().waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".math-pending").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a thumbnail loads no image viewer until opened and a failed preview retries without losing the draft", { timeout: 20_000 }, async t => {
  const { context, page, errors } = await setupPage();
  t.after(() => context.close());
  let offline = true, requests = 0;
  await page.route("**/assets/ImagePreviewModal-*.js", route => {
    requests++;
    return offline ? route.fulfill({ status: 503, body: "offline" }) : route.continue();
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const draft = page.locator(".landing-screen textarea");
  await draft.fill("Keep the attachment");
  await page.locator(".landing-screen input[type=file]").setInputFiles({
    name: "preview.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"),
  });
  const opener = page.locator(".prompt-box-image-open-btn");
  await opener.locator("img").evaluate(image => image.decode());
  assert.equal(requests, 0);
  await opener.press("Enter");
  const retry = page.getByRole("alertdialog").getByRole("button", { name: "Retry" });
  await retry.waitFor({ timeout: 5000 });
  assert.ok(requests > 0);
  offline = false;
  await retry.click();
  await page.locator(".image-preview-full-img").evaluate(image => image.decode());
  await page.keyboard.press("Escape");
  await page.locator(".image-preview-dialog").waitFor({ state: "detached" });
  // The prompt box focuses its editor on a thumbnail click before the dialog opens.
  assert.equal(await draft.evaluate(el => el === document.activeElement), true);
  assert.equal(await opener.locator("img").getAttribute("alt"), "preview.png");
  assert.equal(await draft.inputValue(), "Keep the attachment");
  assert.deepEqual(errors, []);
});

test("slow Settings opens without a loading card and can still be cancelled", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage();
  const gate = Promise.withResolvers();
  await page.route("**/assets/SettingsModal-*.js", async route => {
    await gate.promise;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const opener = page.locator(".sidebar-bottom-btn");
    const pending = page.locator('[role="dialog"][aria-busy="true"]');
    await opener.click();
    await pending.waitFor({ state: "attached" });
    assert.equal(await page.locator(".confirm-dialog").count(), 0);
    await page.keyboard.press("Escape");
    await pending.waitFor({ state: "detached" });
    assert.equal(await opener.evaluate(el => el === document.activeElement), true);
    await opener.click();
    await pending.waitFor({ state: "attached" });
    gate.resolve();
    await page.locator(".settings-modal").waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("Escape cancels a slow language confirmation without stranding Settings", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage();
  const gate = Promise.withResolvers();
  await page.route("**/assets/ConfirmModal-*.js", async route => {
    await gate.promise;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(".sidebar-bottom-btn").click();
    const language = page.getByRole("combobox", { name: "Interface language", exact: true });
    await language.click();
    await language.press("ArrowUp");
    await language.press("Enter");
    await page.locator(".settings-modal[inert]").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".settings-modal")?.inert === false, null, { timeout: 3000 });
    assert.equal(await language.evaluate(el => el === document.activeElement), true);
    gate.resolve();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.getByRole("alertdialog").count(), 0);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("Settings opens without its nested confirmation and retries that dialog independently", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage();
  let offline = true;
  await page.route("**/assets/ConfirmModal-*.js", route => offline ? route.fulfill({ status: 503, body: "offline" }) : route.continue());
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(".sidebar-bottom-btn").click();
    const settings = page.locator(".settings-modal");
    await settings.waitFor({ timeout: 5000 });
    const language = page.getByRole("combobox", { name: "Interface language", exact: true });
    await language.click();
    await language.press("ArrowUp");
    await language.press("Enter");
    const retry = page.getByRole("alertdialog").getByRole("button", { name: "Retry" });
    await retry.waitFor({ timeout: 5000 });
    offline = false;
    await retry.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click({ timeout: 5000 });
    assert.equal(await settings.count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [name, selector] of [["SettingsModal", ".settings-modal"], ["SearchModal", ".workspace-search-modal"]]) {
  test(`a failed ${name} can retry without losing the draft or unmounting the app`, { timeout: 20_000 }, async () => {
    const { context, page, errors } = await setupPage();
    let failed = true;
    await page.route(`**/assets/${name}-*.js`, route => failed ? route.fulfill({ status: 503, body: "offline" }) : route.continue());
    try {
      await page.goto(origin, { waitUntil: "networkidle" });
      await page.route("**/*.css", route => route.fulfill({ status: 503, body: "offline" }));
      const input = page.locator(".landing-screen textarea");
      await input.fill("Keep this draft");
      const opener = page.locator(".sidebar-bottom-btn");
      if (name === "SearchModal") { await opener.focus(); await page.keyboard.press("Control+g"); }
      else await opener.click();
      const warning = page.getByRole("alertdialog", { name: /Could not load the dialog/ });
      await warning.waitFor({ timeout: 5000 });
      assert.equal(await input.inputValue(), "Keep this draft");
      failed = false;
      await warning.getByRole("button", { name: "Retry" }).click();
      await page.locator(selector).waitFor({ timeout: 5000 });
      await page.keyboard.press("Escape");
      await page.locator(selector).waitFor({ state: "detached" });
      if (name === "SearchModal") assert.equal(await opener.evaluate(el => el === document.activeElement), true,
        "the retried dialog restores focus to the original keyboard opener");
      assert.equal(await input.inputValue(), "Keep this draft");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a failed graph download can retry independently of the conversation", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage();
  let offline = true;
  await page.route("**/assets/GraphCanvas-*.js", route => offline ? route.fulfill({ status: 503, body: "offline" }) : route.continue());
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="lazy-run"]').click();
    const draft = page.locator(".pane-bottom-chat textarea");
    await draft.fill("Keep this follow-up");
    const retry = page.locator(".graph-canvas").getByRole("button", { name: "Retry" });
    await retry.waitFor({ timeout: 5000 });
    offline = false;
    await retry.click();
    await page.locator('.graph-canvas .react-flow__node[data-id="task"]').waitFor({ timeout: 5000 });
    assert.equal(await draft.inputValue(), "Keep this follow-up");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("folding a large conversation group preserves keyboard focus on the heading", { timeout: 15_000 }, async () => {
  const { context, page, errors } = await setupPage({ extraRuns: 110 });
  try {
    await page.addInitScript(() => localStorage.setItem("pi-n-format-v1:/mock:pi_n_pinned_runs", JSON.stringify({ "lazy-run": "blue" })));
    await page.goto(origin, { waitUntil: "networkidle" });
    const heading = page.getByRole("button", { name: "Earlier", exact: true });
    await heading.focus();
    for (const expanded of [false, true]) {
      await page.keyboard.press("Enter");
      assert.equal(await heading.getAttribute("aria-expanded"), String(expanded));
      assert.equal(await heading.evaluate(el => el === document.activeElement), true);
    }
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.runIndex), "1");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a thousand sidebar cards stay windowed across scrolling and drag reorder", { timeout: 25_000 }, async () => {
  const { context, page, errors } = await setupPage({ extraRuns: 999 });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const list = page.locator(".runs-list");
    const rows = list.locator(".run-item");
    const row = index => list.locator(`[data-run-index="${index}"]`);
    await row(0).waitFor();
    assert.ok(await rows.count() < 60);
    const pitch = await list.evaluate(el => el.scrollHeight / 1000);
    const renderedPitch = await rows.evaluateAll(([first, second]) => second.offsetTop - first.offsetTop);
    assert.equal(pitch, renderedPitch, "virtual rows must match the spacing of mounted cards");
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await row(995).waitFor({ timeout: 4000 });
    assert.ok(await rows.count() < 60);
    await list.evaluate((el, top) => { el.scrollTop = top; }, 500 * pitch);
    await row(505).waitFor({ timeout: 4000 });
    const id = await row(505).getAttribute("data-run-id");
    const box = await row(505).boundingBox();
    await page.mouse.move(box.x + 20, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + 20, box.y + 12 + 2 * pitch, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector('[data-run-index="507"]')?.dataset.runId === id, id, { timeout: 4000 });
    assert.ok(await rows.count() < 60);
    // Replace all adjacent DOM rows while dragging. The source has to remain
    // mounted and settle at the logical index rather than the mounted index.
    const target = await row(507).boundingBox();
    await page.mouse.move(target.x + 20, target.y + 12);
    await page.mouse.down();
    await page.mouse.move(target.x + 20, target.y + 20);
    await list.evaluate((el, delta) => { el.scrollTop += delta; }, 100 * pitch);
    await row(607).waitFor({ timeout: 4000 });
    assert.equal(await row(507).getAttribute("data-run-id"), id);
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector('[data-run-index="607"]')?.dataset.runId === id, id, { timeout: 4000 });
    await row(607).focus();
    await list.evaluate(el => { el.scrollTop = 0; });
    await row(5).waitFor({ timeout: 4000 });
    assert.equal(await row(607).evaluate(el => el === document.activeElement), true);
    const focused = () => page.evaluate(() => document.activeElement.dataset.runIndex);
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "608", "tab follows the logical row, not the last mounted row");
    await row(600).waitFor({ timeout: 4000 });
    await list.evaluate(el => { el.scrollTop = 0; });
    await row(5).waitFor({ timeout: 4000 });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "607");
    await page.locator(".sidebar-bottom-btn").focus();
    await list.evaluate(el => { el.scrollTop = 0; });
    await row(5).waitFor({ timeout: 4000 });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "999", "reverse tab enters the last logical row");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(".sidebar-bottom-btn").evaluate(el => el === document.activeElement), true);
    assert.ok(await rows.count() < 60);
    assert.equal(await page.locator(".workbench").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

async function assertTerminalStyles(dock) {
  const input = dock.locator(".xterm-helper-textarea");
  await input.waitFor({ state: "attached", timeout: 5000 });
  assert.equal(await dock.evaluate(el => getComputedStyle(el).display), "flex");
  assert.equal(await input.evaluate(el => getComputedStyle(el).opacity), "0");
}

test("terminal layout and hidden input styles survive desktop CSP, a failed lazy stylesheet and a workspace switch", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await setupPage({ twoProjects: true });
  // Tauri adds a style nonce only when the built HTML contains a <style> tag.
  // With a nonce, browsers ignore 'unsafe-inline' for runtime styles, including xterm's cell sizing.
  const { app } = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  await page.route(`${origin}/`, async route => {
    const response = await route.fetch();
    const html = await response.text();
    const body = html.replace(/<style\b/gi, '<style nonce="terminaltest"');
    const csp = body === html ? app.security.csp : app.security.csp.replace("style-src", "style-src 'nonce-terminaltest'");
    await route.fulfill({ response, body, headers: { ...response.headers(), "Content-Security-Policy": csp } });
  });
  await page.route("**/api/terminal_create", route => route.fulfill({ json: { result: { sessionId: "shell", shell: "sh", cwd: "/mock/lazy-project", ptyBackend: "unix" } } }));
  await page.route("**/api/terminal_stream", route => route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" }));
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    // No optional stylesheet may be required after startup. Vite remembers a
    // failed CSS preload even if a subsequent dynamic JS import succeeds.
    await page.route("**/*.css", route => route.fulfill({ status: 503, body: "unavailable" }));
    const dock = page.locator(".workspace-terminal-dock");
    await page.getByTestId("composer-tools").click();
    await page.getByTestId("composer-terminal-action").click();
    await assertTerminalStyles(dock);
    assert.equal(await dock.locator(".workspace-terminal-card").evaluate(el => el.offsetWidth === el.parentElement.clientWidth), true);
    assert.match(await dock.locator(".xterm-rows").evaluate(el => getComputedStyle(el).fontFamily), /mono|menlo|consolas/i);
    await page.locator("button.project-workspace-item", { hasText: "Other" }).click();
    await dock.waitFor({ state: "hidden" });
    assert.equal(await dock.evaluate(el => el.hidden), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const name of ["WorkspaceTerminalHost", "XtermSurface", "@xterm/xterm"]) {
  test(`a failed terminal chunk (${name}) releases the shell, preserves the composer and can be retried`,
    { timeout: 30_000 }, () => verifyTerminalRetry(name));
}

function terminalChunk(name) {
  const chunk = [...chunks.values()].find(item => item.modules.some(id => {
    const file = id.replaceAll("\\", "/");
    // Inline styles also live under @xterm/xterm. Break the JS renderer,
    // never the shell that creates the terminal and initiates the download.
    return name === "@xterm/xterm" ? file.includes("/node_modules/@xterm/xterm/") && !/\.css(?:\?|$)/.test(file)
      : file.endsWith(`/${name === "SessionTui" ? "ui" : "terminal"}/${name}.tsx`);
  }));
  assert.ok(chunk, `${name} must be part of the build`);
  return chunk.fileName;
}

for (const failed of ["@xterm/xterm", "SessionTui"]) {
  test(`Pi text stays lightweight and native plugin UI can retry ${failed} without the workspace terminal`,
    { timeout: 25_000 }, () => verifySessionTuiRetry(failed));
}

async function verifySessionTuiRetry(failed) {
  const renderer = terminalChunk("@xterm/xterm");
  const adapter = terminalChunk("SessionTui");
  const surface = terminalChunk("XtermSurface");
  assert.equal(new Set([renderer, adapter, surface]).size, 3);
  assert.ok(chunks.get(renderer).modules.some(id => id.replaceAll("\\", "/").endsWith("/xterm.css?inline")),
    "xterm styles must travel with the renderer");
  const { context, page, errors } = await setupPage();
  const status = { kind: "status", key: "status", text: "\x1b[32mReady\x1b[0m" };
  const screen = { kind: "tui", area: "above", key: "screen", focus: null, multiline: false };
  const requests = new Set();
  let native = false, unavailable = true;
  try {
    page.on("request", request => requests.add(new URL(request.url()).pathname.slice(1)));
    await page.route("**/" + terminalChunk(failed), route => unavailable
      ? route.fulfill({ contentType: "application/javascript", body: "export const truncated =" })
      : route.continue());
    await routeFixtureApi(page, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const { operation } = route.request().postDataJSON();
      if (command === "extension_command" && operation === "catalog") {
        return route.fulfill({ json: { result: { instance: route.request().postDataJSON().workbenchSessionId, commands: [] } } });
      }
      if (command === "session_ui") {
        const result = operation === "home" ? {
          serial: native ? [status, screen] : [status], graph: native ? [screen] : [],
        } : null;
        return route.fulfill({ json: { result } });
      }
      if (command === "session_tui_stream") {
        const frame = { key: screen.key, cols: 40, rows: 1, data: "Connected" };
        return route.fulfill({ contentType: "text/event-stream", body: "data: " + JSON.stringify(frame) + "\n\n" });
      }
      return route.fallback();
    }, { sessionUi: true });
    await page.goto(origin);
    const input = page.locator(".landing-screen .prompt-box-textarea");
    await page.locator(".prompt-session-status span").filter({ hasText: "Ready" }).waitFor({ timeout: 6000 });
    assert.ok(!requests.has(renderer) && !requests.has(adapter));
    await input.fill("Keep this draft");
    native = true;
    const retry = page.getByRole("button", { name: "Reload extension UI" });
    await retry.waitFor({ timeout: 6000 });
    assert.ok(requests.has(renderer) && requests.has(adapter));
    unavailable = false;
    await retry.click();
    await page.locator(".prompt-session-tui .xterm-rows").filter({ hasText: "Connected" }).waitFor({ timeout: 6000 });
    assert.equal(await page.locator(".prompt-session-tui .xterm-helper-textarea").evaluate(el => getComputedStyle(el).opacity), "0");
    assert.ok(!requests.has(surface));
    assert.equal(await input.inputValue(), "Keep this draft");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

async function verifyTerminalRetry(name) {
  const fileName = terminalChunk(name);
  const { context, page, errors } = await setupPage();
  const created = Promise.withResolvers();
  const killed = [];
  let starts = 0, unavailable = true;
  await page.route("**/api/terminal_*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    let result = null;
    if (command === "terminal_create") result = { sessionId: `shell-${++starts}`, shell: "sh", cwd: "/mock/lazy-project", ptyBackend: "unix" };
    if (command === "terminal_kill") killed.push(route.request().postDataJSON().sessionId);
    if (command === "terminal_stream") {
      created.resolve();
      return route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" }).catch(() => {});
    }
    await route.fulfill({ json: { result } }).catch(() => {});
  });
  await page.route(`**/${fileName}`, async route => {
    // Both modulepreload and the actual dynamic import can fetch this chunk.
    if (!unavailable) return route.continue();
    await created.promise;
    // A truncated script stays rejected in the module map even after the server recovers.
    if (name === "@xterm/xterm") return route.fulfill({ contentType: "application/javascript", body: "export const truncated =" });
    await route.fulfill({ status: 503, body: "temporarily unavailable" });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Keep this draft");
    const killedFirst = page.waitForRequest(req => req.url().endsWith("/api/terminal_kill"), { timeout: 5000 });
    await page.getByTestId("composer-tools").click();
    await page.getByTestId("composer-terminal-action").click();
    await killedFirst;
    const error = page.getByRole("alert").filter({ hasText: "Could not load the terminal" });
    await error.waitFor({ timeout: 5000 });
    assert.equal(await composer.inputValue(), "Keep this draft");
    assert.equal(await composer.isEnabled(), true);
    assert.equal(await page.locator(".main.has-docked-terminal").count(), 0);
    unavailable = false;
    await error.getByRole("button", { name: "Retry" }).click();
    await assertTerminalStyles(page.getByTestId("workspace-terminal-dock"));
    assert.equal(await error.count(), 0);
    assert.deepEqual(killed, ["shell-1"]);
    assert.equal(starts, 2);
    assert.equal(await composer.inputValue(), "Keep this draft");
    assert.deepEqual(errors, []);
  } finally { created.resolve(); await context.close(); }
}

for (const cancel of [false, true]) test(cancel
  ? "Direct startup Stop during Home selection preserves the draft without an HTTP write"
  : "a Home send previews during selection without admitting a Run and restores a refused draft", { timeout: 30000 }, async () => {
  const { context, page, errors } = await setupPage();
  const release = Promise.withResolvers();
  const select = Promise.withResolvers();
  const requests = [];
  const asset = "/" + workbenchChunk().fileName;
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  await page.route("**/api/workbench_session", async route => {
    if (route.request().postDataJSON().operation !== "select") return route.fallback();
    select.resolve();
    await release.promise;
    if (cancel) return route.fallback();
    await route.fulfill({ status: 409, json: { errorInfo: {
      code: "SESSION_IN_USE", status: 409, message: "still in use", retryable: false,
    } } }).catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const input = page.locator(".landing-screen textarea");
    await input.fill("preserve this draft");
    await select.promise;
    assert.ok(!requests.includes(asset), "no eager download for editing or speculative selection");
    await Promise.all([page.waitForRequest("**" + asset, { timeout: 5000 }), input.press("Enter")]);
    await page.locator(".conversation-ready .chat-bubble-user", { hasText: "preserve this draft" }).waitFor();
    await page.getByRole("status", { name: "Working…" }).waitFor();
    assert.equal(await page.locator('[data-run-id^="pending-"]').count(), 0);
    assert.equal(await page.locator(".pane-bottom-chat textarea").isDisabled(), true);
    const stop = page.getByRole("button", { name: "Click to interrupt execution", exact: true });
    await stop.waitFor();
    assert.equal(await page.locator(".prompt-box-stop-icon").count(), 1);
    assert.equal(await page.locator(".prompt-box-spin").count(), 0);
    if (cancel) {
      await stop.click();
      await input.waitFor();
      const selected = page.waitForResponse(response => response.url().endsWith("/api/workbench_session") &&
        response.request().postDataJSON().operation === "select");
      release.resolve();
      await selected;
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await page.locator(".workbench").count(), 0);
    } else {
      release.resolve();
      await page.locator(".landing-delivery-warning").waitFor({ timeout: 5000 });
    }
    assert.ok(!requests.includes("/api/control"));
    assert.ok(!requests.includes("/api/plan_goal_stream") && !requests.includes("/api/start_direct"));
    assert.equal(await input.inputValue(), "preserve this draft");
    assert.deepEqual(errors, []);
  } finally { release.resolve(); await context.close(); }
});

for (const mode of ["Direct", "Compile"]) test(`${mode} keeps the Home bubble, Working dots and composer through selection`, { timeout: 30000 }, async () => {
  const { context, page, errors } = await setupPage();
  const selection = Promise.withResolvers(), submission = Promise.withResolvers();
  const requests = [];
  // Session startup may itself need a reply. Only the Home address can
  // deliver that question while the opening has no Run.
  const role = mode === "Direct" ? "serial" : "graph";
  const ask = { kind: "interaction", key: crypto.randomUUID(),
    request: { type: "extension_ui_request", id: crypto.randomUUID(), method: "confirm", title: "Start session?" } };
  await page.route("**/api/session_ui", async route => {
    const { operation, key, response } = route.request().postDataJSON();
    if (operation === "respond" && key === ask.key && response.confirmed) {
      selection.resolve();
      return route.fulfill({ json: { result: null } });
    }
    if (operation !== "home") return route.fallback();
    await route.fulfill({ json: { result: {
      version: "question", scopes: ["fixture"], display: { serial: [], graph: [], [role]: [ask] },
    } } });
  });
  await page.route("**/api/workbench_session", async route => {
    if (route.request().postDataJSON().operation === "select") await selection.promise;
    await route.fallback();
  });
  await page.route(mode === "Direct" ? "**/api/start_direct" : "**/api/plan_goal_stream", async route => {
    requests.push(route.request().postDataJSON());
    await submission.promise;
    await route.abort().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: mode, exact: true }).click();
    const input = page.locator(".landing-screen textarea");
    await input.fill("Opening message");
    await input.press("Enter");
    const bubble = page.locator(".conversation-ready .chat-bubble-user");
    await bubble.waitFor();
    assert.equal(await bubble.innerText(), "Opening message");
    const dots = page.locator(".working-indicator-dot");
    await dots.first().waitFor();
    assert.equal(await dots.count(), 3);
    assert.equal(requests.length, 0);
    const mounted = await page.evaluateHandle(() => [...document.querySelectorAll(
      ".chat-bubble-user, .working-indicator-dot, .pane-bottom-chat textarea")]);
    await page.locator(".pane-bottom-chat").getByRole("group", { name: "Start session?" }).getByRole("button").first().click();
    await page.locator('.run-item[data-run-id^="pending-"]').waitFor();
    await page.getByRole("button", { name: "Click to interrupt execution" }).waitFor();
    assert.equal(await mounted.evaluate(nodes => nodes.length === 5 && nodes.every(node => node.isConnected)), true);
    assert.equal(await bubble.count(), 1);
    assert.equal(await dots.count(), 3);
    assert.deepEqual(requests.map(body => [body.mode, body.goal]), [[mode === "Direct" ? undefined : role, "Opening message"]]);
    assert.deepEqual(errors, []);
  } finally { selection.resolve(); submission.resolve(); await context.close(); }
});

test("the opening bubble grows as the conversation lifts, with both disabled for reduced motion", { timeout: 30000 }, async () => {
  for (const [width, reduce] of [[1280, false], [640, false], [1280, true]]) {
    const { context, page, errors } = await setupPage();
    const selection = Promise.withResolvers();
    await page.route("**/api/workbench_session", async route => {
      if (route.request().postDataJSON().operation === "select") await selection.promise;
      await route.fallback();
    });
    try {
      await page.setViewportSize({ width, height: 800 });
      if (reduce) await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const input = page.locator(".landing-screen textarea");
      await input.fill("Send from here");
      await page.evaluate(() => {
        // Seek both layers on the same clock instead of racing wall-clock frames.
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
          const animation = animate.apply(this, args);
          if (this.matches(".chat-messages-stream, .chat-bubble-body")) animation.pause();
          return animation;
        };
      });
      await input.press("Enter");
      const motion = await page.locator(".conversation-ready .chat-bubble-body").evaluate(bubble => {
        const stream = bubble.closest(".chat-messages-stream");
        const [lift] = stream.getAnimations();
        const [grow] = bubble.getAnimations();
        if (!lift && !grow) return null;
        const duration = lift.effect.getTiming().duration;
        const points = Array.from({ length: 21 }, (_, i) => {
          lift.currentTime = grow.currentTime = duration * i / 20;
          const { right, bottom, width } = bubble.getBoundingClientRect();
          const top = stream.getBoundingClientRect().top;
          return { right, bottom, width, top, opacity: Number(getComputedStyle(stream).opacity) };
        });
        return { points, duration, growDuration: grow.effect.getTiming().duration };
      });
      assert.deepEqual(errors, []);
      if (reduce) { assert.equal(motion, null); continue; }
      const { points, duration, growDuration } = motion;
      const first = points[0], last = points.at(-1);
      assert.equal(duration, 320);
      assert.equal(growDuration, 280);
      assert.equal(first.opacity, 0);
      assert.equal(last.opacity, 1);
      assert.ok(Math.abs(first.top - last.top - 20) < 0.5);
      assert.ok(points.every(p => Math.abs(p.right - last.right) < 0.5 &&
        Math.abs((p.bottom - p.top) - (last.bottom - last.top)) < 0.5),
      "the bubble's lower-right anchor should travel only with the stream");
      assert.ok(Math.abs(first.width / last.width - 0.9) < 0.005);
      const peak = Math.max(...points.map(p => p.width / last.width));
      assert.ok(peak > 1.005 && peak < 1.02, "the bubble should settle after a subtle overshoot");
    } finally { selection.resolve(); await context.close(); }
  }
});

for (const switchProject of [false, true]) test(
  `leaving a Home preview retains the draft and fences late selection (switchProject=${switchProject})`,
  { timeout: 30000 }, async () => {
  const { context, page, errors } = await setupPage({ twoProjects: switchProject });
  const selection = Promise.withResolvers();
  const writes = [];
  page.on("request", request => {
    if (/\/api\/(start_direct|plan_goal_stream)$/.test(request.url())) writes.push(request.postDataJSON());
  });
  await page.route("**/api/workbench_session", async route => {
    const body = route.request().postDataJSON();
    if (body.operation === "select" && body.repository === "/mock/lazy-project") await selection.promise;
    await route.fallback();
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const input = page.locator(".landing-screen textarea");
    await input.fill("Not admitted");
    await input.press("Enter");
    await page.locator(".conversation-ready .chat-bubble-user").waitFor();
    if (switchProject) await page.locator("button.project-workspace-item", { hasText: "Other" }).click();
    else await page.getByRole("button", { name: "New conversation", exact: true }).click();
    assert.equal(await input.inputValue(), switchProject ? "" : "Not admitted");
    await input.fill("Newer text");
    const selected = page.waitForResponse(response => response.url().endsWith("/api/workbench_session") &&
      response.request().postDataJSON().repository === "/mock/lazy-project" &&
      response.request().postDataJSON().operation === "select");
    selection.resolve();
    await selected;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.deepEqual(writes, []);
    assert.equal(await input.inputValue(), "Newer text");
    if (switchProject) {
      await page.locator("button.project-workspace-item", { hasText: "Project" }).click();
      await page.waitForFunction(() => document.querySelector(".landing-screen textarea")?.value === "Not admitted");
      assert.deepEqual(writes, []);
    }
    assert.equal(await page.locator(".workbench").count(), 0);
    assert.deepEqual(errors, []);
  } finally { selection.resolve(); await context.close(); }
});

test("a failed history read cannot give a new Home send the navigation spinner", { timeout: 30000 }, async () => {
  const { context, page, errors } = await setupPage();
  const chunk = Promise.withResolvers(), submit = Promise.withResolvers();
  await page.route(`**/${workbenchChunk().fileName}`, async route => {
    await chunk.promise;
    await route.continue().catch(() => {});
  });
  await page.route("**/api/snapshot", route => route.fulfill({ status: 503, json: { error: "History unavailable" } }));
  await page.route("**/api/start_direct", async route => {
    await submit.promise;
    await route.abort().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator('[data-run-id="lazy-run"]').click();
    await page.getByRole("alert").filter({ hasText: "History unavailable" }).waitFor();
    const input = page.locator(".landing-screen textarea");
    await input.fill("New message after navigation failed");
    await Promise.all([page.waitForRequest("**/api/start_direct"), input.press("Enter")]);
    await page.waitForTimeout(650);
    assert.equal(await page.locator(".workbench-module-loading").count(), 0);
    chunk.resolve();
    await page.locator(".chat-bubble-user", { hasText: "New message after navigation failed" }).waitFor();
    await page.getByRole("status", { name: "Working…" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { chunk.resolve(); submit.resolve(); await context.close(); }
});

test("navigation downloads the workbench while its snapshot is pending without adopting a late Run", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let metadataPending = false, chunkRequested = false;
  const outputs = [];
  page.on("request", request => {
    if (/\/api\/get_(?:execution|planning)_output$/.test(new URL(request.url()).pathname)) outputs.push(request.url());
  });
  await page.route("**/api/snapshot", async route => {
    metadataPending = true;
    await gate;
    await route.fallback().catch(() => {});
  });
  await page.route(`**/${workbenchChunk().fileName}`, async route => {
    chunkRequested = true;
    await route.continue();
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    assert.equal(chunkRequested, false, "home still does not eagerly download the workbench");
    await page.locator(".landing-screen textarea").fill("Parallel navigation draft");
    await page.locator('[data-run-id="lazy-run"]').click();
    const deadline = Date.now() + 5000;
    while (!metadataPending || !chunkRequested) {
      assert.ok(Date.now() < deadline, "component download must not wait for the snapshot response");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await page.locator(".workbench").count(), 0, "module prewarming is not foreground adoption");
    assert.deepEqual(outputs, [], "prewarming does not fan out to transcript history");
    assert.equal(await page.locator(".landing-screen textarea").isDisabled(), true,
      "metadata loading must also disable the retained composer, not only module loading");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    release();
    await page.waitForTimeout(250);
    assert.equal(await page.locator(".workbench").count(), 0);
    assert.equal(await page.locator(".landing-screen textarea").inputValue(), "Parallel navigation draft");
    assert.equal(await page.locator(".landing-screen textarea").isEnabled(), true);
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("a pending snapshot makes the retained conversation inert and failure restores its draft", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage({ twoRuns: true });
  let release, pending = false;
  const gate = new Promise(resolve => { release = resolve; });
  const mutations = [];
  page.on("request", request => {
    if (/\/api\/(?:control|plan_goal_stream|start_direct)$/.test(new URL(request.url()).pathname)) mutations.push(request.url());
  });
  await page.route("**/api/snapshot", async route => {
    if (route.request().postDataJSON().runId !== "other-run") return route.fallback();
    pending = true;
    await gate;
    await route.fulfill({ status: 503, json: { error: "Delayed snapshot failed" } }).catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="lazy-run"]').click();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("Draft belongs to the current conversation");
    await page.locator('[data-run-id="other-run"]').click();
    const deadline = Date.now() + 5000;
    while (!pending) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.equal(await page.locator(".workspace-view-wrapper").getAttribute("inert"), "",
      "the previous Run must not remain interactive under another card's loading state");
    assert.equal(await page.locator(".workspace-view-wrapper").getAttribute("aria-busy"), "true");
    assert.equal(await composer.isDisabled(), false,
      "pending navigation relies on inert rather than toggling disabled opacity");
    await page.keyboard.press("Enter");
    release();
    await page.getByRole("alert").filter({ hasText: "Delayed snapshot failed" }).waitFor();
    await page.waitForFunction(() => document.querySelector(".workspace-view-wrapper")?.getAttribute("inert") === null);
    assert.equal(await page.locator(".workspace-view-wrapper").getAttribute("inert"), null);
    assert.equal(await page.locator(".workspace-view-wrapper").getAttribute("aria-busy"), null);
    assert.equal(await composer.isDisabled(), false);
    assert.equal(await composer.inputValue(), "Draft belongs to the current conversation");
    assert.deepEqual(mutations, []);
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("opening Settings supersedes a pending navigation without changing its conversation scope", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage({ twoRuns: true });
  let release, pending = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/snapshot", async route => {
    if (route.request().postDataJSON().runId !== "other-run") return route.fallback();
    pending = true;
    await gate;
    await route.fallback().catch(() => {});
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="lazy-run"]').click();
    await page.locator(".pane-bottom-chat textarea").fill("Keep this conversation's draft");
    await page.locator('[data-run-id="other-run"]').click();
    const deadline = Date.now() + 5000;
    while (!pending) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 20)); }
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".settings-modal").waitFor();
    release();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-run-id="lazy-run"].chosen').count(), 1);
    assert.equal(await page.locator(".workspace-view-wrapper").getAttribute("inert"), null);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator(".pane-bottom-chat textarea").inputValue(), "Keep this conversation's draft");
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("a slow workbench keeps the landing composer and hands off only after loading", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requested = false, notifyRequest;
  const requestStarted = new Promise(resolve => { notifyRequest = resolve; });
  const seen = [];
  page.on("request", request => seen.push(new URL(request.url()).pathname));
  await page.route(`**/${workbenchChunk().fileName}`, async route => {
    requested = true;
    notifyRequest();
    await gate;
    try { await route.continue(); } catch { /* A closed page cancels the request. */ }
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Keep this landing draft");
    assert.equal(requested, false, "the landing page does not fetch the workbench");
    assert.ok(!seen.some(url => /\/assets\/(?:GraphCanvas|katex|marked)-.*\.js$/.test(url)),
      "the graph and Markdown engines are not requested on the landing page");
    await page.locator('[data-run-id="lazy-run"]').click();
    const loading = page.locator(".floating-error-banner-container")
      .getByRole("status", { name: "Loading conversation…", exact: true });
    const spinner = loading.locator("svg");
    await spinner.waitFor();
    assert.equal(await loading.innerText(), "");
    assert.equal(await page.locator(".workbench-module-status[role=status]").count(), 0);
    assert.equal(await spinner.evaluate(icon => getComputedStyle(icon).animationName), "spin");
    await requestStarted;
    assert.equal(requested, true);
    assert.equal(await composer.isVisible(), true, "the existing composer remains painted while the module loads");
    assert.equal(await composer.inputValue(), "Keep this landing draft");
    assert.equal(await composer.isDisabled(), true, "a pending navigation cannot submit a second landing request");
    assert.equal(await page.locator(".workbench").count(), 0);
    await page.evaluate(() => {
      window.bundleComposerFrames = [];
      window.sampleBundleComposer = true;
      const sample = () => {
        const landing = document.querySelector(".app-shell").classList.contains("landing-active");
        const box = document.querySelector(landing ? ".landing-screen .prompt-box-container" : ".workspace-view-wrapper .prompt-box-container");
        let opacity = box ? 1 : 0;
        for (let element = box; element; element = element.parentElement) {
          const style = getComputedStyle(element);
          opacity *= Number(style.opacity);
          if (style.visibility === "hidden" || style.display === "none") opacity = 0;
        }
        const visible = [...document.querySelectorAll(".prompt-box-container")].filter(element =>
          element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).length;
        window.bundleComposerFrames.push({ opacity, visible });
        if (window.sampleBundleComposer) requestAnimationFrame(sample);
      };
      sample();
    });
    release();
    await page.locator('.graph-canvas .react-flow__node[data-id="task"]').waitFor();
    await page.locator(".pane-bottom-chat textarea").waitFor();
    await loading.waitFor({ state: "detached" });
    await page.waitForTimeout(400);
    const frames = await page.evaluate(() => { window.sampleBundleComposer = false; return window.bundleComposerFrames; });
    assert.ok(frames.length > 1 && frames.every(frame => frame.opacity > 0.99 && frame.visible === 1),
      `the composer stays opaque and unique across a delayed handoff: ${JSON.stringify(frames)}`);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").waitFor();
    assert.equal(await page.locator(".landing-screen textarea").inputValue(), "Keep this landing draft");
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
});

test("opening a running conversation keeps the loading composer disabled without a Stop control", { timeout: 45_000 }, async () => {
  for (const { planType, draft } of [{ planType: "graph", draft: "" }, { planType: "serial", draft: "Keep this landing draft" }]) {
    const { context, page, errors } = await setupPage({ planType, running: true });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const mutations = [];
    page.on("request", request => {
      if (/\/api\/(control|plan_goal_stream|start_direct)$/.test(new URL(request.url()).pathname)) mutations.push(request.url());
    });
    await page.route(`**/${workbenchChunk().fileName}`, async route => {
      await gate;
      try { await route.continue(); } catch { /* A closed page cancels the request. */ }
    });
    try {
      await page.goto(origin, { waitUntil: "networkidle" });
      const composer = page.locator(".landing-screen textarea");
      await composer.fill(draft);
      await page.locator('[data-run-id="lazy-run"]').click();
      await page.getByRole("status", { name: "Loading conversation…", exact: true }).waitFor();
      assert.equal(await composer.inputValue(), draft);
      assert.equal(await composer.isDisabled(), true);
      const send = page.locator(".landing-screen .prompt-box-send-btn");
      assert.equal(await send.getAttribute("aria-label"), "Send message",
        "loading a running Run must not turn the retained send button into Stop");
      assert.equal(await send.isDisabled(), true);
      assert.equal(await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).count(), 0,
        "a retained landing draft must not expose a separate interrupt button either");
      release();
      await page.locator(".pane-bottom-chat textarea").waitFor();
      await page.locator(".landing-screen").waitFor({ state: "detached" });
      if (planType === "graph") {
        assert.equal(await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).count(), 0,
          "a running worker does not make the idle Planner composer active");
        await page.locator('.task-node[data-node-id="task"]').click();
      }
      await page.locator(".pane-bottom-chat").getByRole("button", { name: "Click to interrupt execution", exact: true }).waitFor();
      assert.deepEqual(mutations, [], "opening a conversation must not submit or interrupt its work");
      assert.deepEqual(errors, []);
    } finally {
      release();
      await context.close();
    }
  }
});

test("a failed workbench load preserves the draft without a reload button and logs the cause", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage();
  await page.route(`**/${workbenchChunk().fileName}`, route => route.fulfill({ status: 503, body: "Unavailable" }));
  const diagnostics = [];
  page.on("console", message => {
    if (message.type() === "error" && message.text().includes("Could not load conversation view")) diagnostics.push(message.text());
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Draft survives failure");
    await page.locator('[data-run-id="lazy-run"]').click();
    const alert = page.locator(".workbench-module-status[role=alert]");
    await alert.waitFor();
    assert.match(await alert.innerText(), /background tasks are unaffected/i);
    assert.equal(await alert.getByRole("button").count(), 0, "the banner must not offer a destructive page reload");
    assert.ok(diagnostics.some(message => message.includes(workbenchChunk().fileName)),
      "the original failing module URL must remain available in the console");
    assert.equal(await composer.isVisible(), true);
    assert.equal(await composer.inputValue(), "Draft survives failure");
    assert.deepEqual(errors, [], "a failed dynamic import must not crash the app");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".landing-screen textarea")?.disabled);
    assert.equal(await composer.isDisabled(), false, "the user can leave the failed navigation without reloading");
    assert.equal(await composer.inputValue(), "Draft survives failure");
  } finally { await context.close(); }
});

test("development source saves do not cache a temporarily empty module", { timeout: 30_000 }, async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "pi-n-source-save-")));
  const relative = "src/services/backend/repositories.js";
  const source = path.join(root, relative);
  let dev, watcherReady;
  const ready = new Promise(resolve => { watcherReady = resolve; });
  try {
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, 'export const localChangeCount = () => "Before save";');
    dev = await createServer({
      configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
      root, cacheDir: path.join(root, ".vite"), logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false },
      plugins: [{ name: "source-save-regression", configureServer(server) { server.watcher.once("ready", watcherReady); } }],
    });
    await dev.listen();
    await ready;
    const url = `http://127.0.0.1:${dev.httpServer.address().port}/${relative}`;
    const readCount = async () => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const module = await import(`data:text/javascript,${encodeURIComponent(await response.text())}`);
      return module.localChangeCount?.();
    };
    assert.equal(await readCount(), "Before save");
    // Model an editor truncating then rewriting a file. Only disposable source
    // is touched; the live checkout and its running dev server are left alone.
    await writeFile(source, "");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(await readCount(), "Before save", "serve the last complete module while the write is unfinished");
    await writeFile(source, 'export const localChangeCount = () => "After save";');
    const deadline = Date.now() + 5000;
    while (await readCount() !== "After save") {
      assert.ok(Date.now() < deadline, "the completed save must eventually invalidate the old module");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    await dev?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a late module cannot reopen a conversation after returning home", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await setupPage();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/${workbenchChunk().fileName}`, async route => {
    await gate;
    try { await route.continue(); } catch { /* Navigation can cancel the request. */ }
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="lazy-run"]').click();
    await page.getByRole("status", { name: "Loading conversation…", exact: true }).waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    release();
    await page.waitForTimeout(500);
    assert.equal(await page.locator(".workbench").count(), 0);
    assert.equal(await page.locator(".landing-screen textarea").isVisible(), true);
    await page.locator('[data-run-id="lazy-run"]').click();
    await page.locator('.graph-canvas .react-flow__node[data-id="task"]').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
});
