import { runFixture } from "./fixtures/run-snapshot.ts";
import { fixtureEpoch, routeFixtureApi } from "./fixtures/ui-api.mjs";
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

async function expectComposerFont(locator) {
  const family = await locator.evaluate(el =>
    getComputedStyle(el.closest(".prompt-box-container").querySelector(".prompt-box-textarea")).fontFamily);
  await expect(locator).toHaveCSS("font-family", family);
}

async function waitForPanelLayout(page) {
  await page.locator(".prompt-session-panel").evaluate(el =>
    Promise.all(el.getAnimations().map(animation => animation.finished)));
}

test("a mounted composer refreshes files and skills after a same-address backend restart", async () => {
  const page = await browser.newPage();
  try {
    let generation = 1;
    const reads = [];
    await routeFixtureApi(page, route => {
      const command = route.request().url().split("/").at(-1);
      const { repository } = route.request().postDataJSON();
      if (repository === "/project" && ["list_files", "list_skills"].includes(command)) {
        reads.push(`${generation}:${command}`);
      }
      const result = command === "session_ui" ? { serial: [], graph: [] }
        : command === "list_files" ? { files: [`file-${generation}.md`] }
        : command === "list_skills" ? { skills: [{ name: `demo-${generation}`, description: "", path: "/demo", scope: "workspace" }] }
        : command === "provider_auth" ? { providers: [], models: [] } : { instance: "host", commands: [] };
      return route.fulfill({ json: { result }, headers: {
        "x-pi-n-instance": `12345678-1234-4234-8234-123456789ab${generation}`,
      } });
    }, { sessionUi: true }); // The initial Home display belongs to the same simulated backend.
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const input = page.locator("textarea").first();
    const menu = page.locator(".prompt-box-suggestions-list");
    const restart = async () => {
      generation++;
      // A separate read discovers a new instance without remounting the input.
      await page.evaluate(async () => {
        const { workspaceCatalog } = await import("/src/services/backend/catalog.ts");
        await workspaceCatalog.listFiles("/probe", true);
      });
    };
    await input.fill("@");
    await expect(menu).toContainText("file-1.md");
    await input.fill("/skill:demo");
    await expect(menu).toContainText("/skill:demo-1");
    await restart();
    await expect(menu).toContainText("/skill:demo-2");
    await expect(menu).not.toContainText("demo-1");
    await input.fill("@");
    await expect(menu).toContainText("file-2.md");
    await input.fill("");
    await expect(menu).toHaveCount(0);
    await restart();
    assert.equal(reads.length, 4, "closed menu does not scan the project");
    await input.fill("@");
    await expect(menu).toContainText("file-3.md");
    await expect(menu).not.toContainText("file-2.md");
    await input.fill("/skill:demo");
    await expect(menu).toContainText("/skill:demo-3");
    assert.deepEqual(reads.sort(), [1, 2, 3].flatMap(n => [`${n}:list_files`, `${n}:list_skills`]));
  } finally { await page.close(); }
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
      if (request.url().endsWith("/provider_auth")) result = { providers: [], warning: null, models: ["one", "two"].map(id => ({ provider: "test", id, name: id, api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "minimal", "low", "high"], thinkingLevelFallbacks: { max: "high" } })) };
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
    // Both `/` and `@` lists omit the top-left header icon, exclude `/help`,
    // and keep `Tab` / `Esc` hints comfortably sized inside their keycaps.
    for (const trigger of ["/", "@"]) {
      await composer.fill(trigger);
      await page.locator(".prompt-session-suggestions").waitFor();
      const row = page.locator(".prompt-box-suggestion-item").first();
      await row.hover();
      await expectComposerFont(row.locator(".suggestion-item-title"));
      await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(row.locator(".suggestion-item-title")).toHaveCSS("text-decoration-line", "underline");
      await page.mouse.move(0, 0);
      await expect(row.locator(".suggestion-item-title")).toHaveCSS("text-decoration-line", "none");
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
      await page.locator(".prompt-session-suggestions").waitFor({ state: "detached" });
    }
    // Slash and @ ranking prefer exact/stem/prefix matches over substring matches.
    await composer.fill("/co");
    await page.locator(".prompt-box-suggestions-list").waitFor();
    const slashCoTitles = await page.locator(".prompt-box-suggestion-item .suggestion-item-title").allInnerTexts();
    assert.deepEqual(slashCoTitles, ["/copy", "/compact", "/scoped-models"], "/co puts /copy first, ahead of /compact and substring /scoped-models");
    // The Planner requests max, but Pi caps this model at high.
    await expect(page.locator(".prompt-box-model-trigger-level")).toHaveText("high");
    await composer.fill("/thinking high");
    await expect(page.locator(".prompt-box-suggestion-item .suggestion-item-subtitle")).toHaveText("当前");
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
    const errorCard = page.locator('.prompt-command-notice[role="alert"]');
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
    await waitForPanelLayout(page);
    const errorBox = await errorCard.boundingBox();
    const composerBox = await page.locator(".prompt-box-container").boundingBox();
    const editorBox = await composer.boundingBox();
    assert.ok(errorBox.y >= composerBox.y && errorBox.y + errorBox.height <= editorBox.y,
      "inactive-session errors stay inside the composer above its editor");
    const beforeActive = standaloneCatalogs;
    await page.goto(`${base}?run=1&node=a&working`);
    // Node agent dialogs hide `/name` in suggestions and reject it when submitted.
    await composer.fill("/");
    await page.locator(".prompt-session-suggestions").waitFor();
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("/name"));
    await composer.press("Escape");
    await submit("/name Should fail");
    await page.locator('.prompt-command-notice[role="alert"]').waitFor();
    assert.match(await page.locator('.prompt-command-notice[role="alert"]').innerText(), /节点对话框不支持 \/name/);
    assert.equal(renames.length, 0);
    // Main conversation (including Serial with `conversationModel`) allows `/name`.
    await page.goto(`${base}?run=1&node=a&conversationModel=1&working`);
    await submit("/name Custom Card Title");
    await page.locator('.prompt-command-notice[role="status"]').filter({ hasText: "已重命名对话：Custom Card Title" }).waitFor();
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
    await page.locator('.prompt-command-notice[role="status"]').filter({ hasText: "demo: connected (2 tools)" }).waitFor();
    await submit("/mcp reconnect demo");
    await page.locator('.prompt-command-notice[role="status"]').filter({ hasText: "Reconnected to MCP server demo" }).waitFor();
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
    const menu = page.locator(".prompt-session-suggestions");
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
        : { instance: "host", commands: [{ name: "goal", source: "extension", action: "task" }] };
      return route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&intent=1`);
    const input = page.locator("textarea").first();
    const menu = page.locator(".prompt-session-suggestions");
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
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("/goal");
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
        if (body.operation === "catalog") result = { instance: "host", commands: enabled ? [{ name: "goal", source: "extension", action: "task" }] : [] };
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
      await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText(enabled ? "Planner" : "pi-goal-rail");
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
        if (body.operation === "catalog") result = { instance: "host", commands: [{ name: "pi-better-web-search", source: "extension", action: "search" }] };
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
      await expect(page.locator(".prompt-session-suggestions")).toHaveCount(0);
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
          result = { instance: 'standalone', commands: available ? [{ name: 'timeout', source: 'extension', action: 'timeout' }] : [] };
        }
        if (body.operation === 'execute') executions.push(body.text);
        if (body.operation === 'poll') result = { events: [], status: 'complete' };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands`);
    const composer = page.locator('textarea').first();
    const alert = page.locator('.prompt-command-notice[role="alert"]');
    for (const command of ['/bg', '/timeout']) {
      await composer.fill(command);
      await composer.press('Escape');
      await composer.press('Enter');
      await expect(alert).toHaveText(command === '/bg'
        ? '/bg is unavailable in this session.'
        : '/timeout is unavailable in this session. Enable pi-simple-timeout.');
    }
    fail = true;
    await composer.fill('/timeout 45s');
    await composer.press('Enter');
    await expect(alert).toContainText(/Could not load extension commands/);
    assert.deepEqual(executions, []);
    fail = false;
    await page.getByRole('button', { name: 'Disable fixture extension' }).click();
    await expect.poll(() => available).toBe(true);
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
    const commands = [{ name: 'bg', source: 'extension', action: 'jobs', description: 'Background jobs' }];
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
    connected = true;
    await page.goto(base);
    const composer = page.locator('textarea').first();
    await composer.fill('/bg on');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText('Direct');
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
    assert.deepEqual(executions, []);
    connected = false;
    await page.goto(`${base}&conversationModel`);
    await composer.fill('/bg');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toBeVisible();
    assert.deepEqual(executions, []);
    connected = true;
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText('job-list');
    assert.deepEqual(executions, [['original', '/bg']]);
    commands.length = 0; // Disabled or unloaded while the Run is still active.
    await composer.fill('/bg stop 1234567890abcdef');
    await composer.press('Escape');
    await composer.press('Enter');
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toBeVisible();
    assert.deepEqual(executions, [['original', '/bg']]);
    assert.equal(standalone, 0, 'a missing live catalog must not even start another worker');
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()).calls, []);
  } finally { await page.close(); }
});

test("third-party commands keep their semantics when they reuse bundled names", async () => {
  const page = await browser.newPage();
  const issued = [];
  const commands = ["goal", "bg", "timeout", "fast", "ultra", "pi-better-web-search", "codex-fast", "ambient", "ambienthook", "scoped"]
    .map(name => ({ name, source: "extension", description: "Registered by the project" }));
  commands.push({ name: "goal:2", action: "task", source: "extension" });
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        if (body.operation === "catalog") result = { instance: "worker", commands };
        else if (body.operation === "execute") issued.push(body);
        else if (body.operation === "poll") result = { status: "complete", events: [] };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/__commands?run&node=a&nodeSessionId=node-id");
    const input = page.locator("textarea").first();
    await input.fill("/");
    const list = page.locator(".prompt-box-suggestions-list");
    await expect(list.getByText("/goal", { exact: true })).toBeVisible();
    await expect(list.getByText("/bg", { exact: true })).toBeVisible();
    await expect(list.getByText("/goal:2", { exact: true })).toHaveCount(0);
    await expect(list.getByText("/pi-better-web-search login", { exact: true })).toHaveCount(0);
    const inputs = ["/goal", "/goal inspect", "/bg stop example", "/timeout read", "/fast off", "/ultra",
      "/pi-better-web-search login", "/ambient hook demo", "/ambienthook demo", "/scoped models"];
    for (const text of inputs) {
      await input.fill(text);
      await input.press("Escape");
      await input.press("Enter");
      await expect(input).toHaveValue("");
    }
    assert.deepEqual(issued.map(item => item.text), inputs);
    assert.ok(issued.every(item => !item.fastRunId && !item.timeoutRunId && !item.timeoutNodeSessionId));
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
    await input.fill("/codex fast");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.deepEqual(issued.map(item => item.text), inputs);
    assert.equal(JSON.parse(await page.locator("output").textContent()).calls[0].prompt, "/codex fast");
  } finally { await page.close(); }
});

