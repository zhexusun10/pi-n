import { runFixture } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { expect } from "@playwright/test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

let server;
let browser;

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-composer-commands", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "composer-commands-fixture", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith("/__commands")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, '<html><body><div id="root"></div><script type="module" src="/scripts/fixtures/composer-commands.tsx"></script></body></html>'));
      });
    } }] });
  await server.listen();
  browser = await connectOrLaunchBrowser();
});

after(async () => {
  await browser?.close();
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

test("composer model scope, slash completion, blocking and extension dialogs", async () => {
  const page = await browser.newPage();
  try {
    let pendingExecute;
    let standaloneCatalogs = 0;
    let events = [];
    const responses = [];
    const renames = [];
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    await routeFixtureApi(page, async route => {
      const request = route.request();
      const body = request.postDataJSON();
      let result = [];
      if (request.url().endsWith("/list_files")) result = { files: ["docs/app-notes.md", "src/App.tsx", "package.json", "README.md"] };
      if (request.url().endsWith("/list_skills")) result = { skills: [{ name: "demo", description: "Demo", path: "/demo", scope: "workspace" }] };
      if (request.url().endsWith("/provider_auth")) result = { providers: [], warning: null, models: ["one", "two"].map(id => ({ provider: "test", id, name: id, api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "minimal", "low", "high"], thinkingLevelFallbacks: {} })) };
      if (request.url().endsWith("/composer_rename")) {
        renames.push(body);
        result = {
          ...runFixture(body.runId, 2, { active: true, live: true, activity: ["nodeRunning"] }),
          title: body.title,
          originalGoal: "Original prompt", graph: { nodes: [{ id: "a", task: "t" }, { id: "b", task: "t" }], edges: [] },
          config: { repository: "/project", model: "test/one", thinkingLevel: "low", maxParallel: 2, maxFeedback: 2, autoApprove: true },
          plan: null,
          nodes: { a: { status: "running", revision: 1, head: null, instruction: "", error: null }, b: { status: "waiting", revision: 1, head: null, instruction: "", error: null } },
          executions: [],
          events: [],
          approved: true,
          paused: false,
          phase: "running",
          base: "",
          feedbackCounts: {},
        };
      }
      if (request.url().endsWith('/extension_command')) {
        standaloneCatalogs++;
        result = { instance: 'standalone', commands: [] };
      }
      if (request.url().endsWith("/composer_command")) {
        assert.equal(body.runId, "run-a");
        assert.equal(body.node, "a");
        assert.equal(body.executionId, "exec-a-A");
        if (body.operation === "catalog") result = { instance: "pi-instance", commands: [{ name: "extension", description: "Interactive extension" }, { name: "mcp", description: "MCP servers" }, { name: "tree" }] };
        if (body.operation === "poll") { result = events; events = []; }
        if (body.operation === "execute") {
          if (body.text === "/mcp" || body.text === "/mcp reconnect demo") {
            events.push({ type: "extension_ui_request", id: "mcp-status", method: "notify", message: body.text === "/mcp" ? "demo: connected (2 tools)" : "Reconnected to MCP server demo" });
            await route.fulfill({ json: { result: { disposition: "handled" } } });
            return;
          }
          assert.equal(body.text, "/extension");
          events.push({ type: "extension_ui_request", id: "choice", method: "select", title: "Choose action", options: ["Inspect", "Cancel"] });
          pendingExecute = route;
          return;
        }
        if (body.operation === "respond") {
          responses.push(body.response);
          if (body.response.id === "choice" && !body.response.cancelled) events.push({ type: "extension_ui_request", id: "input", method: "input", title: "Enter value" });
          else {
            if (!body.response.cancelled) events.push({ type: "extension_ui_request", id: "editor-text", method: "set_editor_text", text: "extension draft" });
            await pendingExecute.fulfill({ json: { result: { disposition: "handled" } } }); pendingExecute = undefined;
          }
        }
      }
      assert.ok(!request.url().endsWith("/save_config"), "slash changes must not save global defaults");
      await route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands`;
    await page.goto(base);
    const composer = page.locator("textarea").first();
    const submit = async text => { await composer.fill(text); await composer.press("Escape"); await composer.press("Enter"); };
    const output = async () => JSON.parse(await page.locator("output").textContent());
    // Both `/` and `@` cards omit the top-left header icon, exclude `/help`,
    // and keep `Tab` / `Esc` hints comfortably sized inside their keycaps.
    for (const trigger of ["/", "@"]) {
      await composer.fill(trigger);
      await page.locator(".prompt-box-suggestions-popover").waitFor();
      assert.equal(await page.locator(".suggestions-header-title svg").count(), 0, `${trigger} header must have no top-left icon`);
      if (trigger === "/") {
        const listText = await page.locator(".prompt-box-suggestions-list").innerText();
        assert.ok(!listText.includes("/help"), "/help must not appear in slash suggestions");
        assert.ok(listText.includes("/name"), "/name appears in main conversation slash suggestions");
      }
      const layout = await page.evaluate(() => {
        const headerEl = document.querySelector(".prompt-box-suggestions-header");
        const listEl = document.querySelector(".prompt-box-suggestions-list");
        const header = headerEl.getBoundingClientRect();
        const close = document.querySelector(".suggestions-header-close-btn").getBoundingClientRect();
        const kbds = [...document.querySelectorAll(".suggestions-header-hints .key-hint")].map(el => ({
          text: el.textContent.trim(),
          rect: el.getBoundingClientRect(),
          fontSize: parseFloat(getComputedStyle(el).fontSize),
          height: parseFloat(getComputedStyle(el).height),
        }));
        return {
          header,
          close,
          kbds,
          headerZIndex: getComputedStyle(headerEl).zIndex,
          listIsolation: getComputedStyle(listEl).isolation,
        };
      });
      assert.ok(layout.close.right <= layout.header.right, "close button stays inside header");
      assert.equal(layout.listIsolation, "isolate", "suggestions list isolates its stacking context from the animated header refresh icon");
      assert.ok(Number(layout.headerZIndex) >= 1, "suggestions header stacks above the scroller");
      for (const kbd of layout.kbds) {
        if (kbd.text === "Tab" || kbd.text === "Esc") {
          assert.ok(kbd.fontSize <= 10, `${kbd.text} font size stays compact (${kbd.fontSize})`);
          assert.ok(kbd.height - kbd.fontSize >= 7, `${kbd.text} does not press against its keycap border`);
        }
      }
      await composer.press("Escape");
      await page.locator(".prompt-box-suggestions-popover").waitFor({ state: "detached" });
    }
    // Slash and @ ranking prefer exact/stem/prefix matches over substring matches.
    await composer.fill("/co");
    await page.locator(".prompt-box-suggestions-list").waitFor();
    const slashCoTitles = await page.locator(".prompt-box-suggestion-item .suggestion-item-title").allInnerTexts();
    assert.deepEqual(slashCoTitles, ["/copy", "/compact", "/scoped-models"], "/co puts /copy first, ahead of /compact and substring /scoped-models");
    await composer.fill("/thinking l");
    const thinkingTitles = await page.locator(".prompt-box-suggestion-item .suggestion-item-title").allInnerTexts();
    assert.deepEqual(thinkingTitles, ["low", "minimal"], "/thinking l puts low before substring minimal");
    await composer.fill("@app");
    const atAppTitles = await page.locator(".prompt-box-suggestion-item .suggestion-item-title").allInnerTexts();
    assert.equal(atAppTitles[0], "App.tsx", "@app ranks exact stem App.tsx before prefix app-notes.md");
    await composer.fill("@src/App");
    const atPathTitles = await page.locator(".prompt-box-suggestion-item .suggestion-item-title").allInnerTexts();
    assert.deepEqual(atPathTitles, ["App.tsx"], "@src/App keeps path completion open and filters by path");
    await composer.press("Escape");
    await composer.fill("/model ");
    await page.getByText("test/two", { exact: true }).waitFor();
    await page.getByText("test/two", { exact: true }).click();
    await composer.press("Escape"); await composer.press("Enter");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    assert.equal((await output()).calls[0].scope.role, "planner");
    assert.equal((await output()).config.roleModels.planner.model, "test/two");
    await page.getByRole("button", { name: "关闭提示", exact: true }).click();
    await page.getByText("Switch mode").click();
    await submit("/thinking off");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 2);
    assert.equal((await output()).calls[1].scope.role, "nodeAgent");
    assert.equal((await output()).config.roleModels.nodeAgent.thinkingLevel, "off");
    for (const command of ["/quit", "/new", "/tree"]) {
      await submit(command);
      await page.locator('[role="alert"]').waitFor();
      assert.equal(await composer.inputValue(), command);
      assert.equal((await output()).calls.length, 2);
    }
    // Paths, unknown/unregistered slash text, and bare-only commands followed by prompt text
    // pass through as ordinary prompts instead of failing as invalid commands.
    const passthroughPrompts = [
      "/Users/jerry/Desktop/pi-n/src/App.tsx 请帮我看看",
      "/new/tree",
      "/login 接口返回 401",
      "/settings 页面白屏",
      "/session 超时了",
      "/dashboard 页面报错",
      "/mcp",
      "/extension",
      "/help",
    ];
    for (const [index, promptText] of passthroughPrompts.entries()) {
      await submit(promptText);
      const expectedCalls = 3 + index;
      await page.waitForFunction(expected => JSON.parse(document.querySelector("output").textContent).calls.length === expected, expectedCalls);
      assert.deepEqual((await output()).calls.at(-1), { prompt: promptText });
      assert.equal(await composer.inputValue(), "");
      assert.equal(await page.locator('[role="alert"]').count(), 0);
    }
    const callsAfterPassthrough = (await output()).calls.length;
    await submit("/name Before run");
    await page.locator('[role="alert"]').waitFor();
    assert.equal(renames.length, 0);
    assert.equal((await output()).calls.length, callsAfterPassthrough);
    const errorCard = page.locator('.prompt-command-popover[role="alert"]');
    assert.match(await errorCard.innerText(), /请先开始或打开一个对话/);
    const errorStyles = await errorCard.evaluate(el => {
      const btn = el.querySelector(".prompt-command-notice-close");
      return {
        color: getComputedStyle(el).color,
        btnColor: btn ? getComputedStyle(btn).color : "",
        btnBorderWidth: btn ? getComputedStyle(btn).borderTopWidth : "",
      };
    });
    assert.equal(errorStyles.color, "rgb(239, 68, 68)", "error popover uses bright danger red instead of dark red");
    assert.equal(errorStyles.btnColor, "rgb(114, 114, 114)", "close button uses neutral secondary color");
    assert.equal(errorStyles.btnBorderWidth, "0px", "close button is a borderless ghost button");
    assert.equal(await page.locator(".prompt-box-attachment-error").count(), 0);
    const errorBox = await errorCard.boundingBox();
    const composerBox = await page.locator(".prompt-box-container").boundingBox();
    assert.ok(errorBox.y + errorBox.height <= composerBox.y, "inactive-session errors float above the input");
    const beforeActive = standaloneCatalogs;
    await page.goto(`${base}?run=1&node=a&working`);
    // Node agent dialogs hide `/name` in suggestions and reject it when submitted.
    await composer.fill("/");
    await page.locator(".prompt-box-suggestions-popover").waitFor();
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("/name"));
    await composer.press("Escape");
    await submit("/name Should fail");
    await page.locator('.prompt-command-popover[role="alert"]').waitFor();
    assert.match(await page.locator('.prompt-command-popover[role="alert"]').innerText(), /节点对话框不支持 \/name/);
    assert.equal(renames.length, 0);
    // Main conversation (including Serial with `conversationModel`) allows `/name`.
    await page.goto(`${base}?run=1&node=a&conversationModel=1&working`);
    await submit("/name Custom Card Title");
    await page.locator('.prompt-command-popover[role="status"]').filter({ hasText: "已重命名对话：Custom Card Title" }).waitFor();
    assert.equal(renames.length, 1);
    assert.equal(renames[0].runId, "run-a");
    assert.equal(renames[0].title, "Custom Card Title");
    assert.equal((await output()).title, "Custom Card Title");
    await page.goto(`${base}?run=1&node=a&working`);
    await submit("/model test/two");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    const nodeResult = await output();
    assert.equal(nodeResult.calls[0].scope.node, "a");
    assert.equal(nodeResult.nodes.a.modelConfig.model, "test/two");
    assert.equal(nodeResult.nodes.b.modelConfig, undefined);
    assert.equal(nodeResult.config.model, "test/one");
    await submit("/mcp");
    await page.locator('.prompt-command-popover[role="status"]').filter({ hasText: "demo: connected (2 tools)" }).waitFor();
    await submit("/mcp reconnect demo");
    await page.locator('.prompt-command-popover[role="status"]').filter({ hasText: "Reconnected to MCP server demo" }).waitFor();
    assert.equal((await output()).calls.length, 1, "MCP controls do not become model prompts");
    await submit("/extension");
    await page.getByRole("button", { name: "Inspect", exact: true }).evaluate(button => { button.click(); button.click(); });
    const field = page.getByRole("textbox", { name: "Enter value" });
    await field.fill("test-response");
    await page.getByRole("button", { name: "提交", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("textarea").value === "extension draft");
    assert.deepEqual(responses, [
      { type: "extension_ui_response", id: "choice", value: "Inspect" },
      { type: "extension_ui_response", id: "input", value: "test-response" },
    ]);
    assert.equal((await output()).calls.length, 1, "extension command is not a user model prompt");
    await submit("/extension");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("textarea").value === "");
    assert.deepEqual(responses[2], { type: "extension_ui_response", id: "choice", cancelled: true });
    assert.equal(responses.length, 3, "a same-tick double click must never answer the following dialog");
    assert.equal(standaloneCatalogs, beforeActive, 'an active Agent supplies the command catalog without starting a standalone worker');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("Esc keeps slash suggestions closed while typing until a fresh slash", async () => {
  const page = await browser.newPage();
  try {
    await routeFixtureApi(page, route => {
      const command = route.request().url().split("/").at(-1);
      const result = command === "list_files" ? { files: [] } : command === "list_skills" ? { skills: [] }
        : command === "provider_auth" ? { providers: [], models: [] } : { instance: "host", commands: [] };
      return route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator("textarea").first();
    const menu = page.locator(".prompt-box-suggestions-popover");
    await composer.press("/");
    await expect(menu).toBeVisible();
    await composer.press("Escape");
    await expect(menu).toHaveCount(0);
    await page.keyboard.type("project");
    await expect(menu).toHaveCount(0);
    await expect(composer).toHaveValue("/project");
    await composer.press("Enter");
    await expect(page.locator("output")).toContainText('"prompt":"/project"');
    await expect(composer).toHaveValue("");
    await composer.press("/");
    await expect(menu).toBeVisible();
    await composer.press("Escape");
    await composer.press("Backspace");
    await composer.press("/");
    await expect(menu).toBeVisible();
  } finally { await page.close(); }
});

test("explicit /goal tasks survive paste and draft restoration; other pasted and quoted slashes stay literal", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const probes = [];
  try {
    await routeFixtureApi(page, route => {
      const command = route.request().url().split("/").at(-1);
      if (["extension_command", "composer_command", "list_skills"].includes(command)) probes.push(command);
      const result = command === "list_files" ? { files: [] } : command === "list_skills" ? { skills: [] }
        : command === "provider_auth" ? { providers: [], models: [] }
        : { instance: "host", commands: [{ name: "goal", source: "extension" }] };
      return route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&intent=1`);
    const input = page.locator("textarea").first();
    const menu = page.locator(".prompt-box-suggestions-popover");
    // Use the browser paste/input sequence without disturbing the system clipboard.
    const paste = text => input.evaluate((el, data) => {
      el.focus();
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", data);
      if (!el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))) return;
      el.setRangeText(data, el.selectionStart, el.selectionEnd, "end");
      el.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data, bubbles: true }));
    }, text);
    const expected = [];
    for (const text of ["/goal", "/model", "/skill:demo", "/fast on", "/goal\nExplain this"]) {
      await paste(text);
      await expect(input).toHaveValue(text);
      await expect(menu).toHaveCount(0);
      expected.push({ prompt: await input.inputValue(), literalSlash: true });
      await input.press("Enter");
      await expect(input).toHaveValue("");
    }
    for (const text of ["Discuss /goal", "Quoted:\n/goal", "/goal是什么意思", "/goal，为什么", "  /goal discuss", "/goal\nexplain"]) {
      await input.fill(text);
      await expect(menu).toHaveCount(0);
      expected.push({ prompt: text.trim(), ...(text.trim().startsWith("/") ? { literalSlash: true } : {}) });
      await input.press("Enter");
      await expect(input).toHaveValue("");
    }
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, expected);
    assert.deepEqual(probes, []);
    const sendGoal = async prompt => {
      await expect(input).toHaveValue(prompt);
      await input.press("Enter");
      await expect(input).toHaveValue("");
      expected.push({ prompt });
      assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, expected);
    };
    await input.pressSequentially("/go");
    await page.getByText("/goal", { exact: true }).click();
    await expect(input).toHaveValue("/goal ");
    // The controlled draft outlives the composer's original slash keystroke.
    const toggle = page.getByRole("button", { name: "Toggle composer" });
    await toggle.click();
    await expect(input).toHaveCount(0);
    await toggle.click();
    await expect(input).toHaveValue("/goal ");
    // Paste immediately into the restored draft. End scrolls on macOS and
    // must not be needed to put the caret after the command.
    await expect(input).toBeFocused();
    await paste("你来执行第一阶段");
    await sendGoal("/goal 你来执行第一阶段");
    await paste("/goal verify it");
    await sendGoal("/goal verify it");
    await input.pressSequentially("/go");
    await expect(menu).toBeVisible();
    await input.selectText();
    await paste("/goal replaced");
    await sendGoal("/goal replaced");
    await input.pressSequentially("/goal");
    await expect(menu.getByText("/goal", { exact: true })).toBeVisible();
    await input.press("Tab");
    await expect(input).toHaveValue("/goal ");
    await page.keyboard.insertText("执行第一阶段");
    await sendGoal("/goal 执行第一阶段");
    // Pasted goals must still pass command validation, never queue as prose.
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&working=1&intent=1`);
    await paste("/goal wait for idle");
    await page.locator(".prompt-box-send-btn").click();
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("/goal");
    await expect(input).toHaveValue("/goal wait for idle");
    await expect(page.locator("output")).toContainText('"calls":[]');
  } finally { await context.close(); }
});

test("/goal has no Pi badge, starts a real turn and stays out of Compile nodes", async () => {
  const page = await browser.newPage();
  try {
    let enabled = true;
    const executed = [];
    await routeFixtureApi(page, route => {
      const command = route.request().url().split("/").at(-1);
      const body = route.request().postDataJSON();
      let result = command === "list_files" ? { files: [] } : command === "list_skills" ? { skills: [] }
        : command === "provider_auth" ? { providers: [], models: [] } : {};
      if (command === "extension_command" || command === "composer_command") {
        if (body.operation === "catalog") result = { instance: "host", commands: enabled ? [{ name: "goal", source: "extension" }] : [] };
        if (body.operation === "execute") executed.push(body.text);
      }
      return route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands`;
    const composer = page.locator("textarea").first();
    const goal = page.locator(".suggestion-item-title").getByText("/goal", { exact: true });
    for (const suffix of ["", "?run=1", "?run=1&node=task&conversationModel=1"]) {
      await page.goto(base + suffix);
      await composer.fill("/");
      await expect(goal).toBeVisible();
      await expect(page.locator(".suggestion-item-badge.command")).toHaveCount(0);
      await goal.click();
      await expect(composer).toHaveValue("/goal ");
      await expect(composer).toBeFocused();
      await page.keyboard.insertText("verify this");
      await expect(composer).toHaveValue("/goal verify this");
      await composer.press("Enter");
      await expect(page.locator("output")).toContainText('"prompt":"/goal verify this"');
    }
    for (const suffix of ["?run=1&node=a", ""]) {
      enabled = Boolean(suffix);
      await page.goto(base + suffix);
      await composer.fill("/");
      await expect(page.getByText("/model", { exact: true })).toBeVisible();
      await expect(goal).toHaveCount(0);
      await composer.fill("/goal verify this");
      await composer.press("Enter");
      await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText(enabled ? "Planner" : "pi-goal-rail");
      await expect(page.locator("output")).toContainText('"calls":[]');
    }
    assert.deepEqual(executed, []);
  } finally { await page.close(); }
});