test("Pi invocation names survive completion and dispatch without promoting paths or quoted text", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  const executed = [];
  const names = ["测评", "audit/sub", "audit+one", "summary:1", "summary:2", "Case+Tool"];
  try {
    await routeFixtureApi(page, async route => {
      const command = route.request().url().split("/").at(-1);
      const body = route.request().postDataJSON();
      let result = {};
      if (command === "list_files") result = { files: [] };
      if (command === "list_skills") result = { skills: [] };
      if (command === "provider_auth") result = { providers: [], models: [] };
      if (command === "extension_command") {
        if (body.operation === "catalog") result = { instance: "pi", commands: names.map(name => ({ name, source: "extension" })) };
        if (body.operation === "execute") executed.push(body.text);
        if (body.operation === "poll") result = { status: "complete", events: [] };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run=1&intent=1`);
    const input = page.locator("textarea").first();
    const calls = async () => JSON.parse(await page.locator("output").textContent()).calls;
    const submit = async text => {
      await input.fill(text);
      await input.press("Escape");
      await input.press("Enter");
      await expect(input).toHaveValue("");
    };
    await input.press("/");
    await expect(page.getByText("/测评", { exact: true })).toBeVisible();
    for (const name of names) {
      await input.fill("/" + name);
      const choice = page.locator(".prompt-session-suggestions").getByText("/" + name, { exact: true });
      await choice.click({ timeout: 3000 });
      await expect(input).toHaveValue("/" + name + " ");
      await submit("/" + name + " first\nsecond");
    }
    assert.deepEqual(executed, names.map(name => "/" + name + " first\nsecond"));
    assert.deepEqual(await calls(), []);
    await input.evaluate(el => {
      el.setRangeText("/测评 pasted", 0, 0, "end");
      el.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "/测评 pasted", bubbles: true }));
    });
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.deepEqual((await calls()).at(-1), { prompt: "/测评 pasted", literalSlash: true });
    for (const text of ["/audit/missing", "/Users/me/file.txt", "/case+tool", "/测评\nquoted"]) {
      await submit(text);
      assert.deepEqual((await calls()).at(-1), { prompt: text, literalSlash: true });
    }
    assert.equal(executed.length, names.length);
  } finally {
    await page.close();
  }
});

test("Pi invocation names wait for the live catalog and never leak arguments after removal", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  const executed = [];
  const name = "审查/差异+";
  let present = true;
  try {
    await routeFixtureApi(page, async route => {
      const req = route.request();
      const body = req.postDataJSON();
      let result = req.url().endsWith("/provider_auth") ? { providers: [], models: [] } : [];
      assert.ok(!req.url().endsWith("/extension_command"));
      if (req.url().endsWith("/composer_command")) {
        if (body.operation === "catalog") {
          requested.resolve();
          await release.promise;
          result = { instance: "pi-A", commands: present ? [{ name, source: "extension" }] : [] };
        }
        if (body.operation === "execute") executed.push([body.text, body.instance, body.planningId]);
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run&working&intent=1`);
    const input = page.locator("textarea").first();
    await input.press("/");
    await requested.promise;
    await input.fill("/" + name + " first");
    await input.press("Enter");
    assert.deepEqual(executed, []);
    release.resolve();
    await expect(input).toHaveValue("");
    assert.deepEqual(executed, [["/" + name + " first", "pi-A", "plan-A"]]);
    present = false;
    await input.fill("/" + name + " private");
    for (let attempt = 0; attempt < 2; attempt++) {
      await input.press("Enter");
      await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("重试");
      await expect(input).toHaveValue("/" + name + " private");
    }
    assert.equal(executed.length, 1);
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { release.resolve(); await page.close(); }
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
                : body.text === "/api-options" ? { type: "extension_ui_request", id: "widget", method: "setWidget",
                  widgetLines: ["\x1b[31mfirst\x1b]unfinished", "second"] }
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
      await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText("Custom extension help");
      await submit("/api-options");
      const widget = page.locator('.prompt-command-notice[role="status"] pre');
      await expect(widget).toHaveText("first\nsecond");
      await expect(widget.locator("span")).toHaveText("first");
      await submit("/mcp");
      await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText("MCP project: /project");
      await submit("/custom-settings");
      await page.getByRole("button", { name: "Inspect", exact: true }).click();
      await page.getByRole("textbox", { name: "Custom value" }).fill("custom-browser-value");
      await page.getByRole("button", { name: "提交", exact: true }).click();
      await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText("Custom setting saved");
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

test("native Pi components keep the draft, focus, paste and keys with the foreground session", { timeout: 25000 }, async () => {
  const page = await browser.newPage();
  const inputs = [], subscriptions = [];
  const above = { kind: "tui", area: "above", key: crypto.randomUUID(), focus: crypto.randomUUID(), multiline: true };
  const below = { kind: "tui", area: "below", key: crypto.randomUUID(), focus: null, multiline: false };
  let opened = false;
  try {
    await routeFixtureApi(page, async route => {
      const request = route.request();
      const body = request.postDataJSON();
      let result = { providers: [], models: [] };
      if (request.url().endsWith("/extension_command")) {
        result = { instance: body.workbenchSessionId, commands: [] };
      }
      if (request.url().endsWith("/session_tui_stream")) {
        subscriptions.push(body.keys);
        assert.equal(request.headers()["x-pi-n-operation"], undefined);
        const frames = body.keys.map(key => {
          const data = "\x1b[2J\x1b[H" + (key === above.key ? "\x1b[31mSelect\x1b[0m\r\n选择" : "ready");
          return "data: " + JSON.stringify({ key, cols: 40, rows: key === above.key ? 2 : 1, data }) + "\n\n";
        });
        return route.fulfill({ contentType: "text/event-stream", body: frames.join("") });
      }
      if (request.url().endsWith("/session_ui")) {
        if (body.operation === "tui") {
          assert.ok(request.headers()["x-pi-n-operation"]);
          if (body.data) {
            inputs.push(body);
            if (body.data === "\x1b") opened = false;
          }
          result = null;
        } else result = { graph: opened ? [above, below] : [below], serial: [] };
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const input = page.locator(".prompt-box-textarea");
    const focused = page.locator(".prompt-session-tui[data-focused]");
    const keys = () => inputs.map(item => item.data);
    await expect(page.locator(".prompt-session-status .xterm-rows")).toContainText("ready");
    await input.fill("existing draft");
    const strip = page.locator(".prompt-session-status");
    await strip.hover();
    await strip.getByRole("button", { name: "隐藏扩展状态" }).click();
    await expect(strip.locator(".prompt-status-entry")).toHaveCSS("opacity", "0");
    await page.mouse.move(1, 1);
    await strip.hover();
    await strip.getByRole("button", { name: "固定扩展状态" }).click();
    await page.mouse.move(1, 1);
    await expect(strip.locator(".xterm-rows")).toContainText("ready");
    assert.deepEqual(keys(), []);
    await expect(input).toBeFocused();
    opened = true;
    await expect(focused.locator(".xterm-rows")).toContainText("选择");
    await expect(focused.locator("textarea")).toBeFocused();
    await expect(input).toBeDisabled();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.type("ab");
    await page.keyboard.insertText("中文");
    await focused.locator("textarea").evaluate(node => {
      const data = new DataTransfer();
      data.setData("text/plain", "two\nlines");
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect.poll(keys).toEqual(["\x1b[B", "a", "b", "中文", "\x1b[200~two\rlines\x1b[201~"]);
    await page.getByText("Switch mode").click();
    await expect(focused).toHaveCount(0);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("existing draft");
    await page.getByText("Switch mode").click();
    await expect(focused.locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("existing draft");
    assert.equal(keys().at(-1), "\x1b");
    assert.ok(inputs.every(item => item.key === above.key && item.focus === above.focus));
    assert.ok(subscriptions.some(keys => keys.includes(above.key) && keys.includes(below.key)));
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { await page.close(); }
});

test("Pi editor routes only foreground shortcuts, mirrors selections and preserves IME and normal typing", { timeout: 25000 }, async () => {
  const page = await browser.newPage();
  const events = [];
  const editor = (key, terminal) => ({ kind: "editor", key, triggers: [], arguments: [], providers: false,
    shortcuts: ["alt+ctrl+z"], terminal });
  const graph = editor(crypto.randomUUID(), true);
  const serial = editor(crypto.randomUUID(), false);
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        result = body.operation === "pending_opening" ? null : { instance: body.workbenchSessionId, commands: [] };
      }
      if (route.request().url().endsWith("/session_ui")) {
        if (body.operation === "editor") {
          events.push(body);
          result = body.request.kind === "sync" ? null :
            ["\x1b[122;7u", " "].includes(body.request.data) ? { consumed: true }
              : { data: body.request.data === "x" ? "X" : body.request.data };
        } else result = { serial: [serial], graph: [graph] };
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const input = page.locator("textarea").first();
    const keys = () => events.filter(e => e.request.kind === "key");
    await expect.poll(() => events.at(-1)?.key).toBe(graph.key);
    await input.fill("aXXb");
    await input.evaluate(el => el.setSelectionRange(1, 3));
    await input.press("Control+Alt+z");
    await expect.poll(() => keys().length).toBe(1);
    assert.equal(keys()[0].key, graph.key);
    assert.deepEqual([keys()[0].request.text, keys()[0].request.start, keys()[0].request.end], ["aXXb", 1, 3]);
    await input.fill("");
    await input.pressSequentially("axb c");
    await expect(input).toHaveValue("aXbc");
    assert.ok(keys().every(e => e.key === graph.key));
    const prior = keys().length;
    await input.evaluate(el => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: " ", isComposing: true, bubbles: true }));
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await page.getByText("Switch mode").click();
    await expect.poll(() => events.at(-1)?.key).toBe(serial.key);
    assert.equal(keys().length, prior);
    await input.press("Control+Alt+z");
    await expect.poll(() => keys().at(-1)?.key).toBe(serial.key);
    await expect(input).toHaveValue("aXbc");
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { await page.close(); }
});

test("Pi completions use the original provider and reject stale results, including after a role change", { timeout: 25000 }, async () => {
  const page = await browser.newPage();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const binding = { kind: "editor", key: crypto.randomUUID(), terminal: false, shortcuts: [],
    providers: true, triggers: ["!"], arguments: ["choose"] };
  const applied = [];
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        result = body.operation === "pending_opening" ? null :
          { instance: body.workbenchSessionId, commands: [{ name: "choose", source: "extension" }] };
      }
      if (route.request().url().endsWith("/session_ui")) {
        if (body.operation === "editor") {
          const req = body.request;
          if (req.kind === "suggest") {
            if (req.text === "!slow") { started.resolve(); await release.promise; }
            result = { suggestions: { token: req.revision, items: [{
              label: "\x1b[3mResult\x1b[23m " + req.text, description: "\x1b[4mPi\x1b[m", value: "unused",
            }] } };
          } else if (req.kind === "apply") {
            applied.push(req);
            result = { edit: { text: "one\nfinish()", caret: 11 } };
          } else result = null;
        } else result = { serial: [], graph: [binding] };
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const input = page.locator("textarea").first();
    await input.fill("/choose bl");
    await expect(page.locator(".suggestion-item-title")).toHaveText("Result /choose bl");
    await expect(page.locator(".suggestion-item-title").getByText("Result", { exact: true })).toHaveCSS("font-style", "italic");
    await expect(page.locator(".suggestion-item-subtitle span")).toHaveCSS("text-decoration-line", "underline");
    await input.press("Tab");
    await expect(input).toHaveValue("one\nfinish()");
    await expect.poll(() => input.evaluate(el => el.selectionStart)).toBe(11);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].token, applied[0].revision);
    await input.fill("!slow");
    await started.promise;
    await input.fill("!new");
    await expect(page.locator(".suggestion-item-title")).toHaveText("Result !new");
    await page.getByText("Switch mode").click();
    release.resolve();
    await expect(page.locator(".prompt-session-suggestions")).toHaveCount(0);
    await expect(input).toHaveValue("!new");
    assert.equal(applied.length, 1);
  } finally { release.resolve(); await page.close(); }
});

test("session prompts can unblock startup and deliver delayed editor updates inline", { timeout: 25000 }, async () => {
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  const ready = Promise.withResolvers();
  const replies = [];
  let instance;
  const item = (method, extra) => ({ kind: "interaction", key: crypto.randomUUID(),
    request: { type: "extension_ui_request", id: crypto.randomUUID(), method, ...extra } });
  const ask = item("confirm", { title: "Enable dictation?" });
  const write = item("set_editor_text", { text: "new text" });
  let pending = [ask];
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/workbench_session")) {
        if (body.operation === "open") instance = "home:" + crypto.randomUUID();
        if (body.operation === "select") await ready.promise;
        result = { workbenchSessionId: instance, sessionBinding: crypto.randomUUID() };
      }
      if (route.request().url().endsWith("/extension_command")) {
        result = { instance: body.workbenchSessionId, commands: [] };
      }
      if (route.request().url().endsWith("/session_ui")) {
        if (body.operation === "respond") {
          replies.push([body.key, body.response]);
          pending = pending.filter(row => row.key !== body.key);
          if (body.key === ask.key) ready.resolve();
          result = null;
        } else {
          result = { serial: [], graph: instance === body.workbenchSessionId ? pending : [] };
        }
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true, workbenchSession: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const panel = page.locator('.prompt-box-container > .prompt-session-panel[data-placement="above"]');
    const editor = page.locator(".prompt-box-textarea");
    await expect(panel).toContainText(ask.request.title);
    await panel.locator("button").first().click();
    await expect.poll(() => replies).toEqual([[ask.key, { confirmed: true }]]);
    await editor.fill("keep my draft");
    const confirm = item("confirm", { title: "Use this workspace?" });
    const warning = item("notify", { message: "Check settings", notifyType: "warning" });
    pending = [write, warning, confirm];
    await expect(panel.getByRole("group", { name: confirm.request.title })).toBeVisible();
    await expect(panel).not.toContainText(write.request.text);
    await expect(panel.locator('.prompt-command-notice[data-severity="warning"]')).toHaveText(warning.request.message);
    await waitForPanelLayout(page);
    const closing = await panel.evaluate(el => new Promise(resolve => {
      const row = el.querySelector(".prompt-command-notice");
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve([row.inert, row.getAnimations().length, el.getAnimations().length]);
      });
      observer.observe(row, { attributes: true, attributeFilter: ["inert"] });
      row.querySelector("button").click();
    }));
    assert.deepEqual(closing, [true, 1, 0], "only the outgoing notification animates");
    await expect.poll(() => replies.at(-1)).toEqual([warning.key, {}]);
    await panel.getByRole("group").locator("button").first().click();
    await expect.poll(() => replies.at(-1)).toEqual([confirm.key, { confirmed: true }]);
    await expect(panel).toContainText(write.request.text);
    await expect(editor).toHaveValue("keep my draft");
    await panel.locator("button").first().click();
    await expect(editor).toHaveValue("keep my draft\nnew text");
    await expect.poll(() => replies.at(-1)).toEqual([write.key, {}]);
    await editor.fill("");
    pending = [item("set_editor_text", { text: "filled when empty" })];
    await expect(editor).toHaveValue("filled when empty");
    await expect.poll(() => replies.length).toBe(5);
    await expect(panel).toHaveCount(0);
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { ready.resolve(); await page.close(); }
});

test("inline plugin forms retain their own edits across role and visibility changes and return the original choice", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  const item = (method, extra) => ({ kind: "interaction", key: crypto.randomUUID(),
    request: { type: "extension_ui_request", id: crypto.randomUUID(), method, ...extra } });
  const graph = item("editor", { title: "Notes", prefill: "Original" });
  const direct = item("input", { title: "Notes" });
  const choice = "\x1b[32m发布\x1b[0m目标";
  const pick = item("select", { title: "\x1b[1mChoose a destination\x1b[0m", message: "\x1b[3mProject\x1b[23m",
    options: [choice, "a".repeat(240), ...Array.from({ length: 10 }, (_, i) => "Folder " + i)] });
  const pending = { graph: [graph, pick], serial: [direct] };
  const answers = [];
  try {
    await routeFixtureApi(page, async route => {
      const endpoint = route.request().url().split("/").at(-1);
      const body = route.request().postDataJSON();
      let result = null;
      if (endpoint === "extension_command" && body.operation === "catalog") {
        result = { instance: body.workbenchSessionId, commands: [] };
      } else if (endpoint === "session_ui" && body.operation === "respond") {
        answers.push([body.key, body.response]);
        for (const key of ["graph", "serial"]) pending[key] = pending[key].filter(row => row.key !== body.key);
      } else if (endpoint === "session_ui") result = pending;
      else if (endpoint === "provider_auth") result = { models: [], providers: [] };
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const field = page.getByRole("textbox", { name: "Notes", exact: true });
    const toggle = page.getByText("Switch mode", { exact: true });
    await expect(field).toHaveValue("Original");
    await field.fill("half written");
    await toggle.click();
    await expect(field).toHaveValue("");
    await field.fill("direct only");
    await toggle.click();
    await expect(field).toHaveValue("half written");
    const hide = hidden => page.evaluate(value => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await hide(true);
    await expect(field).toHaveCount(0);
    await hide(false);
    await expect(field).toHaveValue("half written");
    assert.deepEqual(answers, []);
    await field.press("ControlOrMeta+Enter");
    const panel = page.locator('.prompt-session-panel[data-placement="above"]');
    await expect(panel.locator("strong")).toHaveText("Choose a destination");
    await expect(panel.locator("strong span")).toHaveCSS("font-weight", "700");
    await expect(panel.locator("p span")).toHaveCSS("font-style", "italic");
    await expect(panel.getByRole("button", { name: "发布目标", exact: true })).toBeVisible();
    assert.ok(await panel.locator(".prompt-command-ui").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const search = panel.getByRole("searchbox");
    await search.fill("发布目标");
    const option = panel.getByRole("button", { name: "发布目标", exact: true });
    await expect(option.getByText("发布", { exact: true })).toHaveCSS("color", "rgb(5, 150, 105)");
    assert.equal(await option.textContent(), "发布目标");
    await waitForPanelLayout(page);
    const gaps = await option.evaluate(el => {
      const section = el.closest(".prompt-session-content");
      const editor = section.closest(".prompt-box-container").querySelector(".prompt-box-textarea");
      const divider = section.getBoundingClientRect().bottom;
      return {
        above: divider - parseFloat(getComputedStyle(section).borderBottomWidth) - el.getBoundingClientRect().bottom,
        below: editor.getBoundingClientRect().top + parseFloat(getComputedStyle(editor).paddingTop) - divider,
      };
    });
    assert.ok(gaps.above > 0 && Math.abs(gaps.above - gaps.below) < 1, JSON.stringify(gaps));
    await expectComposerFont(option);
    await expect(option).toHaveCSS("border-top-width", "0px");
    await expect(option).toHaveCSS("text-decoration-line", "none");
    const beforeHover = await option.boundingBox();
    await option.hover();
    await expect(option).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(option).toHaveCSS("text-decoration-line", "underline");
    assert.deepEqual(await option.boundingBox(), beforeHover);
    await toggle.click();
    await expect(field).toHaveValue("direct only");
    await field.press("Escape");
    await expect(field).toHaveCount(0);
    await toggle.click();
    await expect(search).toHaveValue("发布目标");
    await search.press("Enter");
    await expect.poll(() => answers).toEqual([
      [graph.key, { value: "half written" }], [direct.key, { cancelled: true }], [pick.key, { value: choice }],
    ]);
    await expect(page.locator(".prompt-box-textarea")).toHaveValue("");
    await expect(panel).toHaveCount(0);
  } finally { await page.close(); }
});

test("Home session widgets follow both roles independently of commands and draft edits", async () => {
  const page = await browser.newPage();
  const widget = (text, below = false) => ({ kind: "widget", key: "shared", lines: [text], below });
  const status = { kind: "status", key: "shared", text: "still running" };
  const display = { graph: [status, widget("\x1b[32mfirst\x1b[0m")], serial: [] };
  const commands = [];
  const homes = new Map();
  try {
    await routeFixtureApi(page, async route => {
      const command = route.request().url().split("/").at(-1);
      const { operation, workbenchSessionId, repository } = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (workbenchSessionId) {
        if (!homes.has(repository)) homes.set(repository, workbenchSessionId);
        assert.equal(workbenchSessionId, homes.get(repository));
      }
      if (command === "extension_command" && operation === "pending_opening") {
        return route.fulfill({ json: { result: null } });
      }
      if (command === "extension_command") {
        commands.push(operation);
        result = { instance: workbenchSessionId, commands: [] };
      }
      if (command === "session_ui") {
        assert.equal(operation, "home");
        assert.ok(workbenchSessionId?.startsWith('home:'));
        result = repository === "/project" ? display : { serial: [], graph: [] };
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const input = page.locator("textarea").first();
    const above = page.locator('.prompt-session-panel[data-placement="above"]');
    const below = page.locator('.prompt-session-panel[data-placement="below"]');
    const strip = page.locator(".prompt-session-status");
    await expect(above.locator(".prompt-session-item")).toHaveText("first");
    await expect(above.locator(".prompt-session-item span")).toHaveCSS("color", "rgb(5, 150, 105)");
    await expectComposerFont(above.locator(".prompt-session-item"));
    await expect(strip).toHaveText(status.text);
    await expect(below).toHaveCount(0);
    display.graph[1] = widget("\x1b[38;5;196mfirst\x1b[0m");
    await expect(above.locator(".prompt-session-item span")).toHaveCSS("color", "rgb(255, 0, 0)");
    for (const token of ["/", "@"]) {
      await input.fill(token);
      await expect(above.locator(".prompt-session-suggestions")).toBeVisible();
      await expect(above.locator(".prompt-session-item")).toContainText("first");
      await input.press("Escape");
      await expect(above.locator(".prompt-session-suggestions")).toHaveCount(0);
      await expect(above.locator(".prompt-session-item")).toBeVisible();
      await expect(strip).toContainText(status.text);
    }
    await input.fill("keep this draft");
    display.graph[1] = widget("second");
    await expect(above).toContainText("second");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("keep this draft");
    await page.getByText("Switch mode").click();
    display.serial = [{ ...widget("another role", true), lines: ["\x1b[38;5;67manother role", "in progress"] }];
    // Both sessions keep their own values. Only plugin text is visible,
    // including after the original session moves to the background.
    await expect(above.locator(".prompt-session-item")).toHaveText("second");
    await expect(strip.locator(".prompt-session-item")).toHaveText(["another role in progress", status.text]);
    const lowerWidget = strip.locator(".prompt-session-item").filter({ hasText: "another role" });
    await expect(lowerWidget.locator("span")).toHaveText("another role");
    await expect(lowerWidget.locator("span")).toHaveCSS("color", "rgb(95, 135, 175)");
    await expect(lowerWidget).toHaveText("another role in progress");
    await lowerWidget.hover();
    await expect(strip.locator(".prompt-session-item[title]")).toHaveCount(0);
    await expect(below).toHaveCount(0);
    display.graph = [status];
    await expect(above).toHaveCount(0);
    await expect(strip).toContainText(status.text);
    display.graph = [];
    await expect(strip).not.toContainText(status.text);
    await expect(strip).toContainText("another role");
    await page.getByText("Switch project").click();
    await expect(strip).toHaveCount(0);
    assert.ok(commands.every(operation => operation === "catalog"));
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, []);
  } finally { await page.close(); }
});

test("plugin status scrolls between tools and model without moving the composer controls", async () => {
  const page = await browser.newPage({ viewport: { width: 1260, height: 850 }, reducedMotion: "no-preference" });
  let graph = [];
  try {
    await routeFixtureApi(page, async route => {
      const endpoint = route.request().url().split("/").at(-1);
      const result = endpoint === "session_ui" ? { graph, serial: [] }
        : endpoint === "extension_command" && route.request().postDataJSON().operation === "pending_opening" ? null
        : endpoint === "extension_command" ? { instance: route.request().postDataJSON().workbenchSessionId, commands: [] }
        : { providers: [], models: [] };
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?ready');
    const strip = page.locator(".prompt-session-status");
    const layout = () => page.evaluate(() => ["textarea", ".prompt-box-left-actions", ".prompt-box-right-actions",
      ".prompt-box-send-btn", ".prompt-box-container", ".prompt-box-model-picker", ".composer-tools-trigger"].map(selector => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return [x, y, width, height];
      }));
    await page.locator(".prompt-box-left-actions").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const before = await layout();
    graph = [{ kind: "status", key: "upload", text: "Uploading attachments" }];
    await expect(strip).toHaveText("Uploading attachments");
    await expect(strip).toHaveAttribute("tabindex", "-1");
    const rect = await strip.boundingBox();
    const [left, top, width, height] = before[6];
    assert.ok(rect.x >= left + width && rect.x + rect.width <= before[5][0]);
    assert.ok(Math.abs(rect.y + rect.height / 2 - top - height / 2) < 2);
    assert.deepEqual(await layout(), before);
    const hide = strip.getByRole("button", { name: "隐藏扩展状态" });
    const pin = strip.getByRole("button", { name: "固定扩展状态" });
    const upload = strip.locator(".prompt-status-entry").filter({ hasText: "Uploading" });
    const pinIcon = upload.locator(".lucide-pin");
    await expect(hide).toHaveCSS("opacity", "0");
    await strip.hover();
    await expect(hide).toHaveCSS("opacity", "1");
    await expect(pinIcon).toHaveCSS("opacity", "0");
    const text = await upload.locator(".prompt-session-item").boundingBox();
    assert.ok((await hide.boundingBox()).x - text.x - text.width >= 6);
    assert.deepEqual(await strip.boundingBox(), rect);
    await hide.click();
    assert.equal(await pinIcon.evaluate(icon => icon.getAnimations().some(a =>
      a.effect.getKeyframes().some(frame => Number(frame.opacity) > 0))), false, "the pin cannot flash during dismissal");
    await expect(upload).toHaveCSS("opacity", "0");
    assert.deepEqual(await strip.boundingBox(), rect, "the hidden hit target matches the rendered status");
    await expect(pinIcon).toHaveCSS("opacity", "0");
    await expect(pin).toHaveCount(0);
    await page.mouse.move(1, 1);
    for (const selector of [".composer-tools-trigger", ".prompt-box-model-picker", ".prompt-box-send-btn"]) {
      await page.locator(selector).hover();
      await expect(upload).toHaveAttribute("data-state", "hidden");
    }
    const midY = rect.y + rect.height / 2;
    await page.mouse.move(rect.x + rect.width + 2, midY);
    await expect(upload).toHaveAttribute("data-state", "hidden");
    await page.mouse.move(text.x + text.width / 2, midY);
    await expect(upload).toHaveCSS("opacity", "1");
    await expect(pin).toHaveCSS("opacity", "1");
    await expect(pinIcon).toHaveCSS("opacity", "1");
    await page.mouse.move(rect.x + rect.width + 2, midY);
    await expect(upload).toHaveCSS("opacity", "0");
    assert.deepEqual(await layout(), before);
    await strip.focus();
    await expect(pin).toBeVisible();
    await page.locator(".prompt-box-textarea").focus();
    await expect(upload).toHaveCSS("opacity", "0");
    graph = [{ ...graph[0], text: "Uploading 99%" }, { kind: "widget", key: "upload", below: true, lines: ["Connected"] }];
    const widget = strip.locator(".prompt-status-entry").filter({ hasText: "Connected" });
    await expect(widget).toBeVisible();
    await expect(upload).toBeHidden();
    await strip.hover();
    await expect(upload).toHaveText("Uploading 99%");
    await pin.click();
    await page.mouse.move(1, 1);
    await expect(hide.first()).toHaveCSS("opacity", "0");
    await expect(pinIcon).toHaveCSS("opacity", "0");
    await expect(upload).toBeVisible();
    await widget.hover();
    await hide.last().click();
    await expect(widget).toBeHidden();
    await expect(upload).toBeVisible();
    graph = [{ ...graph[0], text: "Transcribing a long message ".repeat(24) }];
    await expect(widget).toHaveCount(0);
    await expect.poll(() => strip.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    const long = await strip.boundingBox();
    assert.ok(long.x >= left + width && long.x + long.width <= before[5][0]);
    await expect(strip).toHaveAttribute("tabindex", "0");
    await strip.focus();
    await strip.press("End");
    assert.ok(await strip.evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1));
    await strip.press("ArrowLeft");
    assert.ok(await strip.evaluate(el => el.scrollLeft + el.clientWidth < el.scrollWidth));
    await strip.press("Home");
    assert.equal(await strip.evaluate(el => el.scrollLeft), 0);
    await page.locator(".prompt-box-textarea").focus();
    await strip.hover();
    const closeRect = await hide.boundingBox();
    assert.ok(closeRect.x >= long.x && closeRect.x + closeRect.width <= long.x + long.width + 1,
      "a long status can be hidden without scrolling to the end");
    await page.mouse.wheel(0, 140);
    await expect.poll(() => strip.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    await page.mouse.move(1, 1);
    await expect.poll(() => strip.evaluate(el => el.hasAttribute("data-scrolling"))).toBe(false);
    assert.deepEqual(await layout(), before);
    graph = [...graph, { kind: "widget", key: "upload", below: true, lines: ["Connected again"] }];
    await expect(widget).toHaveText("Connected again");
    await expect(widget).toBeVisible();
    graph = [];
    await expect(strip).toHaveCount(0);
    assert.deepEqual(await layout(), before);
  } finally { await page.close(); }
});

test("session display ignores a late Run read after the composer changes owner", async () => {
  const page = await browser.newPage();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await routeFixtureApi(page, async route => {
      const { operation, runId, sessionId } = route.request().postDataJSON();
      if (operation === "pending_opening") return route.fulfill({ json: { result: null } });
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/session_ui")) {
        assert.equal(operation, "run");
        assert.equal(sessionId, "node-session");
        if (runId === "run-a") { waiting.resolve(); await release.promise; }
        result = [{ kind: "status", key: "shared", text: runId }];
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__commands?run&node=a&nodeSessionId=node-session');
    await waiting.promise;
    await page.getByText("Switch run").click();
    const panel = page.locator(".prompt-session-status");
    await expect(panel).toHaveText("run-b");
    release.resolve();
    await expect(panel).toHaveText("run-b");
    await expect(page.locator(".prompt-command-notice")).toHaveCount(0);
  } finally { release.resolve(); await page.close(); }
});

test("a same-address restart retires the old Home opening, not the text or files in the editor", { timeout: 25_000 }, async () => {
  const page = await browser.newPage();
  const reply = Promise.withResolvers();
  const oldInput = Promise.withResolvers();
  const selected = [];
  let epoch = fixtureEpoch;
  try {
    await routeFixtureApi(page, async route => {
      const name = route.request().url().split("/").at(-1);
      const body = route.request().postDataJSON();
      const headers = { "x-pi-n-instance": epoch };
      let result = {};
      if (name === "workbench_session") {
        assert.notEqual(body.operation, "release", "do not submit an old binding to the new backend");
        result = { workbenchSessionId: body.workbenchSessionId ?? "home:" + crypto.randomUUID(),
          sessionBinding: crypto.randomUUID() };
        if (body.operation === "select") selected.push(result);
      } else if (name === "session_ui") result = { serial: [], graph: [] };
      else if (name === "extension_command") {
        if (body.operation === "catalog") result = { instance: body.workbenchSessionId, commands: [] };
        else {
          assert.equal(body.operation, "pending_opening");
          result = null;
          if (epoch === fixtureEpoch) {
            oldInput.resolve();
            await reply.promise;
            result = { instance: body.workbenchSessionId, ticket: crypto.randomUUID(), goal: "obsolete" };
          }
        }
      } else if (name === "list_files") result = { files: [] };
      else if (name === "provider_auth") result = { providers: [], models: [] };
      return route.fulfill({ json: { result }, headers });
    }, { workbenchSession: true, sessionUi: true, pendingOpening: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    await oldInput.promise;
    const input = page.locator("textarea").first();
    await input.fill("local input");
    await page.locator('input[type="file"]').first().setInputFiles({
      name: "local.txt", mimeType: "text/plain", buffer: Buffer.from("local"),
    });
    const badge = page.locator(".prompt-box-file-badge");
    await expect(badge).toContainText("local.txt");
    epoch = crypto.randomUUID();
    await page.evaluate(async () => {
      const { workspaceCatalog } = await import("/src/services/backend/catalog.ts");
      await workspaceCatalog.listFiles("/probe", true);
    });
    await expect.poll(() => selected.length).toBe(2);
    assert.notEqual(selected[0].workbenchSessionId, selected[1].workbenchSessionId);
    reply.resolve();
    await expect(input).toHaveValue("local input");
    await expect(badge).toContainText("local.txt");
    await expect(page.locator("output")).toContainText('"calls":[]');
    await badge.locator("button").click();
    await input.press("Enter");
    await expect.poll(async () => JSON.parse(await page.locator("output").textContent()).calls)
      .toEqual([{ prompt: "local input", ...selected[1] }]);
  } finally { reply.resolve(); await page.close(); }
});

test("an immediate mode choice skips speculative startup and sending does not wait for a timer", async () => {
  const page = await browser.newPage();
  const modes = [];
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    page.on("request", request => {
      if (!request.url().endsWith('/workbench_session')) return;
      const body = request.postDataJSON();
      if (body.operation === 'select') modes.push(body.mode);
    });
    await routeFixtureApi(page, route => route.fulfill({ json: { result: { providers: [], models: [] } } }));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    await page.getByText("Switch mode", { exact: true }).evaluate(button => button.click());
    const input = page.locator('textarea').first();
    await input.fill('send in Direct');
    await input.press('Enter');
    await expect.poll(async () => JSON.parse(await page.locator('output').textContent()).calls.length).toBe(1);
    await page.clock.runFor(500);
    assert.deepEqual(modes, ['serial']);
  } finally { await page.close(); }
});

test("a mode switch can submit on one Home before the previous cold role answers", { timeout: 15000 }, async () => {
  const page = await browser.newPage();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const home = { workbenchSessionId: 'home:' + crypto.randomUUID(), sessionBinding: crypto.randomUUID() };
  const selected = { ...home, sessionBinding: crypto.randomUUID() };
  const writes = [];
  try {
    await routeFixtureApi(page, async route => {
      if (!route.request().url().endsWith('/workbench_session')) {
        return route.fulfill({ json: { result: { providers: [], models: [] } } });
      }
      const body = route.request().postDataJSON();
      writes.push(body);
      if (body.operation === 'prepare' && body.mode === 'graph') {
        pending.resolve();
        await release.promise;
      }
      const result = body.operation === 'open' ? home : body.operation === 'select' ? selected : null;
      await route.fulfill({ json: { result } });
    }, { workbenchSession: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    await pending.promise;
    await page.getByText('Switch mode', { exact: true }).click();
    const input = page.locator('textarea').first();
    await input.fill('do not wait for Planner');
    await input.press('Enter');
    await expect.poll(async () => JSON.parse(await page.locator('output').textContent()).calls)
      .toEqual([{ prompt: 'do not wait for Planner', ...selected }]);
    const finished = page.waitForResponse(response => response.url().endsWith('/workbench_session') &&
      response.request().postDataJSON().mode === 'graph');
    release.resolve();
    await finished;
    assert.equal(writes.filter(w => w.operation === 'open').length, 1);
    assert.deepEqual(writes.filter(w => w.operation === 'select').map(w => [w.mode, w.sessionBinding]),
      [['serial', home.sessionBinding]]);
  } finally { release.resolve(); await page.close(); }
});

test("a transient workbench selection refusal retries only select on the same Home", { timeout: 15000 }, async () => {
  const page = await browser.newPage({ locale: 'en-US' });
  const writes = [];
  const opened = { workbenchSessionId: 'home:' + crypto.randomUUID(), sessionBinding: crypto.randomUUID() };
  const selected = { ...opened, sessionBinding: crypto.randomUUID() };
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith('/workbench_session')) {
        writes.push(body);
        if (writes.length === 2) return route.fulfill({ status: 409, json: { errorInfo: {
          code: 'SESSION_IN_USE', message: 'still busy', retryable: false,
        } } });
        result = body.operation === 'open' ? opened : selected;
      }
      await route.fulfill({ json: { result } });
    }, { workbenchSession: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const input = page.locator('textarea').first();
    await input.fill('do not lose this');
    const retry = page.locator('.landing-delivery-warning').getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible({ timeout: 2500 });
    for (const dark of [false, true]) {
      const colors = await page.locator(".landing-delivery-warning").evaluate((el, dark) => {
        document.documentElement.classList.toggle("dark", dark);
        const style = getComputedStyle(el);
        return [style.getPropertyValue("--status-danger-text").trim(), style.color];
      }, dark);
      assert.deepEqual(colors, dark ? ["#FFB5B5", "rgb(255, 181, 181)"] : ["#B91C1C", "rgb(185, 28, 28)"]);
    }
    await retry.click();
    await expect.poll(() => writes.map(w => w.operation)).toEqual(['open', 'prepare', 'select']);
    assert.equal(writes[2].sessionBinding, opened.sessionBinding);
    assert.equal(writes[2].refresh, undefined);
    await expect(page.locator('.landing-delivery-warning')).toHaveCount(0);
    await expect(input).toHaveValue('do not lose this');
    await input.press('Enter');
    await expect.poll(async () => JSON.parse(await page.locator('output').textContent()).calls)
      .toEqual([{ prompt: 'do not lose this', ...selected }]);
  } finally { await page.close(); }
});

test("a leaving page relinquishes its own workbench references but a cached page keeps them", async () => {
  const page = await browser.newPage();
  const writes = [];
  try {
    page.on('request', request => {
      if (request.url().endsWith('/workbench_session')) writes.push(request.postDataJSON());
    });
    await routeFixtureApi(page, route => route.fulfill({ json: { result: { providers: [], models: [] } } }));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    await expect.poll(() => writes.filter(w => w.operation === 'select').length).toBe(1);
    await page.getByText('Switch project', {exact:true}).click();
    await expect.poll(() => writes.filter(w => w.operation === 'select').length).toBe(2);
    const leave = persisted => page.evaluate(persisted =>
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted })), persisted);
    await leave(true);
    assert.ok(!writes.some(w => w.operation === 'abandon'));
    await leave(false);
    await expect.poll(() => writes.filter(w => w.operation === 'abandon').length, {timeout: 2500}).toBe(1);
    assert.deepEqual(writes.find(w => w.operation === 'abandon').leaseIds,
      writes.filter(w => w.operation === 'open').map(w => w.leaseId));
  } finally { await page.close(); }
});

test("a replacement backend never receives an orphan lease from the previous epoch", async () => {
  const page = await browser.newPage();
  const marker = "pi-n:workbench:" + crypto.randomUUID();
  const lease = crypto.randomUUID();
  const abandoned = [];
  try {
    page.on("request", request => {
      if (request.url().endsWith("/workbench_session") && request.postDataJSON().operation === "abandon")
        abandoned.push(...request.postDataJSON().leaseIds);
    });
    await routeFixtureApi(page, route => route.fulfill({ json: { result: { providers: [], models: [] } } }));
    await page.addInitScript(({ marker, lease }) => localStorage.setItem(marker, crypto.randomUUID() + "," + lease),
      { marker, lease });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), marker)).toBeNull();
    assert.deepEqual(abandoned, []);
  } finally { await page.close(); }
});

test("only a destroyed document's Home is reclaimed by a sibling, not a quiet or cached tab", { timeout: 30000 }, async () => {
  const context = await browser.newContext();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`;
  const writes = [];
  context.on("request", request => {
    if (request.url().endsWith("/workbench_session")) writes.push(request.postDataJSON());
  });
  await routeFixtureApi(context, route => route.fulfill({ json: { result: { providers: [], models: [] } } }));
  const open = async () => {
    const count = writes.filter(w => w.operation === "open").length + 1;
    const page = await context.newPage();
    await page.goto(url);
    await expect.poll(() => writes.filter(w => w.operation === "select").length).toBe(count);
    const id = writes.filter(w => w.operation === "open")[count - 1].leaseId;
    await page.waitForFunction(id => Object.keys(localStorage).some(key =>
      key.startsWith("pi-n:workbench:") && localStorage.getItem(key).includes(id)), id, { timeout: 4000 });
    return page;
  };
  const abandoned = () => writes.filter(w => w.operation === "abandon").flatMap(w => w.leaseIds);
  try {
    const quiet = await open();
    const cached = await open();
    await cached.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    const crashed = await open();
    await crashed.getByText("Switch project", { exact: true }).click();
    await expect.poll(() => writes.filter(w => w.operation === "select").length).toBe(4);
    const leases = writes.filter(w => w.operation === "open").map(w => w.leaseId);
    await expect.poll(() => crashed.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("pi-n:workbench:")).length)).toBe(2);
    // A renderer crash dispatches neither pagehide nor a cleanup POST.
    const cdp = await context.newCDPSession(crashed);
    const stopped = crashed.waitForEvent("crash");
    void cdp.send("Page.crash").catch(() => {});
    await stopped;
    await expect.poll(() => quiet.evaluate(async () => {
      const { held } = await navigator.locks.query();
      return held.filter(lock => lock.name.startsWith("pi-n:workbench:")).length;
    })).toBe(1);

    await quiet.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(abandoned).toEqual(leases.slice(2));
    await cached.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect.poll(() => quiet.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("pi-n:workbench:")).length)).toBe(2);
    await quiet.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.deepEqual(abandoned(), leases.slice(2));
  } finally { await context.close(); }
});

test("Home shares one identity across modes and keeps each project separate", async () => {
  const page = await browser.newPage();
  try {
    const executed = [];
    const selections = new Map();
    page.on("request", request => {
      if (request.url().endsWith("/workbench_session")) {
        const data = request.postDataJSON();
        if (data.operation === "select") selections.set(data.workbenchSessionId, data);
      }
    });
    await routeFixtureApi(page, async route => {
      const { operation, model, workbenchSessionId, sessionBinding, mode, instance } = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith("/provider_auth")) result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        assert.equal(model, undefined);
        if (operation === "catalog") result = { instance: workbenchSessionId, commands: [{ name: "codex-fast", source: "extension" }] };
        if (operation === "execute") executed.push({ model: selections.get(instance).model, instance, sessionBinding, mode });
        if (operation === "poll") {
          const times = executed.filter(call => call.mode === executed.at(-1).mode).length;
          result = { status: "complete", events: [{ method: "notify", message: `Fast mode ${times === 2 ? 'disabled' : 'enabled'} (${executed.at(-1).model}).` }] };
        }
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const composer = page.locator("textarea").first();
    const notice = page.locator('.prompt-command-notice[role="status"]');
    for (const [button, expected] of [[null, "enabled (test/one)"], ["Apply newer settings", "disabled (test/two)"], ["Switch mode", "enabled (test/one)"]]) {
      if (button) await page.getByRole("button", { name: button, exact: true }).click();
      await composer.fill("/codex-fast");
      await composer.press("Escape");
      await composer.press("Enter");
      await expect(notice).toHaveText(`Fast mode ${expected}.`);
    }
    const first = executed[0].instance;
    assert.ok(first.startsWith("home:"));
    assert.deepEqual(executed.map(({ model, instance, mode }) => [model, instance, mode]),
      [["test/one", first, "graph"], ["test/two", first, "graph"], ["test/one", first, "serial"]]);
    assert.equal(new Set(executed.map(call => call.sessionBinding)).size, 3);
    const send = async text => { await composer.fill(text); await composer.press('Enter'); await expect(composer).toHaveValue(''); };
    const switchProject = () => page.getByRole('button', { name: 'Switch project', exact: true }).click();
    await switchProject();
    await send('other');
    await switchProject();
    await send('first');
    const [other, original] = JSON.parse(await page.locator("output").textContent()).calls;
    assert.notEqual(other.workbenchSessionId, first);
    assert.equal(other.prompt, "other");
    assert.equal(selections.get(other.workbenchSessionId).repository, "/other-project");
    assert.ok(other.sessionBinding);
    assert.deepEqual(original, { prompt: "first", workbenchSessionId: first, sessionBinding: executed[2].sessionBinding });
  } finally { await page.close(); }
});

test("Home listener handles expiry silently and starts a fresh session only on the next send", { timeout: 20000 }, async () => {
  const page = await browser.newPage({ locale: "zh-CN" });
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const catalogs = [], probes = [];
  try {
    await routeFixtureApi(page, async route => {
      if (!route.request().url().endsWith("/extension_command")) return route.fulfill({ json: { result: { providers: [], models: [] } } });
      const body = route.request().postDataJSON();
      if (body.operation === "catalog") {
        catalogs.push(body);
        return route.fulfill({ json: { result: { instance: body.workbenchSessionId, commands: [] } } });
      }
      assert.equal(body.operation, "pending_opening");
      probes.push({ workbenchSessionId: body.workbenchSessionId, sessionBinding: body.sessionBinding });
      if (probes.length === 1) {
        first.resolve();
        await release.promise;
        return route.fulfill({ status: 503, json: { error: "temporary failure" } });
      }
      if (probes.length === 2) return route.fulfill({ status: 404, json: { errorInfo: {
        code: "SESSION_NOT_FOUND", message: "private expired session", retryable: false,
      } } });
      return route.fulfill({ json: { result: null } });
    }, { pendingOpening: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const input = page.locator("textarea").first();
    await first.promise;
    await input.fill("保留草稿");
    await input.evaluate(el => el.setSelectionRange(1, 3));
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    const original = await send.elementHandle();
    const missing = page.waitForResponse(r => r.url().endsWith("/extension_command") && r.status() === 404);
    release.resolve();
    await (await missing).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(send).toBeEnabled();
    assert.ok(await send.evaluate((el, original) => el === original, original));
    await expect(send.locator(".lucide-arrow-up")).toBeVisible();
    await expect(input).toBeFocused();
    assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [1, 3]);
    await expect(page.locator(".landing-delivery-warning")).toHaveCount(0);
    await expect(page.getByText("当前会话已失效", { exact: false })).toHaveCount(0);
    assert.equal(catalogs.length, 0);
    assert.deepEqual(probes[0], probes[1]);
    assert.equal(probes.length, 2);
    await expect(input).toHaveValue("保留草稿");
    await expect(page.locator(".prompt-command-notice")).toHaveCount(0);
    await expect(page.locator("output")).toContainText('"calls":[]');
    await send.click();
    await expect.poll(() => probes.length).toBeGreaterThanOrEqual(3);
    assert.notEqual(probes[1].workbenchSessionId, probes[2].workbenchSessionId);
    await expect.poll(async () => JSON.parse(await page.locator("output").textContent()).calls)
      .toEqual([{ prompt: "保留草稿", ...probes[2] }]);
  } finally { release.resolve(); await page.close(); }
});

test("Home listener leaves used plugin state for explicit revalidation and never replays a command", { timeout: 20000 }, async () => {
  const page = await browser.newPage({ locale: "zh-CN" });
  let used = false, expirations = 0, starts = 0, executions = 0;
  try {
    await routeFixtureApi(page, async route => {
      if (!route.request().url().endsWith("/extension_command")) return route.fulfill({ json: { result: { providers: [], models: [] } } });
      const body = route.request().postDataJSON();
      let result = null;
      if (body.operation === "catalog") {
        if (!starts) starts = body.workbenchSessionId;
        assert.equal(body.workbenchSessionId, starts);
        if (used) return route.fulfill({ status: 409, json: { errorInfo: { code: "SESSION_CONTINUITY_LOST", message: "secret" } } });
        result = { instance: body.workbenchSessionId, commands: [{ name: "sample", source: "extension" }] };
      } else if (body.operation === "execute") {
        executions++;
        result = { status: "pending" };
      } else if (body.operation === "poll") {
        used = true;
        result = { status: "complete", events: [] };
      } else if (body.operation === "pending_opening" && used) {
        expirations++;
        return route.fulfill({ status: 409, json: { errorInfo: { code: "SESSION_CONTINUITY_LOST", message: "secret" } } });
      }
      return route.fulfill({ json: { result } });
    }, { pendingOpening: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const input = page.locator("textarea").first();
    await input.fill("/sample");
    await input.press("Escape");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect.poll(() => expirations).toBeGreaterThan(0);
    await expect(page.locator(".prompt-command-notice")).toHaveCount(0);
    await input.fill("/");
    await expect(page.getByRole("button", { name: "刷新指令", exact: true })).toBeEnabled();
    await expect(page.getByText("当前会话已失效", { exact: false })).toHaveCount(0);
    await input.fill("/sample private");
    await input.press("Escape");
    await input.press("Enter");
    await expect(input).toHaveValue("/sample private");
    assert.equal(executions, 1);
    assert.ok(starts.startsWith("home:"));
    await expect(page.locator(".landing-delivery-warning")).toHaveCount(0);
    await expect(page.locator(".prompt-box-send-btn .lucide-arrow-up")).toBeVisible();
    await expect(page.locator("output")).toContainText('"calls":[]');
  } finally { await page.close(); }
});

test("Home listener distinguishes background failures from catalog errors and recovers on menu open", async () => {
  const page = await browser.newPage({ locale: "zh-CN" });
  let reads = 0, mismatch = false;
  try {
    await routeFixtureApi(page, async route => {
      if (!route.request().url().endsWith("/extension_command")) return route.fulfill({ json: { result: { providers: [], models: [] } } });
      const body = route.request().postDataJSON();
      if (body.operation === "catalog") {
        if (mismatch) return route.fulfill({ status: 415, json: { error: "private server details" } });
        return route.fulfill({ json: { result: { instance: body.workbenchSessionId, commands: [] } } });
      }
      assert.equal(body.operation, "pending_opening");
      if (++reads === 1) return route.fulfill({ status: 400, json: { error: "private plugin details" } });
      return route.fulfill({ json: { result: null } });
    }, { pendingOpening: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const notice = page.locator(".prompt-command-notice");
    await expect(notice).toContainText("无法检查扩展消息");
    await expect(notice).not.toContainText(/private|扩展指令加载失败/);
    await page.locator("textarea").first().fill("/");
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(notice).toHaveCount(0);
    mismatch = true;
    await page.getByRole("button", { name: "刷新指令", exact: true }).click();
    const error = page.locator(".prompt-box-suggestions-list [role=status]");
    await expect(error).toContainText("接口版本不匹配");
    await expect(error).not.toContainText(/private|扩展指令加载失败/);
  } finally { await page.close(); }
});

test("Home accepts one prepared extension turn without a previous slash command", async () => {
  const page = await browser.newPage();
  const calls = [];
  const ticket = crypto.randomUUID();
  let owner;
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        calls.push(body.operation);
        if (body.operation === "catalog") result = { instance: body.workbenchSessionId, commands: [] };
        else if (body.operation === "pending_opening") {
          owner = { workbenchSessionId: body.workbenchSessionId, sessionBinding: body.sessionBinding };
          result = { instance: owner.workbenchSessionId, ticket, goal: "input after hooks" };
        }
      }
      await route.fulfill({ json: { result } });
    }, { pendingOpening: true });
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/__commands?ready&intent=1");
    await expect.poll(async () => JSON.parse(await page.locator("output").innerText()).calls.length).toBe(1);
    assert.deepEqual(JSON.parse(await page.locator("output").innerText()).calls,
      [{ prompt: "input after hooks", ...owner, openingTicket: ticket, literalSlash: true }]);
    assert.ok(calls.every(operation => operation === "catalog" || operation === "pending_opening"));
  } finally { await page.close(); }
});

test("Home selects the role before a native extension starts one user turn", { timeout: 30000 }, async () => {
  for (const mode of ["serial", "graph"]) {
    const page = await browser.newPage();
    const catalogs = [], calls = [], ticket = crypto.randomUUID();
    const first = Promise.withResolvers(), release = Promise.withResolvers();
    try {
      await routeFixtureApi(page, async route => {
        const body = route.request().postDataJSON();
        let result = { providers: [], models: [] };
        if (route.request().url().endsWith("/workbench_session")) {
          if (body.operation === "select") { first.resolve(); await release.promise; }
          result = { workbenchSessionId: body.workbenchSessionId ?? "home:" + crypto.randomUUID(),
            sessionBinding: crypto.randomUUID() };
        }
        if (route.request().url().endsWith("/extension_command")) {
          if (body.operation === "catalog") {
            catalogs.push(body);
            result = { instance: body.workbenchSessionId, commands: [{ name: "sample", source: "extension" }] };
          } else if (body.operation === "pending_opening") {
            result = null;
          } else {
            calls.push(body);
            result = body.operation === "poll"
              ? { status: "complete", events: [], opening: { instance: body.instance, ticket, goal: "expanded by Pi" } }
              : { status: "pending" };
          }
        }
        await route.fulfill({ json: { result } });
      }, { workbenchSession: true });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready&intent=1`);
      const input = page.locator("textarea").first();
      await first.promise;
      if (mode === "serial") await page.getByText("Switch mode").click();
      await input.fill("/sample private");
      await input.press("Enter");
      assert.equal(catalogs.length, 0);
      release.resolve();
      await expect.poll(() => catalogs.at(-1)?.mode).toBe(mode);
      await expect.poll(async () => JSON.parse(await page.locator("output").textContent()).calls.length).toBe(1);
      const { workbenchSessionId, sessionBinding } = catalogs.at(-1);
      assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls,
        [{ prompt: "expanded by Pi", workbenchSessionId, sessionBinding, openingTicket: ticket, literalSlash: true }]);
      assert.ok(catalogs.every(c => c.workbenchSessionId === workbenchSessionId));
      assert.ok(calls.every(c => c.instance === workbenchSessionId && c.sessionBinding === sessionBinding));
      assert.deepEqual(calls.map(c => c.operation), ["execute", "poll"]);
      assert.equal(calls[0].mode, mode);
    } finally { release.resolve(); await page.close(); }
  }
});

test("a late Home turn survives its command but cannot replace another role or a newer draft", { timeout: 20000 }, async () => {
  const page = await browser.newPage();
  const reply = Promise.withResolvers();
  const request = Promise.withResolvers();
  const modes = [], ticket = crypto.randomUUID();
  let owner;
  let executions = 0;
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        if (body.operation === "catalog") {
          result = { instance: body.workbenchSessionId, commands: [{ name: "later", source: "extension" }] };
        } else if (body.operation === "pending_opening") {
          modes.push(body.mode);
          request.resolve();
          await reply.promise;
          owner = { workbenchSessionId: body.workbenchSessionId, sessionBinding: body.sessionBinding };
          result = body.mode === "graph" ? { instance: body.workbenchSessionId, ticket, goal: "later turn" } : null;
        } else {
          if (body.operation === "execute") executions++;
          result = { status: "complete", events: [] };
        }
      }
      await route.fulfill({ json: { result } });
    }, { pendingOpening: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready&intent=1`);
    const input = page.locator("textarea").first();
    const calls = async () => JSON.parse(await page.locator("output").textContent()).calls;
    await input.fill("/later");
    await input.press("Escape");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await request.promise;
    await input.fill("a newer draft");
    const toggle = page.getByText("Switch mode");
    await toggle.click();
    await expect.poll(() => modes.at(-1)).toBe("serial");
    reply.resolve();
    assert.deepEqual(await calls(), []);
    await toggle.click();
    await expect.poll(() => modes.at(-1)).toBe("graph");
    await expect(input).toHaveValue("a newer draft");
    await expect.poll(async () => (await calls()).length).toBe(1);
    assert.deepEqual(await calls(), [{ prompt: "later turn", ...owner, openingTicket: ticket, literalSlash: true }]);
    await expect(input).toHaveValue("a newer draft");
    assert.equal(executions, 1);
  } finally { reply.resolve(); await page.close(); }
});

test("a remounted Direct finds its deferred command without opening a menu or overwriting a newer draft", { timeout: 25000 }, async () => {
  const page = await browser.newPage();
  const requests = [];
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const turn = { instance: "resident:original", ticket: crypto.randomUUID(), goal: "/generated input" };
  let delivered = false;
  try {
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = { providers: [], models: [] };
      if (route.request().url().endsWith("/extension_command")) {
        requests.push(body);
        result = null;
        if (body.sessionRunId === "run-a" && !delivered) {
          if (requests.length === 1) { first.resolve(); await release.promise; }
          else delivered = true;
          result = turn;
        }
      }
      await route.fulfill({ json: { result } });
    }, { pendingOpening: true });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port +
      '/__commands?ready&run&node=a&conversationModel&nodeSessionId=direct-session&intent=1');
    const input = page.locator("textarea").first();
    const calls = async () => JSON.parse(await page.locator("output").textContent()).calls;
    await page.getByText("Switch mode").click();
    await first.promise;
    await page.getByText("Switch run").click();
    await expect.poll(() => requests.at(-1)?.sessionRunId).toBe("run-b");
    release.resolve();
    await input.fill("draft in progress");
    await page.getByText("Switch run").click();
    await page.getByText("Toggle composer").click();
    await page.getByText("Toggle composer").click();
    await expect(input).toHaveValue("draft in progress");
    await expect.poll(calls).toEqual([{ prompt: turn.goal, commandInstance: turn.instance,
      requestId: turn.ticket, literalSlash: true }]);
    await expect(input).toHaveValue("draft in progress");
    assert.ok(requests.every(body => body.operation === "pending_opening" && body.mode === "serial" &&
      body.sessionId === "direct-session" && !body.instance && body.repository === "/project"), JSON.stringify(requests));
  } finally { release.resolve(); await page.close(); }
});

for (const node of [false, true]) {
  test(`a saved ${node ? "node" : "Planner"} accepts the original Pi input with a draft in progress`, { timeout: 20000 }, async () => {
    const page = await browser.newPage();
    const turn = { instance: "resident:graph", ticket: crypto.randomUUID(), goal: "plugin turn" };
    const listener = Promise.withResolvers();
    const release = Promise.withResolvers();
    let delivered = false;
    try {
      await routeFixtureApi(page, async route => {
        const body = route.request().postDataJSON();
        let result = { providers: [], models: [] };
        if (body.operation === "pending_opening") {
          result = null;
          if (!delivered) {
            delivered = true;
            listener.resolve(body);
            await release.promise;
            result = turn;
          }
        }
        await route.fulfill({ json: { result } });
      }, { pendingOpening: true });
      await page.goto('http://127.0.0.1:' + server.httpServer.address().port +
        '/__commands?ready&run&intent=1' + (node ? '&node=a&nodeSessionId=session-a' : ''));
      const owner = await listener.promise;
      assert.partialDeepStrictEqual(owner, {
        operation: "pending_opening", repository: "/project", sessionRunId: "run-a", mode: "graph",
      });
      assert.equal(owner.sessionId, node ? "session-a" : undefined);
      const input = page.locator("textarea").first();
      await input.fill("still drafting");
      release.resolve();
      await expect.poll(async () => JSON.parse(await page.locator("output").textContent()).calls)
        .toEqual([{ prompt: turn.goal, commandInstance: turn.instance, requestId: turn.ticket, literalSlash: true }]);
      await expect(input).toHaveValue("still drafting");
    } finally { release.resolve(); await page.close(); }
  });
}

test('Fast status can discover an expired Home without restarting Pi or replaying the previous click', async () => {
  const page = await browser.newPage();
  const executions = [];
  let retired, defaultRead = false;
  try {
    await routeFixtureApi(page, async route => {
      const command = route.request().url().split('/').at(-1);
      const body = route.request().postDataJSON();
      let result = {};
      if (command === 'provider_auth') result = { providers: [], models: [{
        provider: 'openai-codex', id: 'gpt', name: 'GPT', api: 'mock', available: true, contextWindow: 1000,
        thinkingLevels: ['high'], thinkingLevelFallbacks: {},
      }] };
      if (command === 'pi_extensions') {
        if (retired && body.workbenchSessionId === retired) return route.fulfill({ status: 409, json: {
          errorInfo: { code: 'SESSION_CONTINUITY_LOST', message: 'expired', retryable: false },
        } });
        if (retired && !body.workbenchSessionId) defaultRead = true;
        result = { mode: executions.length === 2 ? 'fast' : 'off' };
      }
      if (command === 'extension_command') {
        if (body.operation === 'catalog') result = { instance: body.workbenchSessionId,
          commands: [{ name: retired ? 'priority' : 'fast', source: 'extension', action: 'speed' }] };
        if (body.operation === 'execute') executions.push([body.instance, body.text]);
        if (body.operation === 'poll') {
          retired ??= body.instance;
          result = { status: 'complete', events: [] };
        }
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const draft = page.locator('textarea').first();
    await draft.fill('/model openai-codex/gpt');
    await draft.press('Escape');
    await draft.press('Enter');
    await expect(draft).toHaveValue('');
    await draft.fill('keep this draft');
    const toggle = page.getByTestId('composer-fast-toggle');
    await toggle.click();
    await expect.poll(() => defaultRead).toBe(true);
    await expect(toggle).toBeEnabled();
    assert.deepEqual(executions, [[retired, '/fast on']]);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    assert.equal(executions.length, 2);
    assert.notEqual(executions[1][0], retired);
    assert.equal(executions[1][1], '/priority on');
    await expect(draft).toHaveValue('keep this draft');
  } finally { await page.close(); }
});

test('Fast bolt toggles independently inside the OpenAI/Codex model picker without submitting the draft', async () => {
  const page = await browser.newPage();
  try {
    let enabled = true;
    const modes = new Map([['run-b', 'ultra']]);
    const receipt = "Fast (openai-codex/gpt-6.3-astra) will request priority. Provider support and pricing apply.";
    let reply = { method: "notify", notifyType: "info", message: "\x1b[36m" + receipt + "\x1b[0m" };
    const executions = [];
    let firstToggle;
    let holdStatus = false;
    let pendingStatus;
    const models = ['openai', 'openai-codex', 'other'].map(provider => ({
      provider, id: 'gpt', name: 'GPT', api: 'mock', available: true, contextWindow: 1000,
      thinkingLevels: ['low', 'high', 'max'], thinkingLevelFallbacks: {},
    }));
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const body = route.request().postDataJSON();
      let result = {};
      if (url.endsWith('/provider_auth')) result = { models, providers: [], warning: null };
      if (url.endsWith('/pi_extensions')) {
        if (body.operation === 'set_enabled') {
          enabled = false;
          result = { globalDirectory: '/pi', extensions: [{
            id: 'pi-n:fast', name: 'pi-n-fast', source: 'bundled', path: '/pi/fast.ts',
            enabled, bundled: true, required: false,
          }] };
        } else {
          assert.equal(body.operation, 'fast_status');
          if (holdStatus) { pendingStatus = route; return; }
          result = { mode: enabled ? modes.get(body.runId ?? body.workbenchSessionId) ?? 'off' : null };
        }
      }
      if (url.endsWith('/extension_command') || url.endsWith('/composer_command')) {
        const home = url.endsWith('/extension_command');
        if (!home) assert.equal(body.planningId, 'plan-A');
        if (body.operation === 'catalog') result = {
          instance: home ? body.workbenchSessionId : 'live',
          commands: ['fast', 'ultra'].map(name => ({ name, source: 'extension', action: name === 'fast' ? 'speed' : 'alternateSpeed' })),
        };
        if (body.operation === 'execute') {
          const scope = body.runId ?? body.instance;
          executions.push([scope, body.text]);
          modes.set(scope, body.text === '/fast off' ? 'off' : body.text === '/ultra' ? 'ultra' : 'fast');
          if (executions.length === 1) { firstToggle = route; return; }
        }
        if (body.operation === 'poll') {
          const events = [reply];
          result = home ? { status: 'complete', events } : events;
        }
      }
      await route.fulfill({ json: { result } });
    });
    const base = `http://127.0.0.1:${server.httpServer.address().port}/__commands`;
    const composer = page.locator('textarea').first();
    const pill = page.locator('.prompt-box-model-picker');
    const trigger = pill.getByTestId('composer-model-selector');
    const toggle = pill.getByTestId('composer-fast-toggle');
    const bolt = toggle.locator('svg');
    const submit = async text => {
      await composer.fill(text);
      await composer.press('Escape');
      await composer.press('Enter');
      await expect(composer).toHaveValue('');
    };
    await page.goto(base + '?ready');
    const switchMode = page.getByRole('button', { name: 'Switch mode' });
    await switchMode.click(); // Direct supplies the shared model, not the Planner's thinking level.
    await submit('/model openai/gpt');
    // Measure both model choices with the inline confirmation dismissed.
    await page.locator('.prompt-session-panel .prompt-command-notice-close').click();
    await expect(page.locator('.prompt-session-panel')).toHaveCount(0);
    await expect(bolt).toHaveCSS('fill', 'none');
    await expect(bolt).toHaveCSS('stroke', 'rgb(0, 0, 0)');
    const boltMetrics = () => bolt.locator('path').evaluate(path => {
      const { width, height } = path.getBoundingClientRect();
      const { strokeWidth, vectorEffect } = getComputedStyle(path);
      return { width, height, strokeWidth, vectorEffect };
    });
    const outline = await boltMetrics();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const name = trigger.locator('.prompt-box-model-trigger-name');
    const label = await name.boundingBox();
    await expect(pill).toContainText('high');
    holdStatus = true;
    await switchMode.click();
    await expect(pill).toContainText('max');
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
    const bounds = await pill.boundingBox();
    const gap = label.x - (icon.x + icon.width);
    assert.ok(icon.x > bounds.x && gap >= 5 && gap <= 6, 'bolt sits inside the pill just before the model name');
    await name.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await composer.hover();
    await expect(pill).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(pill).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await toggle.hover();
    await expect(pill).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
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
    assert.deepEqual(await boltMetrics(), outline, 'filling the bolt must not shrink its path or change its stroke');
    assert.equal(outline.strokeWidth, '1px');
    assert.equal(outline.vectorEffect, 'non-scaling-stroke');
    await expect(composer).toHaveValue('keep this draft');
    await expect(composer).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    const panel = page.locator('.prompt-box-container > .prompt-session-panel[data-placement="above"]');
    const notice = panel.locator('.prompt-command-notice');
    await expect(page.locator('.prompt-command-notice')).toHaveCount(0);
    assert.deepEqual(executions, [[firstToggle.request().postDataJSON().instance, '/fast on']]);
    assert.ok(executions[0][0].startsWith('home:'));
    holdStatus = true;
    await submit('/thinking low');
    await expect(pill).toContainText('low');
    await expect.poll(() => Boolean(pendingStatus)).toBe(true);
    await expect(toggle).toBeDisabled();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    holdStatus = false;
    await pendingStatus.fulfill({ json: { result: { mode: 'fast' } } });
    pendingStatus = undefined;
    await expect(toggle).toBeEnabled();
    await submit('/model other/gpt');
    await expect(toggle).toHaveCount(0);
    await submit('/model openai-codex/gpt');
    await expect(bolt).toHaveCSS('fill', 'rgb(0, 0, 0)');
    await submit('/fast off');
    await expect(bolt).toHaveCSS('fill', 'none');
    await submit('/fast on');
    await expect(notice).toHaveText(receipt);
    await expect(notice).toHaveAttribute('role', 'status');
    await waitForPanelLayout(page);
    const upper = await panel.boundingBox();
    const box = await page.locator('.prompt-box-container').boundingBox();
    const editor = await composer.boundingBox();
    assert.ok(upper.y >= box.y && upper.y + upper.height <= editor.y);
    assert.equal(await page.locator('.prompt-command-notice').count(), 1);
    await notice.locator('.prompt-command-notice-close').click();
    await expect(panel).toHaveCount(0);
    await composer.fill("keep this draft");
    for (const severity of ["warning", "error"]) {
      reply = { method: 'notify', notifyType: severity, message: 'Check provider settings' };
      await toggle.click();
      await expect(notice).toHaveAttribute("data-severity", severity);
      await expect(notice).toHaveText(reply.message);
      await expect(composer).toHaveValue('keep this draft');
    }
    reply = { method: 'notify', notifyType: 'info', message: receipt };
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
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveCSS('padding-left', '10px');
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
          result = { instance: 'host', commands: [{ name: 'timeout', source: 'extension', action: 'timeout' }] };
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
      if (suffix === '&node=b') await expect(page.locator('.prompt-command-notice[role="alert"]')).toBeVisible();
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
        if (body.operation === 'catalog') result = { instance: 'host', commands: [{ name: 'fast', source: 'extension', action: 'speed' }] };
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

test('Home exists before a command and an ordinary first message adopts its session', async () => {
  const page = await browser.newPage();
  try {
    const catalogs = [], selections = [];
    page.on("request", request => {
      if (request.url().endsWith("/workbench_session")) selections.push(request.postDataJSON());
    });
    await routeFixtureApi(page, async route => {
      const body = route.request().postDataJSON();
      let result = {};
      if (route.request().url().endsWith('/provider_auth')) result = { providers: [], models: [] };
      if (route.request().url().endsWith('/extension_command') && body.operation === 'catalog') {
        catalogs.push(body);
        result = {
          instance: body.workbenchSessionId, commands: [{ name: `preview-${catalogs.length}`, source: 'extension' }],
        };
      }
      await route.fulfill({ json: { result } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?ready`);
    const composer = page.locator('textarea').first();
    await expect.poll(() => selections.map(s => s.operation)).toEqual(["open", "prepare", "select"]);
    assert.equal(catalogs.length, 0);
    await expect(page.locator('output')).toContainText('"calls":[]');
    await composer.fill('/');
    await expect(page.getByText('/preview-1', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '刷新指令', exact: true }).click();
    await expect(page.getByText('/preview-2', { exact: true })).toBeVisible();
    assert.equal(catalogs[1].refresh, undefined);
    assert.equal(selections.at(-1).refresh, true);
    assert.notEqual(catalogs[1].sessionBinding, catalogs[0].sessionBinding);
    await composer.fill('normal message');
    await composer.press('Enter');
    const calls = async () => JSON.parse(await page.locator('output').textContent()).calls;
    const { workbenchSessionId, sessionBinding } = catalogs[1];
    await expect.poll(calls).toEqual([{ prompt: 'normal message', workbenchSessionId, sessionBinding }]);
    assert.equal(catalogs.length, 2, 'ordinary messages do not refresh the command catalog');
    assert.equal(selections.filter(s => s.operation === 'open').length, 1);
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
        await route.fulfill({ json: { result: { globalDirectory: '/pi', extensions: [{
          id: 'fixture-extension', name: 'Fixture', source: 'global', path: '/pi/fixture.ts',
          enabled: false, bundled: false, required: false,
        }] } } });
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
    await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
    await refreshButton.click();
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
    const composer = page.locator('textarea.prompt-box-textarea');
    const composerBoxBefore = await page.locator('.prompt-box-container').boundingBox();
    const submit = async () => { await composer.fill('/choose-workspace'); await composer.press('Escape'); await composer.press('Enter'); };
    await submit();
    const filter = page.getByRole('searchbox', { name: '筛选选项' });
    await expect(filter).toBeFocused();
    await waitForPanelLayout(page);
    const dialogBox = await page.locator('.prompt-command-ui').boundingBox();
    const composerBoxOpen = await page.locator('.prompt-box-container').boundingBox();
    assert.ok(dialogBox.y >= composerBoxOpen.y && dialogBox.y + dialogBox.height <= composerBoxOpen.y + composerBoxOpen.height);
    assert.ok(composerBoxOpen.height > composerBoxBefore.height, 'the upper section grows with a dialog');
    assert.ok(await page.locator('.prompt-session-panel[data-placement="above"] .prompt-command-ui').count());
    await filter.fill('missing');
    await expect(page.locator('.prompt-command-ui [role="status"]')).toContainText('没有匹配的选项');
    await filter.fill('12');
    await filter.press('ArrowDown');
    await expect(page.getByRole('button', { name: 'Workspace 12', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    const input = page.getByRole('textbox', { name: 'Workspace name' });
    await expect(input).toBeFocused();
    await waitForPanelLayout(page);
    const composerBoxAfterSelect = await page.locator('.prompt-box-container').boundingBox();
    const inputBox = await input.boundingBox();
    assert.ok(inputBox.y >= composerBoxAfterSelect.y && inputBox.y + inputBox.height <= (await composer.boundingBox()).y,
      'the next question remains inside the same upper panel');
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
    await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText('Workspace configured');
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
        ? { thinkingLevel: "high" } : { model: "test/one", thinkingLevel: "off" });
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
      const notice = page.locator('.prompt-command-notice[role="status"]');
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
      await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("重试");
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
      await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("重试");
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

test("a delayed Home command catalog cannot replace the session or clear newer text", async () => {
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
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?replace&ready`);
    const input = page.locator("textarea").first();
    await input.fill("/inspect private");
    await input.press("Enter");
    await expect.poll(() => !!catalog).toBe(true);
    await page.getByRole("button", { name: "Replace draft" }).click();
    const { workbenchSessionId, sessionBinding } = catalog.request().postDataJSON();
    await catalog.fulfill({ json: { result: { instance: workbenchSessionId, commands: [{ name: "inspect" }] } } });
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("newer draft");
    // A menu handle can be reused, but its catalog cannot silently swap drafts.
    const previous = catalog;
    await input.fill("/inspect private");
    await input.press("Enter");
    await expect.poll(() => catalog !== previous).toBe(true);
    assert.equal(catalog.request().postDataJSON().workbenchSessionId, workbenchSessionId);
    await catalog.fulfill({ json: { result: { instance: "foreign", commands: [{ name: "inspect" }] } } });
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("重试");
    await expect(input).toHaveValue("/inspect private");
    await input.fill("newer draft");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.deepEqual(executed, []);
    assert.deepEqual(JSON.parse(await page.locator("output").textContent()).calls, [{ prompt: "newer draft", workbenchSessionId, sessionBinding }]);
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
        if (body.operation === "catalog") result = { instance: "same-live-pi", commands: [
          { name: "slow", source: "extension" }, { name: "dialog", source: "extension" },
        ] };
        else {
          assert.match(body.commandId, /^[0-9a-f-]{36}$/, "every UI operation must carry its invocation identity");
          if (body.operation === "execute") {
            if (owner?.running) {
              const message = "Another Pi command is still running";
              return route.fulfill({ status: 409, json: { error: message, errorInfo: {
                code: "CONFLICT", message, status: 409, retryable: false, requestId: route.request().headers()["x-pi-n-request-id"],
              } } });
            }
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
            if (body.commandId === owner?.id) {
              assert.ok(Number.isSafeInteger(body.cursor) && body.cursor <= events.length);
              result = events.slice(body.cursor);
            }
          }
          if (body.operation === "respond") {
            assert.equal(body.commandId, owner?.id);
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

test("plugin ANSI styles preserve error semantics, plain text and links across color boundaries", async () => {
  const page = await browser.newPage({ colorScheme: "light", reducedMotion: "reduce" });
  const message = "错误 \x1b[1;3;4;38;2;23;45;67;48;5;255mfile.ts\x1b[22;23;24;39m!\x1b[49m " +
    "\x1b[38:2::42:64:86;48:2::211:222:233m原因\x1b[m\r\n" +
    "https://example.org/\x1b[94mdocs\x1b[0m  \x1b[2J\x1b[H\x1b]52;c;private\x07" +
    "\x1b]8;;https://hidden.invalid\x1b\\label\x1b]8;;\x07\x1bPdiscard\x1b\\\x1b(B<b>text</b>" +
    "\x1b[38;5;256m\x1b[38;2;999;1;4m end";
  const plain = "错误 file.ts! 原因\nhttps://example.org/docs  label<b>text</b> end";
  const items = [
    { kind: "interaction", key: "failure", request: {
      type: "extension_ui_request", id: "failure", method: "notify", notifyType: "error", message,
    } },
    { kind: "status", key: "progress", text: "\x9b32mRe\x9b32ma\x9b0m\x9b32mdy\x9b0m" },
  ];
  try {
    await routeFixtureApi(page, async route => {
      const result = route.request().url().endsWith("/session_ui") ? items : { models: [], providers: [] };
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/__commands?run&node=a&nodeSessionId=demo");
    const error = page.locator('.prompt-command-notice[role="alert"] pre');
    await expect(error).toHaveText(plain);
    await expect(error.locator("b")).toHaveCount(0);
    await expect(error).toHaveCSS("color", "rgb(239, 68, 68)");
    const file = error.getByText("file.ts", { exact: true });
    await expect(file).toHaveCSS("color", "rgb(23, 45, 67)");
    await expect(file).toHaveCSS("background-color", "rgb(238, 238, 238)");
    await expect(file).toHaveCSS("font-weight", "700");
    await expect(file).toHaveCSS("font-style", "italic");
    await expect(file).toHaveCSS("text-decoration-line", "underline");
    const reset = error.getByText("!", { exact: true });
    await expect(reset).toHaveCSS("background-color", "rgb(238, 238, 238)");
    await expect(reset).toHaveCSS("color", "rgb(239, 68, 68)");
    await expect(reset).toHaveCSS("font-style", "normal");
    await expect(reset).toHaveCSS("text-decoration-line", "none");
    const reason = error.getByText("原因", { exact: true });
    await expect(reason).toHaveCSS("color", "rgb(42, 64, 86)");
    await expect(reason).toHaveCSS("background-color", "rgb(211, 222, 233)");
    await expect(error.locator("a")).toHaveAttribute("href", "https://example.org/docs");
    await expect(error.locator("a span")).toHaveCSS("color", "rgb(59, 130, 246)");
    const copy = locator => locator.evaluate(el => {
      const selection = getSelection();
      selection.selectAllChildren(el);
      const clipboardData = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      selection.removeAllRanges();
      return { handled: event.defaultPrevented, types: clipboardData.types, text: clipboardData.getData("text/plain") };
    });
    assert.deepEqual(await copy(error), { handled: true, types: ["text/plain"], text: plain });
    const status = page.locator(".prompt-session-status .prompt-session-item");
    await expect(status).toHaveAttribute("title", "Ready");
    await expect(status.locator("span")).toHaveText("Ready");
    assert.deepEqual(await copy(status), { handled: true, types: ["text/plain"], text: "Ready" });
    await expect(status.locator("span")).toHaveCSS("color", "rgb(5, 150, 105)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(status.locator("span")).toHaveCSS("color", "rgb(112, 213, 174)");
    await expect(reset).toHaveCSS("color", "rgb(255, 145, 145)");
    await expect(file).toHaveCSS("color", "rgb(23, 45, 67)");
  } finally { await page.close(); }
});

test("plugin info notifications expire both inside and outside commands while status and warnings stay visible", async () => {
  const page = await browser.newPage();
  const notification = (message, notifyType) => ({
    type: "extension_ui_request", id: crypto.randomUUID(), method: "notify", message, notifyType,
  });
  const status = { kind: "status", key: "progress", text: "Recording" };
  const pending = { kind: "interaction", key: "ready", request: notification("Device ready", "info") };
  const replies = [];
  let events = [];
  try {
    await page.clock.install();
    await routeFixtureApi(page, async route => {
      const url = route.request().url();
      const { operation, key, text } = route.request().postDataJSON();
      let result = { providers: [], models: [], files: [], skills: [] };
      if (url.endsWith("/session_ui")) {
        if (operation === "respond") { replies.push(key); result = null; }
        else result = replies.length ? [status] : [status, pending];
      }
      if (url.endsWith("/composer_command")) {
        if (operation === "catalog") result = { instance: "pi", commands: [{ name: "ping", source: "extension" }] };
        if (operation === "execute") {
          events.push(notification("Command finished", text.split(" ")[1]));
          result = { disposition: "handled" };
        }
        if (operation === "poll") result = events.splice(0);
      }
      await route.fulfill({ json: { result } });
    }, { sessionUi: true });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__commands?run&node=a&nodeSessionId=node-session&working`);
    const input = page.locator(".prompt-box-textarea");
    const notices = page.locator(".prompt-command-notice");
    const submit = async text => {
      await input.fill(text);
      await input.press("Escape");
      await input.press("Enter");
      await expect(notices.filter({ hasText: "Command finished" })).toBeVisible();
    };
    await expect(notices).toHaveText("Device ready");
    await submit("/ping");
    await page.clock.runFor(3000);
    await expect(notices).toHaveCount(2);
    await page.clock.runFor(3500);
    await expect(notices).toHaveCount(0);
    assert.deepEqual(replies, [pending.key]);
    await submit("/ping info");
    await page.clock.runFor(6500);
    await expect(notices).toHaveCount(0);
    for (const severity of ["warning", "error"]) {
      await submit("/ping " + severity);
      await page.clock.runFor(8000);
      await expect(notices).toHaveAttribute("data-severity", severity);
    }
    await expect(page.locator(".prompt-session-status")).toHaveText(status.text);
  } finally { await page.close(); }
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
    const statusNotice = page.locator('.prompt-command-notice[role="status"]');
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
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("Pi 指令不能携带附件");
    assert.equal((await output()).calls.length, 0);

    // Unrecognized slash text with attachment submits normally.
    await submit("/dashboard 页面报错，看附件");
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 1);
    assert.equal((await output()).calls[0].prompt, "@/tmp/attachment-inputs/11111111-1111-1111-1111-111111111111/note.txt /dashboard 页面报错，看附件");
    assert.equal(await page.locator('[role="alert"]').count(), 0);

    // A disabled timeout extension must never turn the command into a model prompt.
    await submit("/timeout 90s");
    await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("当前会话无法使用 /timeout");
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
      await expect(page.locator('.prompt-command-notice[role="alert"]')).toContainText("扩展指令加载失败");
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
            ? [{ name: "reload", source: "extension", action: "refresh", description: "Reload extensions" }, { name: "fresh-cmd", description: "Fresh command" }]
            : [{ name: "reload", source: "extension", action: "refresh", description: "Reload extensions" }];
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
    await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText("ran /reload");
    // Immediately execute /fresh-cmd without reopening the menu; cache must not short-circuit it as a prompt.
    await submit("/fresh-cmd");
    await expect(page.locator('.prompt-command-notice[role="status"]')).toContainText("ran /fresh-cmd");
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
    await expect(submenu.getByRole("menuitemradio")).toHaveText(["off", "low", "medium", "high", "xhigh", "max"]);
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
    await expect(trigger).not.toContainText("·");
    await expect(trigger.locator(".prompt-box-model-trigger-level")).toHaveCSS("font-size", "12px");
    const bottomGap = await trigger.evaluate(el =>
      el.querySelector(".prompt-box-model-trigger-level").getBoundingClientRect().bottom -
      el.querySelector(".prompt-box-model-trigger-name").getBoundingClientRect().bottom);
    assert.ok(Math.abs(bottomGap) < 0.1, "thinking level aligns with the bottom of the model name");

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
      settings: { thinkingLevel: "medium" },
    });

    // Switch to Direct (serial) mode: clicking an unchosen model defaults to high,
    // while clicking a model with a remembered thinking level restores its last choice.
    await page.getByText("Switch mode").click();
    await trigger.click();
    await menu.waitFor();
    await menu.locator('[data-model-key="test/three"]').click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("output").textContent).calls.length === 3);
    assert.deepEqual((await output()).calls[2], {
      scope: { role: "nodeAgent" },
      settings: { model: "test/three", thinkingLevel: "high" },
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
      settings: { thinkingLevel: "minimal" },
    });
    assert.deepEqual(nodeOut.nodes.a.modelConfig, { model: "test/one", thinkingLevel: "minimal" });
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
      settings: { thinkingLevel: "high" },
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
        if (route.request().url().endsWith("/extension_command")) result = { instance: "worker", commands: [] };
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
        if (route.request().url().endsWith("/extension_command")) return route.fulfill({ json: { result: { instance: "worker", commands: [] } } });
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