test("web search login completes from a slash query or partial extension argument", async () => {
  const page = await browser.newPage();
  try {
    const executed = [];
    await routeFixtureApi(page, route => {
      const command = route.request().url().split("/").at(-1);
      const body = route.request().postDataJSON();
      let result = command === "list_files" ? { files: [] } : command === "list_skills" ? { skills: [] }
        : command === "provider_auth" ? { providers: [], models: [] } : {};
      if (command === "extension_command") {
        if (body.operation === "catalog") result = { instance: "host", commands: [{ name: "pi-better-web-search", source: "extension" }] };
        else if (body.operation === "execute") executed.push(body.text);
        else if (body.operation === "poll") result = { status: "complete", events: [] };
      }
      return route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator("textarea").first();
    const login = "/pi-better-web-search login";
    for (const query of ["/login", "/pi-better-web-search l"]) {
      await composer.fill(query);
      await expect(page.getByText(login, { exact: true })).toBeVisible();
      await composer.press("Tab");
      await expect(composer).toHaveValue(login);
      await expect(page.locator(".prompt-box-suggestions-popover")).toHaveCount(0);
      await composer.press("Enter");
      await expect(composer).toHaveValue("");
    }
    assert.deepEqual(executed, [login, login]);
    await expect(page.locator("output")).toContainText('"calls":[]');
  } finally { await page.close(); }
});

test('missing timeout commands explain availability and never become prompts', async () => {
  const page = await browser.newPage({ locale: 'en-US' });
  try {
    const executions = [];
    const released = [];
    let available = false;
    let fail = false;
    await routeFixtureApi(page, async route => {
      const request = route.request();
      const body = request.postDataJSON();
      let result = [];
      if (request.url().endsWith('/pi_extensions')) {
        available = true;
        result = { globalDirectory: '/pi', extensions: [], codeMode: 'off' };
      }
      if (request.url().endsWith('/extension_command')) {
        if (body.operation === 'catalog') {
          if (fail) return route.fulfill({ status: 400, json: { error: 'unavailable' } });
          const instance = body.draftId ?? (available ? 'home:new' : 'home:old');
          result = { instance, draftId: instance, commands: instance === 'home:new' ? [{ name: 'timeout', source: 'extension' }] : [] };
        }
        if (body.operation === 'release') released.push(body.instance);
        if (body.operation === 'execute') executions.push(body.text);
        if (body.operation === 'poll') result = { events: [], status: 'complete' };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator('textarea').first();
    const alert = page.locator('.prompt-command-popover[role="alert"]');
    for (const command of ['/bg', '/timeout']) {
      await composer.fill(command);
      await composer.press('Escape');
      await composer.press('Enter');
      await expect(alert).toContainText(command);
      await expect(alert).toContainText('pi-simple-timeout');
      if (command === '/bg') await expect(alert).toContainText('Code Mode scripts');
      else await expect(alert).not.toContainText('Code Mode');
    }
    fail = true;
    await composer.fill('/timeout 45s');
    await composer.press('Enter');
    await expect(alert).toContainText(/Could not load extension commands/);
    assert.deepEqual(executions, []);
    fail = false;
    await page.getByRole('button', { name: 'Disable fixture extension' }).click();
    await expect.poll(() => released).toEqual(['home:old']);
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
    assert.deepEqual(executions, ['/timeout 45s']);
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
  } finally { await page.close(); }
});

test('background Bash commands never fall back to another job registry while working', async () => {
  const page = await browser.newPage();
  try {
    let connected = false;
    const commands = [{ name: 'bg', source: 'extension', description: 'Background jobs' }];
    const executions = [];
    let standalone = 0;
    let notices = [];
    await routeFixtureApi(page, async route => {
      const request = route.request();
      const body = request.postDataJSON();
      const active = request.url().endsWith('/composer_command');
      let result = [];
      if (active || request.url().endsWith('/extension_command')) {
        if (active) assert.equal(body.executionId, 'exec-a-A');
        else standalone++;
        if (body.operation === 'catalog') result = active && !connected ? null : { instance: active ? 'original' : 'temporary', commands };
        if (body.operation === 'execute') {
          executions.push([body.instance, body.text]);
          notices = [{ type: 'extension_ui_request', method: 'notify', message: 'job-list' }];
        }
        if (body.operation === 'poll') { result = notices; notices = []; }
      }
      await route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&node=a&working`;
    await page.goto(base);
    const composer = page.locator('textarea').first();
    await composer.fill('/bg on');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText('Direct');
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
    assert.deepEqual(executions, []);
    await page.goto(`${base}&conversationModel`);
    await composer.fill('/bg');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toBeVisible();
    assert.deepEqual(executions, []);
    connected = true;
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText('job-list');
    assert.deepEqual(executions, [['original', '/bg']]);
    commands.length = 0; // Disabled or unloaded while the Run is still active.
    await composer.fill('/bg stop 1234567890abcdef');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toBeVisible();
    assert.deepEqual(executions, [['original', '/bg']]);
    assert.equal(standalone, 0, 'a missing live catalog must not even start another worker');
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
  } finally { await page.close(); }
});

test("standalone extension commands work before a conversation and follow the selected project", { timeout: 30_000 }, async () => {
  for (const suffix of ["", "?run=1"]) {
    const page = await browser.newPage();
    try {
      const jobs = new Map();
      const saved = [];
      const cancelled = [];
      const commands = ["custom-help", "provider-preferences", "api-options", "mcp", "custom-settings"].map(name => ({ name, source: "extension" }));
      let liveRequests = 0;
      await routeFixtureApi(page, async route => {
        const url = route.request().url();
        const body = route.request().postDataJSON();
        let result = [];
        if (url.endsWith("/list_files")) result = { files: [] };
        if (url.endsWith("/list_skills")) result = { skills: [] };
        if (url.endsWith("/provider_auth")) result = { providers: [], models: [] };
        if (url.endsWith("/composer_command")) {
          liveRequests++;
          await route.fulfill({ status: 400, json: { error: "Pi session is not active" } });
          return;
        }
        if (url.endsWith("/extension_command")) {
          assert.equal(body.runId, undefined, "standalone commands have no Run owner");
          assert.ok(["/project", "/other-project"].includes(body.repository));
          if (body.operation === "catalog") result = { instance: "standalone-host", commands: body.repository === "/project" ? commands : [{ name: "other-project-settings", source: "extension" }] };
          else {
            assert.equal(body.instance, "standalone-host");
            if (body.operation === "execute") {
              const custom = body.text === "/custom-settings";
              jobs.set(body.commandId, { repository: body.repository, status: custom ? "pending" : "complete", events: [custom
                ? { type: "extension_ui_request", id: "choice", method: "select", title: "Custom settings", options: ["Inspect"] }
                : { type: "extension_ui_request", id: "info", method: "notify", message: body.text === "/mcp" ? `MCP project: ${body.repository}` : "Custom extension help" }] });
              result = {};
            } else {
              const job = jobs.get(body.commandId);
              assert.ok(job);
              assert.equal(body.repository, job.repository, "replies stay pinned to the original project");
              if (body.operation === "poll") { result = { status: job.status, events: job.events }; job.events = []; }
              if (body.operation === "respond") {
                if (body.response.id === "choice") job.events.push({ type: "extension_ui_request", id: "value", method: "input", title: "Custom value" });
                else { saved.push(body.response.value); job.status = "complete"; job.events.push({ type: "extension_ui_request", id: "saved", method: "notify", message: "Custom setting saved" }); }
                result = { accepted: true };
              }
              if (body.operation === "cancel") { if (job.status === "pending") { cancelled.push(body.repository); job.status = "cancelled"; } result = {}; }
            }
          }
        }
        await route.fulfill({ json: { result } });
      });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands${suffix}`);
      const composer = page.locator("textarea").first();
      await composer.fill("/");
      for (const command of commands) await expect(page.locator(".suggestion-item-title").filter({ hasText: `/${command.name}` })).toBeVisible();
      const submit = async text => { await composer.fill(text); await composer.press("Escape"); await composer.press("Enter"); };
      await submit("/custom-help");
      await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText("Custom extension help");
      await submit("/mcp");
      await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText("MCP project: /project");
      await submit("/custom-settings");
      await page.getByRole("button", { name: "Inspect", exact: true }).click();
      await page.getByRole("textbox", { name: "Custom value" }).fill("custom-browser-value");
      await page.getByRole("button", { name: "提交", exact: true }).click();
      await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText("Custom setting saved");
      assert.deepEqual(saved, ["custom-browser-value"]);
      assert.equal(liveRequests, 0, "idle composers do not probe the Run for a live process");
      assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, [], "configuration creates no model prompt or conversation");
      await submit("/custom-settings");
      await page.getByRole("button", { name: "Inspect", exact: true }).click();
      await expect(page.getByRole("textbox", { name: "Custom value" })).toBeVisible();
      await page.getByRole("button", { name: "Switch project", exact: true }).click();
      await expect.poll(() => cancelled).toEqual(["/project"]);
      await expect(page.getByRole("textbox", { name: "Custom value" })).toHaveCount(0);
      await expect(composer).toBeEnabled();
      await composer.fill("/");
      await expect(page.locator(".suggestion-item-title").filter({ hasText: "/other-project-settings" })).toBeVisible();
      assert.equal(await page.locator(".suggestion-item-title").filter({ hasText: "/custom-settings" }).count(), 0);
      assert.equal(saved.length, 1, "project changes cancel pending entry");
    } finally {
      await page.close();
    }
  }
});

test("standalone commands follow the home model and show only the extension notice", async () => {
  const page = await browser.newPage();
  try {
    const executed = [];
    await routeFixtureApi(page, async route => {
      const { operation, model, home, draftId, mode, instance } = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith("/provider_auth")) result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        if (operation === "catalog") result = { instance: draftId ?? `home:${mode}`, draftId: draftId ?? `home:${mode}`, commands: [{ name: "codex-fast", source: "extension" }] };
        if (operation === "execute") executed.push({ model, home, instance });
        if (operation === "poll") {
          const times = executed.filter(call => call.instance === instance).length;
          result = { status: "complete", events: [{ method: "notify", message: `Fast mode ${times === 2 ? 'disabled' : 'enabled'} (${executed.at(-1).model}).` }] };
        }
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator("textarea").first();
    const notice = page.locator('.prompt-command-popover[role="status"]');
    for (const [button, expected] of [[null, "enabled (test/one)"], ["Apply newer settings", "disabled (test/two)"], ["Switch mode", "enabled (test/one)"]]) {
      if (button) await page.getByRole("button", { name: button, exact: true }).click();
      await composer.fill("/codex-fast");
      await composer.press("Escape");
      await composer.press("Enter");
      await expect(notice).toHaveText(`Fast mode ${expected}.`);
    }
    assert.deepEqual(executed, [{ model: "test/one", home: true, instance: "home:graph" },
      { model: "test/two", home: true, instance: "home:graph" }, { model: "test/one", home: true, instance: "home:serial" }]);
    const send = async text => { await composer.fill(text); await composer.press('Enter'); await expect(composer).toHaveValue(''); };
    const switchProject = () => page.getByRole('button', { name: 'Switch project', exact: true }).click();
    await switchProject();
    await send('other');
    await switchProject();
    await send('first');
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls,
      [{ prompt: 'other' }, { prompt: 'first', extensionDraftId: 'home:serial' }]);
  } finally { await page.close(); }
});

test('Fast bolt toggles independently to the left of OpenAI/Codex models without submitting the draft', async () => {
  const page = await browser.newPage();
  try {
    let enabled = true;
    const modes = new Map([['run-b', 'ultra']]);
    const executions = [];
    let firstToggle;
    let holdStatus = false;
    let pendingStatus;
    const models = ['openai', 'openai-codex', 'other'].map(provider => ({
      provider, id: 'gpt', name: 'GPT', api: 'mock', available: true, contextWindow: 1000,
      thinkingLevels: ['low', 'high'], thinkingLevelFallbacks: {},
    }));
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const body = route.request().postDataJSON();
      let result = {};
      if (url.endsWith('/provider_auth')) result = { models, providers: [], warning: null };
      if (url.endsWith('/pi_extensions')) {
        if (body.operation === 'set_enabled') {
          enabled = false;
          result = { extensions: [{ id: 'pi-n:fast', enabled }] };
        } else {
          assert.equal(body.operation, 'fast_status');
          if (holdStatus) { pendingStatus = route; return; }
          result = { mode: enabled ? modes.get(body.runId ?? body.draftId) ?? 'off' : null };
        }
      }
      if (url.endsWith('/extension_command') || url.endsWith('/composer_command')) {
        const home = url.endsWith('/extension_command');
        if (!home) assert.equal(body.planningId, 'plan-A');
        if (body.operation === 'catalog') result = {
          instance: home ? 'home:draft' : 'live', draftId: home ? 'home:draft' : undefined,
          commands: ['fast', 'ultra'].map(name => ({ name, source: 'extension' })),
        };
        if (body.operation === 'execute') {
          const scope = body.runId ?? body.draftId;
          executions.push([scope, body.text]);
          modes.set(scope, body.text === '/fast off' ? 'off' : body.text === '/ultra' ? 'ultra' : 'fast');
          if (executions.length === 1) { firstToggle = route; return; }
        }
        if (body.operation === 'poll') {
          const events = [{ method: 'notify', notifyType: 'info', message: 'Fast mode changed' }];
          result = home ? { status: 'complete', events } : events;
        }
      }
      await route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands`;
    const composer = page.locator('textarea').first();
    const pill = page.getByTestId('composer-model-selector');
    const toggle = page.getByTestId('composer-fast-toggle');
    const bolt = toggle.locator('svg');
    const submit = async text => {
      await composer.fill(text);
      await composer.press('Escape');
      await composer.press('Enter');
      await expect(composer).toHaveValue('');
    };
    await page.goto(base);
    const switchMode = page.getByRole('button', { name: 'Switch mode' });
    await switchMode.click(); // Direct supplies the shared model, but defaults to low instead of high.
    await submit('/model openai/gpt');
    await expect(bolt).toHaveCSS('fill', 'none');
    await expect(bolt).toHaveCSS('stroke', 'rgb(0, 0, 0)');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const layout = await toggle.evaluate(el => {
      const picker = document.querySelector('.prompt-box-model-picker');
      const model = picker.querySelector('button').getBoundingClientRect();
      const target = el.getBoundingClientRect();
      return { adjacent: el.nextElementSibling === picker, target, model };
    });
    assert.ok(layout.adjacent && layout.target.right <= layout.model.left);
    const name = pill.locator('.prompt-box-model-trigger-name');
    const label = await name.boundingBox();
    await expect(pill).toContainText('low');
    holdStatus = true;
    await switchMode.click();
    await expect(pill).toContainText('high');
    await expect.poll(() => Boolean(pendingStatus)).toBe(true);
    assert.equal(await toggle.count(), 1, 'the default Fast preview stays in place during verification');
    await expect(toggle).toBeDisabled();
    assert.deepEqual(await name.boundingBox(), label, 'a different thinking level must not shift the shared model name');
    holdStatus = false;
    await pendingStatus.fulfill({ json: { result: { mode: 'off' } } });
    pendingStatus = undefined;
    await expect(toggle).toBeEnabled();
    assert.deepEqual(await name.boundingBox(), label);
    const icon = await bolt.boundingBox();
    assert.equal(icon.width, 12);
    assert.equal(icon.height, 12);
    const offset = (icon.y + icon.height / 2) - (label.y + label.height / 2);
    assert.ok(Math.abs(offset) < 0.1, `expected vertically centered bolt, got ${offset}px offset`);
    await expect(pill).toHaveCSS('padding-left', '10px');
    await toggle.hover();
    await toggle.evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
    await expect(toggle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    assert.equal(await toggle.getAttribute('title'), null);
    await composer.fill('keep this draft');
    await expect(toggle).toHaveCSS('cursor', 'pointer');
    await toggle.click();
    await expect.poll(() => Boolean(firstToggle)).toBe(true);
    await expect(toggle).toBeDisabled();
    await expect(toggle).toHaveCSS('cursor', 'pointer');
    await firstToggle.fulfill({ json: { result: {} } });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveCSS('cursor', 'pointer');
    await expect(bolt).toHaveCSS('fill', 'rgb(0, 0, 0)');
    await expect(composer).toHaveValue('keep this draft');
    await expect(composer).toBeFocused();
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText('Fast mode changed')).toHaveCount(0);
    assert.deepEqual(executions, [['home:draft', '/fast on']]);
    await submit('/model other/gpt');
    await expect(toggle).toHaveCount(0);
    await submit('/model openai-codex/gpt');
    await expect(bolt).toHaveCSS('fill', 'rgb(0, 0, 0)');
    await submit('/fast off');
    await expect(bolt).toHaveCSS('fill', 'none');
    await page.goto(`${base}?run&working`);
    await submit('/model openai-codex/gpt');
    await expect(bolt).toHaveCSS('fill', 'none');
    await page.getByRole('button', { name: 'Switch run' }).click();
    await expect(toggle).toHaveAccessibleName('Ultra Fast');
    await expect(bolt).toHaveCSS('fill', 'rgb(0, 0, 0)');
    await toggle.press('Space');
    await expect(bolt).toHaveCSS('fill', 'none');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    assert.deepEqual(executions.at(-1), ['run-b', '/fast off']);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    assert.deepEqual(executions.at(-1), ['run-b', '/fast on']);
    await expect(toggle).toBeEnabled();

    // Hold verification across a remount and an in-place scope change. Each
    // preview must use its own last mode, without dimming or accepting clicks.
    holdStatus = true;
    const remount = page.getByRole('button', { name: 'Toggle composer' });
    await remount.click();
    await remount.click();
    const checkPreview = async (run, pressed, confirmed) => {
      await expect.poll(() => pendingStatus?.request().postDataJSON().runId).toBe(run);
      await expect(toggle).toHaveAttribute('aria-pressed', String(pressed));
      await expect(toggle).toBeDisabled();
      const preview = await toggle.elementHandle();
      assert.equal(await preview.evaluate(el => getComputedStyle(el).opacity), '1');
      await pendingStatus.fulfill({ json: { result: { mode: confirmed } } });
      pendingStatus = undefined;
      await expect(toggle).toBeEnabled();
      await expect(toggle).toHaveAttribute('aria-pressed', String(confirmed !== 'off'));
      assert.ok(await preview.evaluate(el => el.isConnected), 'verification keeps the same lightning button');
    };
    await checkPreview('run-b', true, 'fast');
    await page.getByRole('button', { name: 'Switch run' }).click();
    await checkPreview('run-a', false, 'ultra');
    await expect(toggle).toHaveAccessibleName('Ultra Fast');

    // Returning to B must keep its solid bolt through a failed status read.
    await page.getByRole('button', { name: 'Switch run' }).click();
    await expect.poll(() => pendingStatus?.request().postDataJSON().runId).toBe('run-b');
    const returningBolt = await toggle.elementHandle();
    const failedStatus = pendingStatus;
    pendingStatus = undefined;
    await failedStatus.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    await checkPreview('run-b', true, 'fast');
    assert.ok(await returningBolt.evaluate(el => el.isConnected), 'retry never removes the confirmed bolt');
    await expect(toggle).toHaveAccessibleName('Fast');
    assert.deepEqual(executions.at(-1), ['run-b', '/fast on']);
    holdStatus = false;
    await page.getByRole('button', { name: 'Disable fixture extension' }).click();
    await expect(toggle).toHaveCount(0);
    await expect(pill).toBeVisible();
  } finally { await page.close(); }
});

test('idle /timeout uses the shared Direct and Planner Run or a specific Compile session', async () => {
  const page = await browser.newPage();
  try {
    const executions = [];
    let catalogMode;
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith('/provider_auth')) result = { providers: [], models: [] };
      if (route.request().url().endsWith('/extension_command')) {
        if (body.operation === 'catalog') {
          catalogMode = body.mode;
          result = { instance: 'host', commands: [{ name: 'timeout', source: 'extension' }] };
        }
        if (body.operation === 'execute') executions.push([body.timeoutRunId, body.nodeScope, body.timeoutNodeSessionId, catalogMode, body.mode]);
        if (body.operation === 'poll') result = { status: 'complete', events: [] };
      }
      await route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1`;
    const composer = page.locator('textarea').first();
    for (const suffix of ['&conversationModel', '&conversationModel&node=task', '&node=a&nodeSessionId=session-a', '&node=b']) {
      await page.goto(base + suffix);
      if (suffix.includes('node=task')) await page.getByRole('button', { name: 'Switch mode' }).click();
      await composer.fill('/timeout 90s');
      await composer.press('Escape');
      await composer.press('Enter');
      if (suffix === '&node=b') await expect(page.locator('.prompt-command-popover[role="alert"]')).toBeVisible();
      else await expect(composer).toHaveValue('');
      assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
    }
    assert.deepEqual(executions, [
      ['run-a', false, undefined, 'graph', 'graph'],
      ['run-a', false, undefined, 'serial', 'serial'],
      ['run-a', true, 'session-a', 'graph', 'graph'],
    ]);
  } finally { await page.close(); }
});

test('Fast in an idle Compile composer targets its Run and never sends a model prompt', async () => {
  const page = await browser.newPage();
  try {
    const executions = [];
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith('/provider_auth')) result = { providers: [], models: [] };
      if (route.request().url().endsWith('/extension_command')) {
        if (body.operation === 'catalog') result = { instance: 'host', commands: [{ name: 'fast', source: 'extension' }] };
        if (body.operation === 'execute') executions.push([body.text, body.fastRunId]);
        if (body.operation === 'poll') result = { status: 'complete', events: [] };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run`);
    const composer = page.locator('textarea').first();
    await composer.fill('/ultra');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.getByText(/pi-n-fast/)).toBeVisible();
    for (const action of [null, 'Switch run', 'Switch node']) {
      if (action) await page.getByRole('button', { name: action }).click();
      await composer.fill('/fast');
      await composer.press('Escape');
      await composer.press('Enter');
      await expect(composer).toHaveValue('');
    }
    assert.deepEqual(executions, [['/fast', 'run-a'], ['/fast', 'run-b'], ['/fast', undefined]]);
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
  } finally { await page.close(); }
});

test('home menu browsing never binds an ordinary message to a disposable process', async () => {
  const page = await browser.newPage();
  try {
    const catalogs = [];
    let expired = false;
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith('/provider_auth')) result = { providers: [], models: [] };
      if (route.request().url().endsWith('/extension_command') && body.operation === 'catalog') {
        catalogs.push(body);
        const instance = body.draftId ?? `home:${catalogs.length}`;
        result = body.draftId && expired ? { draftExpired: true } : {
          instance, draftId: instance, commands: [{ name: `preview-${catalogs.length}`, source: 'extension' }],
        };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator('textarea').first();
    await composer.fill('/');
    await expect(page.getByText('/preview-1', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '刷新指令', exact: true }).click();
    await expect(page.getByText('/preview-2', { exact: true })).toBeVisible();
    assert.equal(catalogs[1].refresh, true);
    expired = true;
    await composer.fill('normal message');
    await composer.press('Enter');
    const calls = async () => JSON.parse(await page.locator('output').textContent()).calls;
    await expect.poll(calls).toEqual([{ prompt: 'normal message' }]);
    await composer.fill('/');
    await expect(page.getByText('/preview-4', { exact: true })).toBeVisible();
    assert.equal(catalogs[2].draftId, 'home:1');
    assert.equal(catalogs[3].draftId, undefined, 'a menu-only process may be rediscovered after eviction');
  } finally { await page.close(); }
});

test("extension catalogs show loading and retry, refresh selections and reject stale results", { timeout: 30_000 }, async () => {
  const page = await browser.newPage({ locale: 'zh-CN' });
  try {
    const reads = [];
    page.setDefaultTimeout(5_000);
    let disabled = false;
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const body = route.request().postDataJSON();
      if (url.endsWith('/extension_command')) { reads.push(route); return; }
      if (url.endsWith('/pi_extensions')) {
        assert.equal(body.operation, 'set_enabled');
        disabled = true;
        await route.fulfill({ json: { result: { globalDirectory: '/pi', extensions: [{ id: 'fixture-extension', name: 'Fixture', path: '/pi/fixture.ts', enabled: false }] } } });
        return;
      }
      const result = url.endsWith('/list_files') ? { files: [] } : url.endsWith('/list_skills') ? { skills: [] }
        : url.endsWith('/provider_auth') ? { providers: [], models: [] } : {};
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator('textarea').first();
    await composer.fill('/');
    await expect.poll(() => reads.length).toBe(1);
    const refreshButton = page.getByRole('button', { name: '刷新指令', exact: true });
    await expect(refreshButton).toBeDisabled();
    await expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    await expect(refreshButton.locator('svg')).toHaveClass(/spin-icon/);
    await expect(page.locator('.prompt-box-suggestions-list')).not.toContainText('正在读取扩展指令');
    await reads[0].fulfill({ status: 503, json: { error: 'Temporary host failure' } });
    await expect(refreshButton).toBeEnabled();
    await expect(refreshButton.locator('svg')).not.toHaveClass(/spin-icon/);
    await expect(page.locator('.prompt-box-suggestions-list [role="status"]')).toContainText('扩展指令加载失败');
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => reads.length).toBe(2);
    await reads[1].fulfill({ json: { result: { instance: 'host', commands: [{ name: 'totally-custom-extension', description: 'User installed command', source: 'extension' }] } } });
    await expect(page.getByText('/totally-custom-extension', { exact: true })).toBeVisible();
    assert.equal(await page.getByText('/pi-better-web-search', { exact: true }).count(), 0);
    assert.equal(await page.getByText('/pi-better-web-search login', { exact: true }).count(), 0);
    assert.equal(await page.getByText('/mcp', { exact: true }).count(), 0, 'unloaded extensions get no synthetic entries');
    await page.getByRole('button', { name: '刷新指令', exact: true }).click();
    await expect.poll(() => reads.length).toBe(3);
    await page.getByRole('button', { name: 'Disable fixture extension', exact: true }).evaluate(button => button.click());
    await expect.poll(() => disabled).toBe(true);
    await expect.poll(() => reads.length).toBe(4);
    await reads[3].fulfill({ json: { result: { instance: 'host', commands: [{ name: 'another-extension', source: 'extension' }] } } });
    await expect(page.getByText('/another-extension', { exact: true })).toBeVisible();
    await reads[2].fulfill({ json: { result: { instance: 'host', commands: [{ name: 'totally-custom-extension', source: 'extension' }] } } });
    await expect(page.getByText('/totally-custom-extension', { exact: true })).toHaveCount(0);
    await expect(page.getByText('/another-extension', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Switch project', exact: true }).evaluate(button => button.click());
    await expect.poll(() => reads.length).toBe(5);
    assert.equal(reads[4].request().postDataJSON().repository, '/other-project');
    await expect(page.getByText('/another-extension', { exact: true })).toHaveCount(0);
    await reads[4].fulfill({ json: { result: { instance: 'host', commands: [{ name: 'project-command', source: 'extension' }] } } });
    await expect(page.getByText('/project-command', { exact: true })).toBeVisible();
  } finally { await page.close(); }
});

test("arbitrary extension dialogs support filtering, keyboard selection, IME and cancellation", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  try {
    const jobs = new Map();
    const replies = [];
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const body = route.request().postDataJSON();
      let result = url.endsWith('/list_files') ? { files: [] } : url.endsWith('/list_skills') ? { skills: [] }
        : url.endsWith('/provider_auth') ? { providers: [], models: [] } : {};
      if (url.endsWith('/extension_command')) {
        if (body.operation === 'catalog') result = { instance: 'host', commands: [{ name: 'choose-workspace', source: 'extension' }] };
        if (body.operation === 'execute') jobs.set(body.commandId, { status: 'pending', events: [{ type: 'extension_ui_request', id: 'choice', method: 'select', title: 'Choose workspace', options: Array.from({ length: 12 }, (_, index) => `Workspace ${index + 1}`) }] });
        const job = jobs.get(body.commandId);
        if (body.operation === 'poll') { result = { status: job.status, events: job.events }; job.events = []; }
        if (body.operation === 'respond') {
          replies.push(body.response);
          if (body.response.cancelled) job.status = 'complete';
          else if (body.response.id === 'choice') job.events.push({ type: 'extension_ui_request', id: 'input', method: 'input', title: 'Workspace name' });
          else if (body.response.id === 'input') job.events.push({ type: 'extension_ui_request', id: 'editor', method: 'editor', title: 'Workspace notes', prefill: 'Existing notes' });
          else { job.status = 'complete'; job.events.push({ type: 'extension_ui_request', id: 'done', method: 'notify', message: 'Workspace configured' }); }
        }
        if (body.operation === 'cancel') job.status = 'cancelled';
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator('textarea').first();
    const composerBoxBefore = await page.locator('.prompt-box-container').boundingBox();
    const submit = async () => { await composer.fill('/choose-workspace'); await composer.press('Escape'); await composer.press('Enter'); };
    await submit();
    const filter = page.getByRole('searchbox', { name: '筛选选项' });
    await expect(filter).toBeFocused();
    const dialogBox = await page.locator('.prompt-command-ui').boundingBox();
    const composerBoxOpen = await page.locator('.prompt-box-container').boundingBox();
    assert.ok(dialogBox.y + dialogBox.height <= composerBoxOpen.y, 'extension dialog floats above the composer');
    assert.ok(Math.abs(composerBoxOpen.height - composerBoxBefore.height) <= 1, 'opening extension dialog does not change composer height');
    await filter.fill('missing');
    await expect(page.locator('.prompt-command-ui [role="status"]')).toContainText('没有匹配的选项');
    await filter.fill('12');
    await filter.press('ArrowDown');
    await expect(page.getByRole('button', { name: 'Workspace 12', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    const input = page.getByRole('textbox', { name: 'Workspace name' });
    await expect(input).toBeFocused();
    const composerBoxAfterSelect = await page.locator('.prompt-box-container').boundingBox();
    assert.ok(Math.abs(composerBoxAfterSelect.height - composerBoxBefore.height) <= 1, 'selecting an extension option does not change composer height');
    await input.fill('工作区');
    await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
    assert.equal(replies.length, 1, 'IME confirmation does not submit the dialog');
    await input.press('Shift+Enter');
    assert.equal(replies.length, 1, 'Shift+Enter preserves a newline');
    await input.fill('New workspace');
    await input.press('Enter');
    const editor = page.getByRole('textbox', { name: 'Workspace notes' });
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('Existing notes');
    await editor.press('Enter');
    assert.equal(replies.length, 2, 'editor Enter preserves multiline editing');
    await editor.press('ControlOrMeta+Enter');
    await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText('Workspace configured');
    assert.equal(replies.length, 3);
    await submit();
    await expect(filter).toBeFocused();
    await filter.press('Escape');
    await expect.poll(() => replies.length).toBe(4);
    assert.equal(replies[3].cancelled, true);
    await expect(page.locator('.prompt-command-ui')).toHaveCount(0);
  } finally { await page.close(); }
});

test("a delayed model command cannot overwrite newer settings in the same conversation", { timeout: 30_000 }, async () => {
  for (const command of ["/thinking low", "/model test/one"]) {
    const page = await browser.newPage();
    try {
      let catalogRequest;
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      await routeFixtureApi(page, async route => {
        const url = route.request().url();
        if (url.endsWith("/provider_auth")) { catalogRequest = route; return; }
        const result = url.endsWith("/list_files") ? { files: [] } : url.endsWith("/list_skills") ? { skills: [] }
          : { instance: "model-fixture", commands: [] };
        await route.fulfill({ json: { result } });
      });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1`);
      const input = page.locator("textarea").first();
      await input.fill(command); await input.press("Escape"); await input.press("Enter");
      await expect.poll(() => !!catalogRequest).toBe(true);
      await expect(input).toBeDisabled();
      await page.getByRole("button", { name: "Apply newer settings", exact: true }).click();
      await catalogRequest.fulfill({ json: { result: { providers: [], warning: null, models: ["one", "two"].map(id => ({
        provider: "test", id, name: id, api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "low", "high"], thinkingLevelFallbacks: {},
      })) } } });
      await expect(input).toBeEnabled();
      await expect(input, "an obsolete command remains a retryable draft").toHaveValue(command);
      const read = async () => JSON.parse(await page.locator("output").textContent());
      assert.equal((await read()).calls.length, 0, "catalog completion must not save captured old settings");
      assert.deepEqual((await read()).config.roleModels.planner, { model: "test/two", thinkingLevel: "off" });
      await input.fill(command === "/thinking low" ? "/thinking high" : command);
      await input.press("Escape"); await input.press("Enter");
      await expect.poll(async () => (await read()).calls.length).toBe(1);
      assert.deepEqual((await read()).calls[0].settings, command === "/thinking low"
        ? { model: "test/two", thinkingLevel: "high" } : { model: "test/one", thinkingLevel: "off" });
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
});

test("a delayed live catalog cannot dispatch a command into a replacement attempt of the same Run", async () => {
  for (const node of [undefined, "merger"]) {
    const page = await browser.newPage();
    try {
      const calls = [];
      let held;
      const events = [];
      await routeFixtureApi(page, route => {
        const request = route.request();
        const body = request.postDataJSON();
        let result = request.url().endsWith("/provider_auth") ? { providers: [],
          warning: null, models: [{ provider: "test", id: "one", name: "one", api: "mock", contextWindow: 1000,
            available: true, thinkingLevels: ["low", "high"], thinkingLevelFallbacks: {} }] } : [];
        if (request.url().endsWith("/extension_command") || request.url().endsWith("/composer_command")) {
          calls.push(body);
          if (calls.length === 1) { held = route; return; }
          if (body.operation === "catalog") result = { instance: "pi-B", commands: [{ name: "inspect" }] };
          if (body.operation === "execute") events.push({ method: "set_editor_text", text: "draft B" },
            { method: "notify", message: "finished B" });
          if (body.operation === "poll") result = events.splice(0);
        }
        return route.fulfill({ json: { result } });
      });
      const scope = node ? "&node=merger&nodeSessionId=shared" : "";
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run&working${scope}`);
      const input = page.locator("textarea").first();
      await input.fill("/inspect private");
      await input.press("Enter");
      await expect.poll(() => !!held).toBe(true);
      await page.getByRole("button", { name: "Switch attempt" }).click();
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue("/inspect private");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].operation, "catalog");
      assert.equal(calls[0].runId, "run-a");
      assert.equal(calls[0].node, node);
      assert.equal(calls[0].executionId, node ? "exec-merger-A" : undefined);
      assert.equal(calls[0].planningId, node ? undefined : "plan-A");

      // A new, explicit submission may use B, even for a task literally named merger.
      await input.press("Enter");
      const notice = page.locator('.prompt-command-popover[role="status"]');
      await expect(notice).toHaveText("finished B");
      await expect(input).toHaveValue("draft B");
      const late = page.waitForResponse(response => response.request() === held.request());
      await held.fulfill(node ? { json: { result: { instance: "pi-A", commands: [{ name: "inspect" }] } } }
        : { status: 409, json: { error: "Pi session changed" } });
      await (await late).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(notice).toHaveText("finished B");
      await expect(input).toHaveValue("draft B");
      const executed = calls.filter(body => body.operation === "execute");
      assert.deepEqual(executed.map(body => body.text), ["/inspect private"]);
      assert.match(executed[0].commandId, /^[0-9a-f-]{36}$/);
      assert.ok(calls.some(body => body.operation === "poll"));
      for (const body of calls.slice(1)) {
        assert.equal(body.runId, "run-a");
        assert.equal(body.node, node);
        assert.equal(body.executionId, node ? "exec-merger-B" : undefined);
        assert.equal(body.planningId, node ? undefined : "plan-B");
        if (body.operation !== "catalog") {
          assert.equal(body.instance, "pi-B");
          assert.equal(body.commandId, executed[0].commandId);
        }
      }
      if (node) {
        await page.getByRole("button", { name: "View publication" }).click();
        await input.fill("/");
        await expect.poll(() => calls.at(-1).executionId).toBe("publication");
        assert.equal(calls.at(-1).node, "merger");
        assert.equal(calls.at(-1).operation, "catalog");
        // A Merger has no editable node preference, even for a literal homonym.
        await input.fill("/thinking low");
        await input.press("Escape");
        await input.press("Enter");
        await expect(input).toBeEnabled();
        assert.equal(await input.inputValue(), "/thinking low");
      }
      assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
    } finally { await page.close(); }
  }
});

test("unresolved and rejected live catalogs never run standalone or submit a private command as a prompt", async () => {
  const page = await browser.newPage();
  try {
    const requests = [];
    await routeFixtureApi(page, route => {
      const request = route.request();
      if (request.url().endsWith("/composer_command") || request.url().endsWith("/extension_command")) {
        requests.push(request.postDataJSON());
        return route.fulfill({ status: 409, json: { error: "Pi session changed" } });
      }
      return route.fulfill({ json: { result: { providers: [], models: [] } } });
    });
    for (const suffix of ["&unresolved", ""]) {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run&working&node=a${suffix}`);
      const input = page.locator("textarea").first();
      await input.fill("/inspect private");
      await input.press("Enter");
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue("/inspect private");
      await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("重试");
      assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
      assert.deepEqual(requests.map(body => [body.operation, body.executionId]), suffix ? [] : [["catalog", "exec-a-A"]]);
      if (suffix) {
        await input.fill("/thinking low");
        await input.press("Escape");
        await input.press("Enter");
        await expect(input).toBeEnabled();
        await expect(input).toHaveValue("/thinking low");
        assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
        assert.deepEqual(requests, []);
      }
    }
  } finally { await page.close(); }
});

test("live dispatch rejects a changed catalog and keeps /timeout and registered /codex on the viewed Planner", async () => {
  const page = await browser.newPage();
  try {
    const commands = ["inspect", "timeout", "codex", "codex-fast"].map(name => ({ name, source: "extension" }));
    let catalog = { instance: "pi-A", commands };
    const executed = [];
    await routeFixtureApi(page, route => {
      const request = route.request();
      const body = request.postDataJSON();
      let result = request.url().endsWith("/provider_auth") ? { providers: [], models: [] } : [];
      assert.ok(!request.url().endsWith("/extension_command"));
      if (request.url().endsWith("/composer_command")) {
        assert.equal(body.planningId, "plan-A");
        if (body.operation === "catalog") result = catalog;
        if (body.operation === "execute") executed.push([body.instance, body.text]);
      }
      return route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run&working`);
    const input = page.locator("textarea").first();
    await input.fill("/inspect");
    await expect(page.getByText("/inspect", { exact: true })).toBeVisible();
    await input.fill("/inspect private");
    // A second explicit retry after disappearance is still a command, not a prompt.
    for (const next of [{ instance: "pi-new", commands }, { instance: "pi-new", commands: [] }, { instance: "pi-new", commands: [] }]) {
      catalog = next;
      await input.press("Enter");
      await expect(input).toBeEnabled();
      await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("重试");
      await expect(input).toHaveValue("/inspect private");
    }
    assert.deepEqual(executed, []);
    catalog = { instance: "pi-new", commands };
    for (const command of ["/timeout 90s", "/codex fast"]) {
      await input.fill(command);
      await input.press("Enter");
      await expect(input).toHaveValue("");
    }
    assert.deepEqual(executed, [["pi-new", "/timeout 90s"], ["pi-new", "/codex fast"]]);
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { await page.close(); }
});

test("a delayed Home command catalog cannot promote the menu worker or clear newer text", async () => {
  const page = await browser.newPage();
  try {
    let catalog;
    const executed = [];
    await routeFixtureApi(page, route => {
      const body = route.request().postDataJSON();
      if (body.operation === "catalog" && route.request().url().endsWith("/extension_command")) { catalog = route; return; }
      if (body.operation === "execute") executed.push(body);
      return route.fulfill({ json: { result: { providers: [], models: [], status: "complete", events: [] } } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?replace`);
    const input = page.locator("textarea").first();
    await input.fill("/inspect private");
    await input.press("Enter");
    await expect.poll(() => !!catalog).toBe(true);
    await page.getByRole("button", { name: "Replace draft" }).click();
    await catalog.fulfill({ json: { result: { instance: "home:old", draftId: "home:old", commands: [{ name: "inspect" }] } } });
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("newer draft");
    // A menu handle can be reused, but its catalog cannot silently swap drafts.
    const previous = catalog;
    await input.fill("/inspect private");
    await input.press("Enter");
    await expect.poll(() => catalog !== previous).toBe(true);
    assert.equal(catalog.request().postDataJSON().draftId, "home:old");
    await catalog.fulfill({ json: { result: { instance: "foreign", draftId: "foreign", commands: [{ name: "inspect" }] } } });
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("重试");
    await expect(input).toHaveValue("/inspect private");
    await input.fill("newer draft");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.deepEqual(executed, []);
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, [{ prompt: "newer draft" }]);
  } finally { await page.close(); }
});

test("returning to a live process cannot let an old command cancel the new command's UI", async () => {
  const page = await browser.newPage();
  try {
    let owner;
    let slowExecute;
    let dialogExecute;
    let oldPoll;
    let events = [];
    const replies = [];
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = [];
      if (route.request().url().endsWith("/provider_auth")) result = { providers: [], models: [], warning: null };
      if (route.request().url().endsWith("/composer_command")) {
        if (body.operation === "catalog") result = { instance: "same-live-pi", commands: [{ name: "slow" }, { name: "dialog" }] };
        else {
          assert.match(body.commandId, /^[0-9a-f-]{36}$/, "every UI operation must carry its invocation identity");
          if (body.operation === "execute") {
            if (owner?.running) return route.fulfill({ json: { error: "Another Pi command is still running" } });
            owner = { id: body.commandId, running: true };
            events = [];
            if (body.text === "/slow") slowExecute = route;
            else {
              dialogExecute = route;
              events.push({ type: "extension_ui_request", id: "new-dialog", method: "input", title: "New command input" });
            }
            return;
          }
          if (body.operation === "poll") {
            if (!oldPoll && slowExecute) { oldPoll = { route, commandId: body.commandId }; return; }
            if (body.commandId === owner?.id) { result = events; events = []; }
          }
          if (body.operation === "respond") {
            if (body.commandId !== owner?.id) return route.fulfill({ json: { error: "Pi command changed" } });
            replies.push(body.response);
            owner.running = false;
            await dialogExecute.fulfill({ json: { result: { disposition: "handled" } } });
          }
        }
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&node=a&working`);
    const input = page.locator("textarea").first();
    const submit = async text => { await input.fill(text); await input.press("Escape"); await input.press("Enter"); };
    await submit("/slow");
    await expect.poll(() => !!oldPoll).toBe(true);
    await page.getByRole("button", { name: "Switch node", exact: true }).click();
    await page.getByRole("button", { name: "Switch node", exact: true }).click();
    await submit("/dialog");
    await page.getByRole("alert").filter({ hasText: "Another Pi command is still running" }).waitFor();
    await expect(input).toHaveValue("/dialog");
    assert.equal(dialogExecute, undefined, "the second command cannot enter Pi before the first acknowledges");
    owner.running = false;
    await slowExecute.fulfill({ json: { result: { disposition: "handled" } } });
    await submit("/dialog");
    await expect.poll(() => !!dialogExecute).toBe(true);
    assert.notEqual(owner.id, oldPoll.commandId);
    // The old HTTP read reaches the process after the new command starts. Its
    // command-ID fence must leave the new event in the shared Pi queue.
    await oldPoll.route.fulfill({ json: { result: oldPoll.commandId === owner.id ? events.splice(0) : [] } });
    const dialog = page.getByRole("textbox", { name: "New command input" });
    await dialog.fill("keep new command");
    await page.getByRole("button", { name: "提交", exact: true }).click();
    await expect.poll(() => replies.length).toBe(1);
    assert.deepEqual(replies, [{ type: "extension_ui_response", id: "new-dialog", value: "keep new command" }]);
    await expect(input).toHaveValue("");
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("scope changes and unmount cancel in-flight and subsequent Pi dialogs on the original instance", async () => {
  for (const change of ["Switch node", "Switch run", "Switch attempt", "Toggle composer"]) {
    const page = await browser.newPage();
    try {
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      let pendingExecute;
      let commandId;
      let heldPoll;
      const responses = [];
      let events = [];
      let firstPoll = true;
      await routeFixtureApi(page, async route => {
        const body = route.request().postDataJSON();
        let result = [];
        if (route.request().url().endsWith("/provider_auth")) result = { providers: [], models: [], warning: null };
        if (route.request().url().endsWith("/composer_command")) {
          if (body.operation === "catalog") result = { instance: "original-pi", commands: [{ name: "extension", source: "extension" }] };
          assert.equal(body.executionId, "exec-a-A");
          if (body.operation === "execute") { commandId = body.commandId; pendingExecute = route; return; }
          if (body.operation !== "catalog") assert.equal(body.commandId, commandId);
          if (body.operation === "poll") {
            assert.equal(body.runId, "run-a"); assert.equal(body.node, "a"); assert.equal(body.instance, "original-pi");
            if (firstPoll) { firstPoll = false; heldPoll = route; return; }
            result = events; events = [];
          }
          if (body.operation === "respond") {
            assert.equal(body.runId, "run-a"); assert.equal(body.node, "a"); assert.equal(body.instance, "original-pi");
            responses.push(body.response);
            if (body.response.id === "late-dialog") {
              // Extensions can open a second dialog after the first is cancelled.
              events.push({ type: "extension_ui_request", id: "next-dialog", method: "confirm", title: "Still waiting" });
            } else {
              await pendingExecute.fulfill({ json: { result: { disposition: "handled" } } });
              pendingExecute = undefined;
            }
          }
        }
        await route.fulfill({ json: { result } });
      });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&node=a&working`);
      const composer = page.locator("textarea").first();
      await composer.fill("/extension"); await composer.press("Escape"); await composer.press("Enter");
      await expect.poll(() => !!heldPoll).toBe(true);
      const inFlightPoll = heldPoll;
      await page.getByRole("button", { name: change, exact: true }).click();
      if (change !== "Toggle composer") {
        await expect(composer).toBeEnabled();
        await composer.fill("new scope draft");
      }
      await inFlightPoll.fulfill({ json: { result: [
        { type: "extension_ui_request", id: "late-dialog", method: "input", title: "Old scope input" },
        { type: "extension_ui_request", id: "late-editor", method: "set_editor_text", text: "must not replace new draft" },
        { type: "extension_ui_request", id: "late-notice", method: "notify", message: "old scope notice" },
      ] } });
      await expect.poll(() => responses.length).toBe(2);
      assert.deepEqual(responses, [
        { type: "extension_ui_response", id: "late-dialog", cancelled: true },
        { type: "extension_ui_response", id: "next-dialog", cancelled: true },
      ]);
      await expect.poll(() => pendingExecute === undefined).toBe(true);
      assert.equal(await page.locator(".prompt-command-ui").count(), 0);
      assert.equal(await page.getByText("old scope notice", { exact: true }).count(), 0);
      if (change !== "Toggle composer") await expect(composer).toHaveValue("new scope draft");
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
});

test("slash command confirmation notices auto-dismiss and reset on repeat, while inspection notices stay open", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  try {
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    await page.clock.install();
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const body = route.request().postDataJSON();
      let result = [];
      if (url.endsWith("/list_files")) result = { files: ["README.md"] };
      if (url.endsWith("/list_skills")) result = { skills: [] };
      if (url.endsWith("/provider_auth")) {
        result = {
          providers: [],
          warning: null,
          models: ["one", "two"].map(id => ({
            provider: "test", id, name: id, api: "mock", contextWindow: 1000,
            available: true, thinkingLevels: ["off", "low", "high"], thinkingLevelFallbacks: {},
          })),
        };
      }
      if (url.endsWith("/composer_command")) {
        if (body.operation === "catalog") result = { instance: "pi-instance", commands: [] };
        else if (body.operation === "poll") result = [];
        else if (body.operation === "execute" && body.text === "/stats") result = { tokens: 42 };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&node=a&working`);
    const composer = page.locator("textarea").first();
    const statusNotice = page.locator('.prompt-command-popover[role="status"]');
    const submit = async text => { await composer.fill(text); await composer.press("Escape"); await composer.press("Enter"); };

    await submit("/model test/two");
    await expect(statusNotice).toContainText("已更新当前会话配置；正在执行的调用保持不变，后续调用使用新配置。");
    await page.clock.runFor(2500);
    await expect(statusNotice).toBeVisible();

    // Repeating a command with identical confirmation text resets the timer.
    await submit("/thinking high");
    await expect(statusNotice).toContainText("已更新当前会话配置；正在执行的调用保持不变，后续调用使用新配置。");
    await page.clock.runFor(2500);
    await expect(statusNotice).toBeVisible();
    await page.clock.runFor(2000);
    await expect(statusNotice).toHaveCount(0);

    // Inspection output such as /stats remains open until dismissed.
    await submit("/stats");
    await expect(statusNotice).toContainText('"tokens": 42');
    await page.clock.runFor(10_000);
    await expect(statusNotice).toBeVisible();

    await composer.fill("@");
    await expect(statusNotice).toHaveCount(0);
    await expect(page.locator(".suggestion-item-title").filter({ hasText: "README.md" })).toBeVisible();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("unrecognized slash prompts work with attachments and catalog failures while real commands still validate", { timeout: 30_000 }, async () => {
  const page = await browser.newPage({ locale: "zh-CN" });
  try {
    const errors = [];
    let catalogFails = false;
    page.on("pageerror", error => errors.push(String(error)));
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      if (url.endsWith("/extension_command")) {
        if (catalogFails) {
          await route.fulfill({ status: 503, json: { error: "Temporary host failure" } });
          return;
        }
        await route.fulfill({ json: { result: { instance: "host", commands: [] } } });
        return;
      }
      const result = url.endsWith("/list_files") ? { files: [] } : url.endsWith("/list_skills") ? { skills: [] }
        : url.endsWith("/provider_auth") ? { providers: [], warning: null, models: [] }
        : url.endsWith("/write_workspace_attachment") ? { name: "note.txt", path: "/tmp/attachment-inputs/11111111-1111-1111-1111-111111111111/note.txt" }
        : {};
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator("textarea").first();
    const fileInput = page.locator('input[type="file"]');
    const output = async () => JSON.parse(await page.locator("output").textContent());
    const submit = async text => { await composer.fill(text); await composer.press("Escape"); await composer.press("Enter"); };

    // Real command still rejects attachments.
    await fileInput.setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await submit("/model test/two");
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("Pi 指令不能携带附件");
    assert.equal((await output()).calls.length, 0);

    // Unrecognized slash text with attachment submits normally.
    await submit("/dashboard 页面报错，看附件");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    assert.equal((await output()).calls[0].prompt, "@/tmp/attachment-inputs/11111111-1111-1111-1111-111111111111/note.txt /dashboard 页面报错，看附件");
    assert.equal(await page.locator('[role="alert"]').count(), 0);

    // A disabled timeout extension must never turn the command into a model prompt.
    await submit("/timeout 90s");
    await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("当前会话无法使用 /timeout");
    assert.equal((await output()).calls.length, 1);

    // Even when extension catalog loading fails, unknown slash text and paths pass through as prompts,
    // while known history commands still fail explicitly.
    catalogFails = true;
    await submit("/foo bar");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 2);
    assert.deepEqual((await output()).calls[1], { prompt: "/foo bar" });

    await submit("/Users/jerry/Desktop/pi-n/src/App.tsx");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 3);
    assert.deepEqual((await output()).calls[2], { prompt: "/Users/jerry/Desktop/pi-n/src/App.tsx" });

    for (const command of ["/compact", "/timeout off"]) {
      await submit(command);
      await expect(page.locator('.prompt-command-popover[role="alert"]')).toContainText("扩展指令加载失败");
      assert.equal((await output()).calls.length, 3);
    }

    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("/reload invalidates cached command catalog so newly registered commands are not short-circuited as prompts", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  try {
    const errors = [];
    const executed = [];
    let reloaded = false;
    page.on("pageerror", error => errors.push(String(error)));
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      if (url.endsWith("/extension_command")) {
        const body = route.request().postDataJSON();
        if (body.operation === "catalog") {
          const commands = reloaded
            ? [{ name: "reload", description: "Reload extensions" }, { name: "fresh-cmd", description: "Fresh command" }]
            : [{ name: "reload", description: "Reload extensions" }];
          await route.fulfill({ json: { result: { instance: "host", commands } } });
          return;
        }
        if (body.operation === "execute") {
          executed.push(body.text);
          if (body.text === "/reload") reloaded = true;
          await route.fulfill({ json: { result: { ok: true } } });
          return;
        }
        if (body.operation === "poll") {
          await route.fulfill({ json: { result: { status: "complete", events: [{ method: "notify", message: `ran ${executed.at(-1)}` }] } } });
          return;
        }
        await route.fulfill({ json: { result: {} } });
        return;
      }
      const result = url.endsWith("/list_files") ? { files: [] } : url.endsWith("/list_skills") ? { skills: [] }
        : url.endsWith("/provider_auth") ? { providers: [], warning: null, models: [] }
        : {};
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator("textarea").first();
    const output = async () => JSON.parse(await page.locator("output").textContent());
    const submit = async text => { await composer.fill(text); await composer.press("Escape"); await composer.press("Enter"); };

    // Populate cache, then reload to introduce /fresh-cmd.
    await submit("/reload");
    await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText("ran /reload");
    // Immediately execute /fresh-cmd without reopening the menu; cache must not short-circuit it as a prompt.
    await submit("/fresh-cmd");
    await expect(page.locator('.prompt-command-popover[role="status"]')).toContainText("ran /fresh-cmd");
    assert.deepEqual(executed, ["/reload", "/fresh-cmd"]);
    assert.equal((await output()).calls.length, 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("inline composer model selector uses white rounded cards with a thinking-level submenu and respects mode/node scope", { timeout: 30_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    const errors = [];
    let hiddenModels = [];
    page.on("pageerror", error => errors.push(String(error)));
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      assert.ok(!url.endsWith("/save_config"), "inline model selector must not save global defaults");
      if (url.endsWith("/provider_auth")) {
        const body = route.request().postDataJSON();
        if (body.operation === "model_visibility") {
          await route.fulfill({ json: { result: { hiddenModels } } });
          return;
        }
        await route.fulfill({
          json: {
            result: {
              providers: [{ id: "test", name: "Test", methods: [], configured: true }],
              warning: null,
              hiddenModels,
              models: [
                { provider: "test", id: "one", name: "gemini-one-gyp", api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "minimal", "low", "high"], thinkingLevelFallbacks: {} },
                { provider: "test", id: "two", name: "claude-two", api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"], thinkingLevelFallbacks: {} },
                { provider: "test", id: "three", name: "o-three", api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"], thinkingLevelFallbacks: {} },
                { provider: "test", id: "plain", name: "plain-fast", api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off"], thinkingLevelFallbacks: {} },
              ],
            },
          },
        });
        return;
      }
      const result = url.endsWith("/list_files") ? { files: [] } : url.endsWith("/list_skills") ? { skills: [] }
        : url.endsWith("/extension_command") ? { instance: "standalone", commands: [] } : {};
      await route.fulfill({ json: { result } });
    });

    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands`;
    await page.goto(base);
    const output = async () => JSON.parse(await page.locator("output").textContent());
    const trigger = page.locator('[data-testid="composer-model-selector"]');
    await trigger.waitFor();

    // Positioned directly to the left of the send button (no mode selector in fixture).
    const placement = await page.evaluate(() => {
      const selector = document.querySelector('[data-testid="composer-model-selector"]').getBoundingClientRect();
      const send = document.querySelector(".prompt-box-send-btn").getBoundingClientRect();
      const name = document.querySelector(".prompt-box-model-trigger-name");
      return {
        leftOfSend: selector.right <= send.left + 1,
        sameRow: Math.abs((selector.top + selector.bottom) / 2 - (send.top + send.bottom) / 2) <= 4,
        descenderOverflowY: name.scrollHeight - name.clientHeight,
      };
    });
    assert.equal(placement.leftOfSend, true, "model selector sits to the left of the send button");
    assert.equal(placement.sameRow, true, "model selector aligns vertically with the send button");
    assert.equal(placement.descenderOverflowY, 0, "model name descenders (g/y/p) are not clipped vertically");
    assert.equal(await trigger.locator("svg").count(), 0, "model trigger does not render an expand/collapse chevron icon");

    // Mouse press should show the menu immediately; release must not toggle it again.
    const menu = page.locator('[data-testid="composer-model-menu"]');
    await page.locator("textarea").first().focus();
    await trigger.hover();
    await page.mouse.down();
    assert.equal(await menu.isVisible(), true);
    await page.mouse.up();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(menu.locator(":focus")).toHaveCSS("outline-style", "none");
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator(":focus")).toHaveCSS("outline-style", "solid");

    // Open Level-1 menu: white card matching input corner radius, no role label.
    const cardStyle = await page.evaluate(() => {
      const box = document.querySelector(".prompt-box-container");
      const menuEl = document.querySelector('[data-testid="composer-model-menu"]');
      const probe = document.body.appendChild(document.createElement("div"));
      probe.style.boxShadow = "var(--shell-card-shadow)";
      const expectedShadow = getComputedStyle(probe).boxShadow;
      probe.remove();
      return {
        boxRadius: getComputedStyle(box).borderTopLeftRadius,
        menuRadius: getComputedStyle(menuEl).borderTopLeftRadius,
        menuShadow: getComputedStyle(menuEl).boxShadow,
        expectedShadow,
        text: menuEl.innerText,
      };
    });
    assert.equal(cardStyle.menuRadius, cardStyle.boxRadius, "menu card border-radius aligns with input box");
    assert.notEqual(cardStyle.expectedShadow, "none", "--shell-card-shadow token is defined");
    assert.equal(cardStyle.menuShadow, cardStyle.expectedShadow, "menu card shadow matches unfocused input box (--shell-card-shadow)");
    assert.ok(!/Planner|Node Agent|\bNode\b/i.test(cardStyle.text), "minimalist menu does not display role headings");

    // Hold the exit in progress to exercise a reversal without depending on frame timing.
    await menu.evaluate(async card => {
      await Promise.allSettled(card.getAnimations().map(animation => animation.finished));
      const observer = new MutationObserver(() => {
        observer.disconnect();
        for (const animation of card.getAnimations()) animation.pause();
      });
      observer.observe(card, { attributes: true, attributeFilter: ["inert"] });
    });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    assert.equal(await menu.evaluate(card => card.inert && card.getAnimations().length > 0), true);
    await trigger.click();
    await expect(menu.locator(":focus")).toHaveCSS("outline-style", "none");
    await expect(menu).not.toHaveAttribute("inert");

    // Compile mode (default graph): hovering a model opens Level-2 thinking submenu; choosing max saves both to planner.
    const twoItem = menu.locator('[data-model-key="test/two"]');
    await twoItem.hover();
    const submenu = page.locator('[data-testid="composer-thinking-submenu"]');
    const checkedLevel = submenu.getByRole("menuitemradio", { checked: true });
    await submenu.waitFor();
    await expect(checkedLevel).toHaveCount(0);
    // The submenu is already mounted by hover. ArrowRight must still move focus into it.
    await twoItem.press("ArrowRight");
    await expect(submenu.getByRole("menuitemradio").first()).toBeFocused();
    const subGeometry = await page.evaluate(() => {
      const menuEl = document.querySelector('[data-testid="composer-model-menu"]');
      const subEl = document.querySelector('[data-testid="composer-thinking-submenu"]');
      return {
        subRadius: getComputedStyle(subEl).borderTopLeftRadius,
        menuRadius: getComputedStyle(menuEl).borderTopLeftRadius,
        subShadow: getComputedStyle(subEl).boxShadow,
        menuShadow: getComputedStyle(menuEl).boxShadow,
        subBottom: subEl.getBoundingClientRect().bottom,
        menuBottom: menuEl.getBoundingClientRect().bottom,
      };
    });
    assert.equal(subGeometry.subRadius, subGeometry.menuRadius, "submenu card border-radius matches Level-1 card");
    assert.equal(subGeometry.subShadow, subGeometry.menuShadow, "submenu card shadow matches Level-1 card");
    assert.ok(subGeometry.subBottom <= subGeometry.menuBottom + 2, "submenu stays aligned above composer controls");

    await submenu.locator('[data-thinking-level="max"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    assert.deepEqual((await output()).calls[0], {
      scope: { role: "planner" },
      settings: { model: "test/two", thinkingLevel: "max" },
    });
    await expect(trigger).toContainText("claude-two");
    await expect(trigger).toContainText("max");

    // Clicking the currently selected model opens its Level-2 thinking submenu; keyboard selects medium.
    await trigger.click();
    await menu.waitFor();
    await expect(trigger.locator('.prompt-box-model-trigger-name')).toHaveCSS('font-size', '13px');
    await expect(menu.locator('.composer-model-item-name').first()).toHaveCSS('font-size', '13px');
    await expect(trigger.locator('.prompt-box-model-trigger-name')).toHaveCSS('font-weight', '500');
    await expect(menu.locator('.composer-model-item.is-selected .composer-model-item-name')).toHaveCSS('font-weight', '500');
    await expect(menu.locator('.composer-model-item:not(.is-selected) .composer-model-item-name').first()).toHaveCSS('font-weight', '500');
    await twoItem.click();
    await submenu.waitFor();
    await expect(checkedLevel).toHaveCSS('font-weight', '500');
    await expect(submenu.getByRole('menuitemradio', { checked: false }).first()).toHaveCSS('font-weight', '500');
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 2);
    assert.deepEqual((await output()).calls[1], {
      scope: { role: "planner" },
      settings: { model: "test/two", thinkingLevel: "medium" },
    });

    // Switch to Direct (serial) mode: clicking an unchosen model defaults to xhigh,
    // while clicking a model with a remembered thinking level restores its last choice.
    await page.getByText("Switch mode").click();
    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/three"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 3);
    assert.deepEqual((await output()).calls[2], {
      scope: { role: "nodeAgent" },
      settings: { model: "test/three", thinkingLevel: "xhigh" },
    });

    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/two"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 4);
    assert.deepEqual((await output()).calls[3], {
      scope: { role: "nodeAgent" },
      settings: { model: "test/two", thinkingLevel: "medium" },
    });

    // Single-level model selects directly without submenu and clamps to its only supported level.
    await trigger.click();
    await menu.waitFor();
    const plainItem = menu.locator('[data-model-key="test/plain"]');
    await plainItem.hover();
    // The previous row's submenu can still be closing when the reopened menu paints.
    await expect(submenu).toHaveCount(0, { timeout: 2000 });
    await plainItem.click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 5);
    assert.deepEqual((await output()).calls[4], {
      scope: { role: "nodeAgent" },
      settings: { model: "test/plain", thinkingLevel: "off" },
    });

    // Node dialog targets only that node via keyboard ArrowRight into Level-2 submenu,
    // and remembered per-model thinking levels persist across reloads independently per model.
    await page.goto(`${base}?run=1&node=a`);
    await trigger.waitFor();
    await trigger.click();
    await menu.waitFor();
    await page.keyboard.press("ArrowRight");
    await submenu.waitFor();
    await submenu.locator('[data-thinking-level="minimal"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    const nodeOut = await output();
    assert.deepEqual(nodeOut.calls[0], {
      scope: { runId: "run-a", node: "a", role: "nodeAgent" },
      settings: { model: "test/one", thinkingLevel: "minimal" },
    });
    assert.equal(nodeOut.nodes.a.modelConfig.thinkingLevel, "minimal");
    assert.equal(nodeOut.nodes.b.modelConfig, undefined);

    // The inactive model shows its remembered level after navigation, without switching models.
    await trigger.click();
    await twoItem.press("ArrowRight");
    await expect(checkedLevel).toHaveAttribute("data-thinking-level", "medium");
    await expect(checkedLevel.locator("svg")).toBeVisible();
    await expect(checkedLevel).toBeFocused();
    await expect(trigger).toContainText("gemini-one-gyp");
    await checkedLevel.press("ArrowLeft");
    await twoItem.click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 2);
    assert.deepEqual((await output()).calls[1], {
      scope: { runId: "run-a", node: "a", role: "nodeAgent" },
      settings: { model: "test/two", thinkingLevel: "medium" },
    });

    // Updating thinking level via /thinking also updates the model's remembered level.
    const composer = page.locator("textarea").first();
    await composer.fill("/thinking high");
    await composer.press("Escape");
    await composer.press("Enter");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 3);
    assert.deepEqual((await output()).calls[2], {
      scope: { runId: "run-a", node: "a", role: "nodeAgent" },
      settings: { model: "test/two", thinkingLevel: "high" },
    });

    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/one"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 4);
    assert.deepEqual((await output()).calls[3], {
      scope: { runId: "run-a", node: "a", role: "nodeAgent" },
      settings: { model: "test/one", thinkingLevel: "minimal" },
    });

    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/two"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 5);
    assert.deepEqual((await output()).calls[4], {
      scope: { runId: "run-a", node: "a", role: "nodeAgent" },
      settings: { model: "test/two", thinkingLevel: "high" },
    });

    // Switch back to test/one before testing hidden currently-selected model behavior.
    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/one"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 6);
    assert.equal((await output()).calls[5].settings.thinkingLevel, "minimal");

    // Hidden currently-selected model still displays its normal model name in the composer trigger and menu, and lets user change thinking level.
    hiddenModels = ["test/one"];
    await trigger.click();
    await menu.waitFor();
    await expect(trigger).toContainText("gemini-one-gyp");
    assert.ok(!(await trigger.innerText()).includes("当前已选模型已隐藏"), "trigger does not show hidden placeholder label");
    const hiddenRow = menu.locator(".composer-model-item").first();
    await expect(hiddenRow).toContainText("gemini-one-gyp");
    assert.ok(!(await menu.innerText()).includes("当前已选模型已隐藏"), "menu does not show hidden placeholder label");
    await hiddenRow.click();
    await submenu.waitFor();
    await submenu.locator('[data-thinking-level="off"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 7);
    assert.equal((await output()).calls[6].settings.thinkingLevel, "off");
    await expect(menu).toHaveCount(0);
    await expect(submenu).toHaveCount(0);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await trigger.press("ArrowDown");
    assert.equal(await menu.evaluate(card => getComputedStyle(card).transitionDuration), "0s");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(menu).toHaveCount(0);

    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("ambienthook slash stays inline and the toolbar passes localized context to a separate writer", async () => {
  for (const locale of ["en-US", "zh-CN"]) {
    const page = await browser.newPage({ locale });
    try {
      const prepared = [];
      const dataRoot = locale === "zh-CN" ? String.raw`D:\用户 数据\Hook` : "/custom data/hooks";
      const separator = locale === "zh-CN" ? "\\" : "/";
      const hookDirectory = [dataRoot, "ambient-hooks", "3e471a", "unique-draft"].join(separator);
      const definitionPath = hookDirectory + separator + "hook.json";
      const checkCommand = "'/应用 目录/$1/@@CURRENT@@/pi-n' --check-hook 12345 unique-draft";
      const scriptsDirectory = hookDirectory + separator + "scripts";
      const localData = hookDirectory + separator + "localData";
      const modelCatalogPath = hookDirectory + separator + "models.jsonl";
      const referenceDirectory = hookDirectory + separator + "reference";
      const sourceLogPath = [dataRoot, "sessions", "origin", "run-a.jsonl"].join(separator);
      const model = { provider: "private", api: "mock", name: "Model", contextWindow: 1000, available: true, thinkingLevelFallbacks: {} };
      await routeFixtureApi(page, async route => {
        let result = [];
        if (route.request().url().endsWith("/ambient_hook_draft")) {
          prepared.push(route.request().postDataJSON());
          result = { definitionPath, checkCommand, scriptsDirectory, localData, dataRoot, sourceLogPath, currentRunId: "run-a", currentMode: "direct", modelCatalogPath, referenceDirectory };
        } else if (route.request().url().endsWith("/provider_auth")) {
          result = { providers: [], warning: null, models: [
            { ...model, id: "a", thinkingLevels: ["off", "high"] },
            { ...model, id: "b", thinkingLevels: ["minimal", "medium"], hidden: true },
            { ...model, id: "c", thinkingLevels: [], available: false },
          ] };
        }
        await route.fulfill({ json: { result } });
      });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1`);
      await page.getByRole("button", { name: "Switch mode" }).click();
      const input = page.locator("textarea").first();
      const alias = locale === "zh-CN" ? "/ambient hook" : "/ambienthook";
      const dialog = page.getByRole("dialog");
      const idea = dialog.getByRole("textbox").first();
      const description = "When a test fails, record the cause.\nKeep @@TARGET@@ and $1. Mention /ambienthook.";
      await input.fill(alias);
      await input.press("Tab");
      await expect(input).toHaveValue(`${alias} `);
      await expect(input).toBeFocused();
      await input.press("Enter");
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue(`${alias} `);
      await expect(dialog).toHaveCount(0);
      assert.equal(prepared.length, 0);
      await input.fill(`${alias} ${description}`);
      await input.press("Enter");
      await expect(input).toHaveValue("");
      await expect(dialog).toHaveCount(0);
      const submissions = async () => JSON.parse(await page.locator("output").textContent()).calls;
      const template = (await submissions())[0].author;
      assert.ok(template.startsWith(`Ambient Hook · ${description}\n\n---\n\n`));
      assert.ok(!template.startsWith("/ambient") && !template.includes("@@QUESTIONS@@"));
      assert.ok(template.split("\n").some(line => line.endsWith(definitionPath)));
      assert.equal(template.split("\n").filter(line => line === checkCommand).length, 1);
      assert.doesNotMatch(template, /hook-status\.json|验收路径|验收文件|@@CHECK@@|Use read to check/);
      assert.ok(template.split("\n").some(line => line.endsWith(scriptsDirectory)));
      assert.ok(template.split("\n").some(line => line.includes(referenceDirectory) && line.includes("events.md")));
      assert.equal(prepared[0].language, locale === "zh-CN" ? "zh-CN" : "en");
      assert.equal(prepared[0].sourceRunId, "run-a");
      assert.equal(prepared[0].modelCatalog, true);
      assert.ok(template.split("\n").some(line => line.endsWith(localData)));
      assert.ok(!template.includes(modelCatalogPath) && !template.includes(sourceLogPath));
      assert.doesNotMatch(template, /payload\.log(Path|EndBytes)|PI_N_HOOK_TOKEN|Authorization:|thinkingLevels/);
      for (const topic of ['events.md', 'inputs.md', 'targets.md']) assert.ok(template.includes(topic));
      assert.doesNotMatch(template, /归属项目（|可选项目名|项目名|project names?|Project \(optional|projectDefinitions/i);
      assert.match(template, /Direct/);
      assert.match(template, /Compile/);
      assert.doesNotMatch(template, /构建失败|failed build|build\.finished|脚本需求|Scripts \(optional\)/i);
      assert.doesNotMatch(template, /projectPath|wakeEvent|matchFields|triggerScript|dynamicPrompt|targetRunId|plannerThinkingLevel/);
      assert.ok(template.includes(locale === "zh-CN" ? '"listen":{"stdout":"监听脚本路径"}' : '"listen":{"stdout":"path to listener script"}'));
      assert.doesNotMatch(template, /scripts\/(?:main|watch)\.py/);
      assert.doesNotMatch(template, /prepare_ambient_hook|ambient_hook_draft|contextId|\/definition|注册接口|编辑令牌|editor token/i);
      assert.ok(template.includes('"target":"current"') && template.includes('defaultTarget'));
      assert.match(template, locale === "zh-CN" ? /模拟数据进行隔离验证/ : /in isolation with mock data/);
      assert.match(template, locale === "zh-CN"
        ? /不读取 connection\.json、不向真实 Hook 发送测试事件/
        : /Do not read connection\.json, send test events to live Hooks/);
      assert.match(template, locale === "zh-CN" ? /先保存程序/ : /save the programs first/);
      assert.match(template, locale === "zh-CN" ? /写完后运行以下命令检查配置/ : /After saving, run this command/);
      assert.doesNotMatch(template, /report\.ready|最小例子/);
      const headings = locale === "zh-CN" ? ["事件从哪里来", "收到事件后", "对话收到什么"]
        : ["Where events come from", "When an event matches", "What the conversation receives"];
      const sections = headings.map(title => template.indexOf(`\n${title}\n`));
      assert.ok(sections[0] > 0 && sections[0] < sections[1] && sections[1] < sections[2]);
      for (const field of ["pi:conversation.turn.ended", "PI_N_LOCAL_DATA", "handler", "listen", "target",
        "{{inputs.a}}", '"inputs":{', '"target":{"mode":"direct"}', "PI_N_SOURCE_LOG_BYTES",
        "coding agent", "stdin", "stdout", "stderr"]) assert.ok(template.includes(field), field);
      assert.match(template, locale === "zh-CN" ? /只投递最终消息/ : /Only the final message is delivered/);
      assert.match(template, locale === "zh-CN" ? /stdout 为空则沿用顶层 prompt，没设就结束/ : /empty stdout uses the top-level prompt if set, otherwise it finishes locally/);
      assert.ok(template.includes('{"wake":false}'));
      assert.doesNotMatch(template, /\bactions\b|Additional requirements|其他需求/i);
      assert.match(template, /connection\.json/);
      assert.ok(template.split("\n").some(line => line.includes(dataRoot) && !line.includes("ambient-hook-port")));
      assert.doesNotMatch(template, /<pi-n local data>|<event-id>|<context-id>|undefined|@@REFERENCE@@/i);
      assert.doesNotMatch(template, /private\/[abc]|thinkingLevels/);
      assert.match(template, /run-a/);
      assert.equal(prepared.length, 1);
      await page.getByTestId("composer-tools").click();
      await page.getByRole("menuitem", { name: /Ambient Hook/ }).click();
      await expect(dialog.locator("form")).toBeFocused();
      await expect(idea).toHaveValue("");
      assert.doesNotMatch(await dialog.innerText(), /PI_N_|hook\.json|connection\.json/);
      await idea.fill(description);
      await dialog.locator('button[type="submit"]').click();
      await expect(dialog).toHaveCount(0);
      const calls = await submissions();
      assert.equal(calls.length, 2);
      assert.equal(calls[1].sourceRunId, "run-a");
      const handoff = calls[1].author;
      const target = locale === "zh-CN" ? "目标对话：续接当前 Direct" : "Target conversation: Continue this Direct";
      assert.ok(handoff.startsWith(`Ambient Hook · ${description}\n${target}\n\n---\n\n`));
      assert.ok(handoff.includes(locale === "zh-CN" ? "打开草稿的 Direct（run-a）" : "selected Direct (run-a)"));
      assert.match(handoff, locale === "zh-CN" ? /来源对话有关，可按需通过 events\.md/ : /source conversation\. Consult events\.md/);
      assert.ok(!handoff.includes(sourceLogPath) && handoff.includes(checkCommand));
      assert.doesNotMatch(template, /用户的需求可能与该来源对话有关|The request may refer to that source conversation/);
      assert.equal(calls[0].sourceRunId, "run-a");
      assert.match(calls[0].author, /defaultTarget (应为|is) current/);
      assert.doesNotMatch(calls[0].author, /\/private\/Billing|\/project/);
      assert.equal(prepared.length, 2);
      assert.equal(prepared[0].repository, "/project");
      assert.equal("projects" in prepared[0], false);
    } finally { await page.close(); }
  }
});

test("ambienthook does not send or clear a new conversation's draft when the project context arrives late", async () => {
  const page = await browser.newPage();
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  try {
    await routeFixtureApi(page, async route => {
      if (!route.request().url().endsWith("/ambient_hook_draft")) {
        const result = route.request().url().endsWith("/provider_auth") ? { providers: [], models: [], warning: null } : [];
        await route.fulfill({ json: { result } });
        return;
      }
      await hold;
      await route.fulfill({ json: { result: { definitionPath: "/data/late/hook.json", checkCommand: "pi-n --check-hook 1421 late", scriptsDirectory: "/data/late/scripts", localData: "/data/late/localData", referenceDirectory: "/data/late/reference", dataRoot: "/data" } } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1`);
    const input = page.locator("textarea").first();
    await input.fill("/ambienthook When CI fails, tell me.");
    const pending = page.waitForRequest("**/api/ambient_hook_draft");
    await input.press("Enter");
    await pending;
    await page.getByRole("button", { name: "Switch run" }).click();
    await input.fill("A different draft");
    const response = page.waitForResponse("**/api/ambient_hook_draft");
    release();
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await input.inputValue(), "A different draft");
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { release(); await page.close(); }
});
