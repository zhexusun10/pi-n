import { fixtureExecutionPage, fixtureFileChanges, fixtureSummary } from "./fixtures/current-api.mjs";
import { homeFixture, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixturePoll, completeFrame, fixtureTrace, missingRun, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { expect } from "@playwright/test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

// Exercise the real sidebar with mocked API and clipboard; no workspace data is touched.
let server, browser, origin;
const repository = "/mock/sidebar";
const config = { repository, model: "test/model", thinkingLevel: "low", maxParallel: 2, maxFeedback: 5, autoApprove: false };
const empty = homeFixture();

const snapshot = (runId, goal) => ({ ...empty, ...runFixture(runId, 1), config, phase: "completed", planType: "serial",
  originalGoal: goal, graph: empty.graph });

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-sidebar-copy", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null } });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

async function openApp(handler, language = "en", reducedMotion = "reduce", testBrowser = browser) {
  const context = await testBrowser.newContext({ viewport: { width: 1280, height: 720 }, locale: language === "en" ? "en-US" : "zh-CN", reducedMotion });
  await context.addInitScript(({ repository, config, language }) => {
    localStorage.setItem("pi_n_language_v1", language);
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Sidebar", lastOpened: 1 }]));
    localStorage.setItem("pi_n_workspace_runs", JSON.stringify({ [repository]: ["a", "b"] }));
    localStorage.setItem("pi_n_run_labels", JSON.stringify({ a: "Old cached A", b: "Old cached B" }));
    localStorage.setItem("pi_n_config", JSON.stringify(config));
    window.copiedTexts = [];
    window.clipboardWriteCalls = 0;
    window.rejectClipboard = false;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      write: async items => {
        window.clipboardWriteCalls++;
        if (window.rejectClipboard) throw new Error("Clipboard denied");
        const blob = await items[0].getType("text/plain");
        window.copiedTexts.push(await blob.text());
      },
      writeText: async text => {
        if (window.rejectClipboard) throw new Error("Clipboard denied");
        window.copiedTexts.push(text);
      },
    } });
  }, { repository, config, language });
  const calls = [], errors = [];
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    calls.push({ command, body });
    if (await handler(route, command, body)) return;
    // Home startup and local slash aliases both consult the Pi command catalog.
    if (command === "extension_command" && body.operation === "catalog") {
      return route.fulfill({ json: { result: { instance: body.workbenchSessionId ?? "worker", commands: [] } } });
    }
    const summaries = ["a", "b"].map(runId => ({ runId, repository, title: `Old summary ${runId}`, phase: "completed", planType: "serial" }));
    const defaults = {
      bootstrap: { config, snapshot: empty, runs: ["a", "b"], conversations: summaries, dataPath: "/mock", repositoryInfo: null },
      history: body.runId ? snapshot(body.runId, `Prompt ${body.runId}`) : empty,
      snapshot: body.runId ? snapshot(body.runId, `Prompt ${body.runId}`) : empty,
      snapshot_if_changed: fixturePoll(body, body.runId ? snapshot(body.runId, `Prompt ${body.runId}`) : empty),
      repository_status: { repository, valid: true, error: null, localChangeCount: null },
      detect_repository: { path: repository, name: "Sidebar", branch: "main", head: "", clean: true },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
      provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
      pi_extensions: { globalDirectory: "mock", extensions: [] },
      get_file_changes: fixtureFileChanges(body),
    };
    if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
    await route.fulfill({ json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", error => errors.push(String(error)));
  // The first navigation also pays for Vite's cold module transforms.
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await page.locator('.run-item[data-run-id="a"]').waitFor();
  await page.locator('.run-item[data-run-id="b"]').waitFor();
  return { context, page, calls, errors };
}

test("dark sidebar clears the conversation highlight on the first frame back home", async () => {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator("html.dark:not(.theme-transition)").waitFor();
    const card = page.locator('.run-item[data-run-id="a"]');
    const home = page.getByRole("button", { name: "New conversation", exact: true });
    for (let i = 0; i < 3; i++) {
      await card.click();
      await page.locator(".app-shell:not(.landing-active) .run-item.chosen").waitFor();
      // Cover both a settled highlight and a quick reversal during its fade-in.
      if (i === 0) await card.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      await home.hover();
      const frames = await home.evaluate(async button => {
        const read = el => [el.getAttribute("aria-current"), getComputedStyle(el).backgroundColor,
          getComputedStyle(el.querySelector(".run-title-text")).color];
        const idle = read(document.querySelector('.run-item[data-run-id="b"]'));
        button.click();
        const samples = [];
        for (let frame = 0; frame < 4; frame++) {
          await new Promise(requestAnimationFrame);
          samples.push(read(document.querySelector('.landing-active .run-item[data-run-id="a"]')));
        }
        return { idle, samples };
      });
      for (const sample of frames.samples) assert.deepEqual(sample, frames.idle);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("holding a conversation never selects it: mouse and pen drag, touch swipes preserve order", async () => {
  const { context, page, calls } = await openApp(async () => false);
  try {
    await page.clock.install();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    const cards = page.locator(".runs-list .run-item");
    const center = async locator => {
      const { x, y, width, height } = await locator.boundingBox();
      return { x: x + width / 2, y: y + height / 2 };
    };
    const id = await cards.first().getAttribute("data-run-id");
    const from = await center(cards.first());
    const to = await center(cards.nth(1));
    assert.equal(await cards.locator(".lucide-grip-vertical").count(), 0);
    await touch("touchStart", [from]);
    await page.clock.fastForward(1_000);
    assert.equal(await cards.first().getAttribute("aria-pressed"), null);
    await touch("touchMove", [to]); await touch("touchEnd", []);
    assert.equal(await cards.first().getAttribute("data-run-id"), id);
    const pen = (type, point, buttons) => cdp.send("Input.dispatchMouseEvent", {
      type, ...point, pointerType: "pen", button: "left", buttons, clickCount: 1,
    });
    await pen("mousePressed", from, 1); await pen("mouseMoved", to, 1); await pen("mouseReleased", to, 0);
    await expect(cards.nth(1)).toHaveAttribute("data-run-id", id);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.clock.fastForward(1_000);
    assert.equal(await cards.first().getAttribute("aria-pressed"), null);
    await page.mouse.move(to.x, to.y);
    await page.mouse.up();
    await expect(cards.first()).toHaveAttribute("data-run-id", id);
    assert.equal(calls.some(call => call.command === "snapshot" && call.body.runId), false);
  } finally { await context.close(); }
});

test("conversation multi-select exports Markdown or traces and confirms a batch deletion", { timeout: 30_000 }, async () => {
  const events = [
    { sequence: 1, timestamp: 2, type: "steered", request_id: "first", execution_id: "exec", instruction: "Same text" },
    { sequence: 2, timestamp: 3, type: "node_steer_status", execution_id: "exec", request_id: "first", status: "withdrawn" },
    { sequence: 3, timestamp: 4, type: "steered", request_id: "second", execution_id: "exec", instruction: "Same text" },
    { sequence: 4, timestamp: 5, type: "planner_steer_submitted", planning_id: "plan", receipt_in_metadata: true, request_id: "p", instruction: "Recalled planner input" },
    { sequence: 5, timestamp: 6, type: "planner_steer_status", planning_id: "plan", request_id: "p", status: "withdrawn" },
    { sequence: 6, timestamp: 7, type: "node_messaged", queued: true, node: "task", instruction: "Discarded draft" },
    { sequence: 7, timestamp: 7, type: "node_messaged", queued: true, node: "sibling", instruction: "Keep sibling" },
    { sequence: 8, timestamp: 7, type: "conversation_edited", retained_steer_sequences: [], target: "task", nodes: ["task"], from_execution_id: "exec", from_event_sequence: 6, instruction: "Replacement" },
    { sequence: 9, timestamp: 8, type: "steers_withdrawn", execution_id: "different-exec", message_sequences: [3] },
  ];
  const log = [
    { type: "tool_execution_start", toolCallId: "secret", toolName: "read", args: { path: "sensitive-path" } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "sensitive-reasoning" }, { type: "text", text: "Visible reply\n\n```js\nconst example = 1;\n```" }] } },
  ].map(JSON.stringify).join("\n");
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "history" && body.view === "pi-session") result = { runId: body.runId,
      content: JSON.stringify({ type: "session", version: 3, id: body.runId }) + "\n" };
    else if (command === "history" && !body.view) result = { ...snapshot(body.runId, `Prompt ${body.runId}`), ...runFixture(body.runId, 9),
      planType: "graph", approved: true, events,
      graph: { nodes: [{ id: "task", task: "Work" }, { id: "sibling", task: "Other" }], edges: [] },
      executions: [{ id: "exec", node: "task", startedAt: 1, status: "completed", outputBytes: log.length }] };
    else if (command === "get_execution_output") {
      const nextOffset = body.offset === 0 ? 35 : log.length;
      result = { runId: body.runId, executionId: "exec", startOffset: body.offset, nextOffset,
        totalBytes: log.length, content: log.slice(body.offset, nextOffset), complete: nextOffset === log.length };
    } else if (command === "delete_run") result = null;
    else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    const listTop = await page.locator(".runs-list").evaluate(el => el.getBoundingClientRect().top);
    const button = name => page.getByRole("button", { name, exact: true });
    await page.locator(".runs-label .sidebar-section-main").hover();
    await button("Select conversations").click();
    await card("a").click();
    await page.getByText("Selected: 1", { exact: true }).waitFor();
    assert.equal(await card("a").getAttribute("aria-pressed"), "true");
    await expect(card("a").locator(".run-title-text")).toHaveCSS("font-weight", "450");
    assert.equal(await page.locator(".runs-list").evaluate(el => el.getBoundingClientRect().top), listTop);
    await button("Select all").click();
    assert.equal(await card("b").getAttribute("aria-pressed"), "true");
    await button("Deselect all").click();
    await page.getByText("Selected: 0", { exact: true }).waitFor();
    assert.equal(await button("Export").isDisabled(), true);
    await button("Select all").click();
    assert.equal(calls.some(call => call.command === "snapshot" && call.body.runId), false);
    await button("Export").click();
    await page.getByRole("dialog", { name: "Export conversations" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.getByText("Selected: 2", { exact: true }).waitFor();
    assert.equal(await button("Export").evaluate(el => el === document.activeElement), true);
    for (const [ext, label] of [["md", "Conversation text"], ["json", "Include execution traces"], ["jsonl", "Pi session"]]) {
      await button("Export").click();
      const dialog = page.getByRole("dialog", { name: "Export conversations" });
      const geometry = () => dialog.locator(".export-option").evaluateAll(rows => rows.map(row => [row.offsetWidth, row.offsetHeight, row.offsetTop]));
      const before = await geometry();
      assert.equal(await dialog.getByRole("radio", { name: "Conversation text" }).isChecked(), true);
      await dialog.getByRole("radio", { name: label, exact: true }).check();
      assert.deepEqual(await geometry(), before, 'changing format must not resize or shift a card');
      const downloads = ["a", "b"].map(id => page.waitForEvent("download", download =>
        download.suggestedFilename() === `pi-n-conversation-${id}.${ext}`));
      await button("Confirm export").click();
      for (const [index, download] of (await Promise.all(downloads)).entries()) {
        const id = ["a", "b"][index];
        const chunks = []; for await (const chunk of await download.createReadStream()) chunks.push(chunk);
        const content = Buffer.concat(chunks).toString();
        if (ext === "jsonl") {
          assert.deepEqual(JSON.parse(content), { type: "session", version: 3, id });
        } else if (ext === "json") {
          const runs = JSON.parse(content).conversations;
          assert.deepEqual(runs.map(run => run.snapshot.runId), [id]);
          assert.equal(runs[0].logs[0].content, log);
          assert.deepEqual(runs[0].snapshot.events, events);
        } else {
          assert.equal(content, `# ${id}\n\n## User\n\nPrompt ${id}\n\n## Assistant\n\nVisible reply\n\n\`\`\`js\nconst example = 1;\n\`\`\`\n\n## User\n\nSame text\n\n## User\n\nKeep sibling\n\n## User\n\nReplacement\n`);
        }
      }
    }
    await button("Delete conversation").click();
    const dialog = page.getByRole("alertdialog", { name: "Delete selected conversations (2)?" });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(calls.some(call => call.command === "delete_run"), false);
    await button("Delete conversation").click();
    await dialog.getByRole("button", { name: "Delete conversation" }).click();
    await card("a").waitFor({ state: "detached" }); await card("b").waitFor({ state: "detached" });
    assert.deepEqual(calls.filter(c => c.command === "delete_run").map(c => c.body.runId).sort(), ["a", "b"]);
  } finally { await context.close(); }
});

test("sidebar sections support creation, folding, moving a selection and reload", { timeout: 30_000 }, async () => {
  const conversations = ["a", "b", "c", "d"].map(runId => ({
    runId, repository, title: runId, phase: "completed", planType: "serial", updatedAt: Date.now(),
  }));
  const { context, page, errors } = await openApp(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { config, snapshot: empty, runs: conversations.map(c => c.runId), conversations, dataPath: "/mock" } } });
    return true;
  });
  try {
    const button = name => page.getByRole("button", { name, exact: true });
    const item = name => page.getByRole("menuitem", { name, exact: true });
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    const rows = () => page.locator(".runs-list-view > *").evaluateAll(items => items.map(el => el.dataset.runId ?? el.textContent));
    const beginSelection = async () => {
      await page.locator(".runs-label .sidebar-section-main").hover();
      await button("Select conversations").click();
    };
    await card("a").click({ button: "right" });
    await item("Pin conversation").click();
    await card("b").click({ button: "right" });
    await item("Move to section").click();
    const name = page.getByRole("textbox", { name: "Section name" });
    await expect(name).toBeFocused();
    await name.fill("   ");
    await expect(button("Create and move")).toBeDisabled();
    await name.fill("  Work  ");
    await name.press("Enter");
    assert.deepEqual(await rows(), ["Pinned", "a", "Work", "b", "Today", "c", "d"]);
    const expectNoCardOutline = async () => {
      const outlined = await page.locator(".run-item").evaluateAll(cards => cards
        .filter(card => getComputedStyle(card).outlineStyle !== "none").map(card => card.dataset.runId));
      assert.deepEqual(outlined, [], "moving a conversation must not leave a focus ring on its card");
    };
    await expectNoCardOutline();
    const chevron = button("Work").locator("svg");
    await page.mouse.move(0, 0);
    await expect(chevron).toHaveCSS("opacity", "0");
    await button("Work").hover();
    await expect(chevron).toHaveCSS("opacity", "1");
    await button("Work").click();
    await button("Pinned").click();
    await expect(chevron).toHaveCSS("opacity", "1");
    await button("Today").click();
    assert.deepEqual(await rows(), ["Pinned", "Work", "Today"]);
    assert.equal(await page.locator(".run-placeholder").count(), 0);
    await button("Today").click();
    await page.reload({ waitUntil: "domcontentloaded" });
    await card("c").waitFor();
    await expect(button("Work")).toHaveAttribute("aria-expanded", "false");
    await beginSelection();
    await expect(button("Move to section")).toBeDisabled();
    await button("Select all").click();
    await page.getByText("Selected: 2", { exact: true }).waitFor();
    await button("Move to section").click();
    await item("Work").click();
    assert.deepEqual(await rows(), ["Pinned", "Work", "b", "c", "d"]);
    await expect(page.locator(".run-selection-bar")).toHaveCount(0);
    await expectNoCardOutline();
    await expect(chevron).toHaveCSS("opacity", "0");
    await card("c").click({ button: "right" });
    await item("Move to section").hover();
    await item("New section").click();
    await name.fill("Work");
    await expect(button("Create and move")).toBeDisabled();
    for (const reserved of ["今天", " 昨天 ", "更早", "置顶", " TODAY ", "Yesterday", "Earlier", "Pinned"]) {
      await name.fill(reserved);
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText("reserved");
      await expect(button("Create and move")).toBeDisabled();
    }
    await name.press("Enter");
    await expect(name).toBeVisible();
    await name.fill("今天的任务");
    await button("Create and move").click();
    await expect(button("今天的任务")).toBeVisible();
    await expectNoCardOutline();
    await beginSelection();
    await card("b").click();
    await card("d").click();
    await card("b").click({ button: "right" });
    await item("Move to section").click();
    await item("今天的任务").click();
    await expectNoCardOutline();
    await expect(button("Work")).toBeVisible();
    assert.deepEqual((await rows()).filter(row => row !== "Work"), ["Pinned", "今天的任务", "b", "c", "d"]);
    await card("c").click({ button: "right" });
    await item("Move to section").click();
    await item("Remove from section").click();
    assert.deepEqual((await rows()).filter(row => row !== "Work"), ["Pinned", "今天的任务", "b", "d", "Today", "c"]);
    await expectNoCardOutline();
    await card("c").click({ button: "right" });
    await item("Move to section").hover();
    await item("Work").waitFor();
    await item("Move to section").press("ArrowRight");
    await expect(page.getByRole("menu", { name: "Move to section" }).getByRole("menuitem").first()).toBeFocused();
    await item("Work").press("Enter");
    await expectNoCardOutline();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("branch from a sidebar card or an exact reply and copy only its final text", { timeout: 30_000 }, async () => {
  const answer = (id, timestamp, text) => ({ type: "message", id, message: { role: "assistant", timestamp, stopReason: "stop",
    content: [{ type: "thinking", thinking: "private" }, { type: "text", text }] } });
  const started = Date.UTC(2026, 0, 1, 9, 59, 30);
  const first = answer("entry1", started, "**First** answer\n<promise>task_complete</promise>");
  first.message.durationMs = 61_000;
  const log = [first, { type: "message", id: "user2", message: { role: "user", content: "Follow up" } },
    answer("entry2", 21, "Second answer")].map(JSON.stringify).join("\n") + "\n";
  const history = { ...snapshot("fork", "Opening"), ...runFixture("fork", 2), title: "(2) Old summary a",
    originalGoal: "Opening", graph: { nodes: [{ id: "task", task: "Opening" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    executions: [{ id: "import", node: "task", startedAt: 1, completedAt: 22, status: "completed", outputBytes: log.length }],
    events: [{ type: "conversation_branched", execution_id: "import", sequence: 2, timestamp: 23, opening_timestamp: started - 5000,
      lineage: [{ parent: "a", ordinal: 2, entry_id: "entry2" }] }] };
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = { config, snapshot: empty, runs: ["a", "b"], dataPath: "/mock", repositoryInfo: null,
      conversations: ["a", "b"].map(runId => ({ runId, repository, title: `Old summary ${runId}`, phase: "completed",
        planType: runId === "a" ? "serial" : "graph" })) };
    else if (command === "branch_conversation" && body.runId === "fork") result = { ...snapshot("earlier", "Opening"), title: "(3) Old summary a" };
    else if (command === "branch_conversation" || (["snapshot", "history"].includes(command) && body.runId === "fork")) result = history;
    else if (command === "snapshot" && body.runId === "earlier") result = { ...snapshot("earlier", "Opening"), title: "(3) Old summary a" };
    else if (command === "get_execution_output") result = { runId: "fork", executionId: "import", content: log, startOffset: 0,
      nextOffset: log.length, totalBytes: log.length, complete: true, running: false, status: "completed" };
    else return false;
    await route.fulfill({ json: { result } }); return true;
  }, "zh-CN");
  try {
    await page.locator('.run-item[data-run-id="b"]').click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "创建分支" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.locator('.run-item[data-run-id="a"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "创建分支" }).click();
    await expect(page.locator('.run-item[data-run-id="fork"]')).toContainText("(2) Old summary a");
    const stream = page.locator(".serial-turns-container");
    await expect(stream).toContainText(/Opening.*First answer.*Follow up.*Second answer.*从这里开始被分支的新对话/s);
    const row = stream.locator(".chat-bubble-assistant").filter({ hasText: "First answer" });
    await expect(row.locator(".markdown-content")).toHaveText("First answer");
    const copy = row.getByRole("button", { name: "复制", exact: true });
    const time = row.locator(".reply-actions time");
    const branch = row.getByRole("button", { name: "分支", exact: true });
    await row.locator(".markdown-content").hover();
    for (const control of [time, copy, branch]) await expect(control).toHaveCSS("opacity", "0");
    await expect(stream.locator(".chat-message-row.user time").first()).toHaveAttribute("datetime", new Date(started - 5000).toISOString());
    const band = await row.locator(".reply-actions").boundingBox();
    const bubble = await row.boundingBox();
    assert.ok(Math.abs(band.width - bubble.width / 3) < 1 && Math.abs(band.x - bubble.x) < 1);
    await page.mouse.move(bubble.x + bubble.width / 2, band.y + band.height / 2);
    await expect(copy).toHaveCSS("opacity", "0");
    const last = stream.locator(".chat-bubble-assistant").filter({ hasText: "Second answer" });
    const lastBand = await last.locator(".reply-actions").boundingBox();
    await page.mouse.move(lastBand.x + 30, lastBand.y + lastBand.height + 2);
    await expect(last.locator(".chat-message-copy-btn")).toHaveCSS("opacity", "0");
    await page.mouse.move(band.x + 30, band.y + band.height + 2);
    for (const control of [time, copy, branch]) await expect(control).toHaveCSS("opacity", "1");
    for (const button of [copy, branch]) await expect(button.locator("svg")).toHaveCSS("width", "13px");
    const finished = new Date(started + first.message.durationMs);
    await expect(time).toHaveAttribute("datetime", finished.toISOString());
    await expect(time).toHaveText(finished.toTimeString().slice(0, 5));
    await row.locator(".markdown-content").hover();
    await expect(copy).toHaveCSS("opacity", "0");
    await row.locator(".reply-actions").hover();
    await copy.click();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["**First** answer"]);
    const download = page.waitForEvent("download");
    await page.evaluate(async () => (await import("/src/services/conversationExport.ts")).exportConversation("fork", "markdown"));
    const chunks = [];
    for await (const chunk of await (await download).createReadStream()) chunks.push(chunk);
    const markdown = Buffer.concat(chunks).toString();
    assert.match(markdown, /Opening.*First.*Follow up.*Second answer/s);
    assert.doesNotMatch(markdown, /private/);
    await branch.hover();
    await branch.click();
    await expect(page.locator('.run-item[data-run-id="earlier"]')).toContainText("(3) Old summary a");
    const branches = calls.filter(call => call.command === "branch_conversation");
    assert.deepEqual(branches.map(call => [call.body.runId, call.body.checkpoint]), [
      ["a", undefined], ["fork", { executionId: "import", entryId: "entry1", timestamp: started }],
    ]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// Exercise the production exporter with real parser and branch projections. The
// desktop save boundary lets these chronology checks compare every bubble.
async function exportFixture(t) {
  const { historyApi } = await server.ssrLoadModule("/src/services/backend/history.ts");
  const { transcriptApi } = await server.ssrLoadModule("/src/services/backend/transcripts.ts");
  const { exportConversation } = await server.ssrLoadModule("/src/services/conversationExport.ts");
  const { t: label } = await server.ssrLoadModule("/src/i18n/index.ts");
  const previous = globalThis.__TAURI_INTERNALS__;
  globalThis.__TAURI_INTERNALS__ = { invoke: async (_, args) => args.content };
  t.after(() => {
    if (previous) globalThis.__TAURI_INTERNALS__ = previous;
    else delete globalThis.__TAURI_INTERNALS__;
  });
  let state, planner, execution;
  function page(log, { offset, limit, endOffset }) {
    assert.notEqual(log, undefined, "unexpected read of an inactive source");
    const raw = Buffer.from(log).subarray(0, endOffset);
    const bytes = raw.subarray(offset, offset + limit);
    return { startOffset: offset, nextOffset: offset + bytes.length, totalBytes: raw.length, content: bytes.toString() };
  }
  t.mock.method(historyApi, "exportHistory", async () => state);
  t.mock.method(transcriptApi, "getPlanningOutput", async (id, query) => page(planner[id], query));
  t.mock.method(transcriptApi, "getExecutionOutput", async (_, id, query) => page(execution[id], query));
  return async ({ events, plans = {}, logs = {}, ...run }, format = "markdown") => {
    state = { ...snapshot("r", "Start"), ...runFixture("r", 100), ...run,
      events: events.map((event, i) => ({ sequence: i + 1, timestamp: 10, ...event })) };
    if (format === "trace") state = fixtureTrace(state);
    planner = plans;
    execution = logs;
    const content = await exportConversation("r", format);
    if (format === "trace") return JSON.parse(content).conversations[0];
    return content.split("\n\n## ").slice(1).map(row =>
      row.trimEnd().replace(label("用户") + "\n\n", "U: ").replace(label("助手") + "\n\n", "A: "));
  };
}

const exportRequest = n => "11111111-1111-4111-8111-" + String(n).padStart(12, "0");
const exportUser = (text, id, planner = false) => ["message_start", "message_end"].map(type =>
  JSON.stringify({ type, piNRequestId: id, message: { role: "user", content: text, timestamp: 10,
    piNPlannerSteerId: planner ? id : undefined } }) + "\n").join("");
const exportReply = text => JSON.stringify({ type: "message_end", message: {
  role: "assistant", content: [{ type: "text", text }], timestamp: 10 } }) + "\n";

test("Direct Markdown exports a queued input once from the worker without a Planner log", async t => {
  const render = await exportFixture(t);
  const execution = { id: "worker", node: "task", startedAt: 10, status: "completed" };
  const events = [
    { type: "direct_opened" },
    { type: "node_messaged", queued: true, node: "task", instruction: "Also check tests" },
    { type: "started", execution, message_sequences: [2] },
  ];
  const run = { planType: "serial", events, executions: [execution],
    graph: { nodes: [{ id: "task", task: "Start" }], edges: [] },
    logs: { worker: exportUser("internal combined prompt") + exportReply("Done") } };
  assert.deepEqual(await render(run), ["U: Start", "U: Also check tests", "A: Done"]);
  assert.deepEqual((await render(run, "trace")).logs.map(row => row.id), ["worker"]);
});

test("Direct Markdown hides managed paths inside a recalled message without changing the trace", async t => {
  const render = await exportFixture(t);
  const path = "/Users/private/attachment-inputs/11111111-1111-4111-8111-111111111111/my file.txt";
  const instruction = `Existing draft\n\n@${JSON.stringify(path)} Check [notes](./notes.txt)`;
  const run = { planType: "serial", graph: { nodes: [{ id: "task", task: "Start" }], edges: [] },
    events: [{ type: "direct_opened" }, { type: "node_messaged", queued: true, node: "task", instruction }] };
  assert.deepEqual(await render(run), ["U: Start", "U: Existing draft\n\nCheck [notes](./notes.txt)"]);
  assert.equal((await render(run, "trace")).snapshot.events[1].instruction, instruction);
});

test("Markdown chronology pairs repeated requests with their own replies after Pi rewrites", async t => {
  const render = await exportFixture(t);
  const execution = { id: "e", node: "task", startedAt: 10, status: "completed" };
  const events = [{ type: "started", execution }];
  let log = exportUser("Start") + exportReply("Reply 0");
  const expected = ["U: Start", "A: Reply 0"];
  for (let n = 1; n <= 8; n++) {
    const request_id = exportRequest(n);
    events.push({ type: "steered", node: "task", execution_id: "e", request_id, instruction: "Repeat", timestamp: 10 + n },
      { type: "node_steer_status", execution_id: "e", request_id, status: "consumed", timestamp: 10 + n });
    log += exportUser(n % 2 ? "Repeat" : "rewritten by Pi", request_id) + exportReply("Reply " + n);
    expected.push("U: Repeat", "A: Reply " + n);
    assert.deepEqual(await render({ events, executions: [execution], logs: { e: log } }), expected);
  }
});

test("Markdown chronology scopes consumption, pending inputs and reviews to each source at the same millisecond", async t => {
  const render = await exportFixture(t);
  const [follow, steer, pending, failed, foreign] = [1, 2, 3, 4, 5].map(exportRequest);
  const plan = (planningId, goal) => ({ planningId, goal, createdAt: 10, roles: { planner: {} } });
  const execution = { id: "shared", node: "task", startedAt: 10 };
  const other = { ...execution, id: "other", node: "other" };
  const submit = (request_id, instruction) => ({ type: "planner_steer_submitted", planning_id: "shared",
    request_id, instruction, receipt_in_metadata: true });
  const send = (request_id, instruction) => ({ type: "steered", node: "task", execution_id: "shared", request_id, instruction });
  const events = [
    { type: "created", planning: plan("shared", "Start") },
    submit(follow, "Plan later"), submit(steer, "Plan now"), submit(failed, "Rejected"),
    { type: "planner_steer_status", planning_id: "shared", request_id: failed, status: "failed" },
    { ...submit(foreign, "Wrong attempt"), planning_id: "foreign" },
    { type: "planner_steer_status", planning_id: "foreign", request_id: follow, status: "withdrawn" },
    { type: "started", execution },
    send(follow, "Exec later"), send(pending, "Still queued"), send(steer, "Exec now"),
    { type: "node_steer_status", execution_id: "shared", request_id: pending, status: "queued" },
    send(failed, "Recalled"), { type: "node_steer_status", execution_id: "shared", request_id: failed, status: "withdrawn" },
    { type: "started", execution: other }, { ...send(foreign, "Other request"), node: "other", execution_id: "other" },
    { type: "planner_review_started", planning: plan("review", "internal review") },
    { type: "graph_revised", planning: plan("next", "Start") },
    { ...send(exportRequest(6), "Inactive execution"), execution_id: "inactive" },
    submit(exportRequest(7), "Withdrawn"),
    { type: "planner_steer_status", planning_id: "shared", request_id: exportRequest(7), status: "withdrawn" },
  ];
  const plans = {
    shared: exportUser("private planner context") + exportReply("Plan") + exportUser("Rejected", failed, true) +
      exportUser("Withdrawn", exportRequest(7), true) +
      exportUser("rewritten", steer, true) + exportReply("Plan 1") + exportUser("rewritten", follow, true) + exportReply("Plan 2"),
    review: exportUser("internal review") + exportReply("Reviewed"),
    next: exportUser("rewritten goal") + exportReply("Revised"),
  };
  const logs = {
    shared: exportUser("internal task") + exportReply("Task") + exportUser("Other request", foreign) +
      exportUser("Still queued") + exportUser("rewritten", steer) + exportReply("Exec 1") +
      exportUser("Recalled", failed) + exportUser("rewritten", follow) + exportReply("Exec 2"),
    other: exportUser("Still queued", pending) + exportReply("Other") + exportUser("rewritten", foreign) + exportReply("Done"),
  };
  const inactive = { ...execution, id: "inactive" };
  assert.deepEqual(await render({ planType: "graph", events, plans, executions: [execution, inactive, other],
    supersededExecutionIds: [inactive.id], logs }), [
    "U: Start", "A: Plan", "U: Plan now", "A: Plan 1", "U: Plan later", "A: Plan 2",
    "A: Task", "U: Still queued", "U: Exec now", "A: Exec 1", "U: Exec later", "A: Exec 2",
    "A: Other", "U: Other request", "A: Done", "A: Reviewed", "U: Start", "A: Revised",
  ]);
});

test("Markdown chronology keeps merged openings, repeated messages and Merger continuations out of internal prompts", async t => {
  const render = await exportFixture(t);
  const execution = { id: "e", node: "merger", startedAt: 10 };
  const merger = { ...execution, mergerTarget: { kind: "publication" }, id: "m" };
  const events = [
    { type: "node_messaged", queued: true, node: "merger", instruction: 'Ambient Hook · First\n\n---\n\nhook.json: /ambient-hooks/run/note/hook.json' },
    { type: "node_messaged", queued: true, node: "merger", instruction: "Repeat" },
    { type: "started", execution, message_sequences: [1, 2] },
    { type: "steered", node: "merger", execution_id: "e", request_id: exportRequest(2), instruction: "Repeat" },
    { type: "steered", node: "merger", execution_id: "e", request_id: exportRequest(3), instruction: "Repeat" },
    { type: "merger_started", execution: merger },
    { type: "merger_continued", request_id: exportRequest(4), node: "merger", execution_id: "m", instruction: "Resolve" },
    { type: "steered", node: "merger", execution_id: "m", instruction: "Rejected", request_id: exportRequest(1) },
    { type: "node_steer_status", execution_id: "m", request_id: exportRequest(1), status: "failed" },
  ];
  const logs = {
    e: exportUser("internal combined prompt") + exportReply("Merged") + exportUser("Repeat", exportRequest(1)) +
      exportUser("Repeat", exportRequest(2)) + exportReply("One") + exportUser("Repeat", exportRequest(3)) + "\n── Final response ──\nTwo\n",
    m: exportUser("internal merge context") + exportReply("Resolved"),
  };
  const expected = [
    "U: Start", "U: First", "U: Repeat", "A: Merged", "U: Repeat", "A: One", "U: Repeat", "A: Two",
    "U: Resolve", "A: Resolved",
  ];
  assert.deepEqual(await render({ events, executions: [execution], mergers: [merger], logs }), expected);
  events[6] = { ...events[6], type: "merger_continued", previous_execution_id: "previous", request_id: exportRequest(2) };
  assert.deepEqual(await render({ events, executions: [execution], mergers: [merger], logs }), expected);
});

test("Markdown chronology shares scoped task and Merger visibility across a fresh restart and a foreign edit", async t => {
  const render = await exportFixture(t);
  const old = { node: "merger", id: "old", startedAt: 10 };
  const task = { ...old, id: "task" }, merge = { ...old, mergerTarget: { kind: "publication" }, id: "publish" };
  const other = { node: "planner", id: "literal", startedAt: 10 };
  const events = [
    { type: "started", execution: old },
    { type: "node_messaged", queued: true, node: "merger", instruction: "stale" },
    { type: "node_messaged", queued: true, node: "merger", instruction: "queued" },
    { type: "started", execution: task, fresh_restart: true, message_sequences: [3] },
    { type: "steered", node: "merger", execution_id: "task", request_id: "keep", instruction: "same" },
    { type: "started", execution: other },
    { type: "steered", node: "planner", execution_id: "task", request_id: "foreign", instruction: "leak" },
    { type: "conversation_edited", retained_steer_sequences: [], target: "merger", nodes: ["merger"], from_execution_id: "literal",
      from_event_sequence: 3, instruction: "foreign cut" },
    { type: "merger_started", execution: merge },
    { type: "merger_continued", request_id: exportRequest(1), node: "merger", execution_id: "publish", instruction: "continued" },
    { type: "node_messaged", queued: true, node: "removed", instruction: "not in graph" },
    { type: "node_messaged", queued: true, node: "planner", instruction: "/literal" },
  ];
  const state = { planType: "graph", events, graph: { nodes: [{ id: "merger" }, { id: "planner" }], edges: [] },
    executions: [old, task, other], mergers: [merge], supersededExecutionIds: ["old"], logs: {
      old: exportReply("stale"), task: exportUser("internal") + exportUser("changed", "keep") + exportReply("visible"),
      literal: "", publish: exportUser("internal") + exportReply("merged"),
    } };
  assert.deepEqual(await render(state), ["U: Start", "U: queued", "U: same", "A: visible", "U: continued", "A: merged", "U: /literal"]);
  assert.deepEqual((await render(state, "trace")).logs.map(row => row.id), ["old", "task", "literal", "publish"]);
});

test("Markdown chronology binds a replacement at its first submission and skips the rewritten goal", async t => {
  const render = await exportFixture(t);
  const id = exportRequest(1);
  const events = [
    { type: "created", planning: { planningId: "one", goal: "Start" } },
    { type: "planner_conversation_edited", instruction: "/literal", literal_slash: true,
      planner_cut: {
        replacement: { planning_id: "two", request_id: "edit-596" },
        removed_planning_ids: [], removed_input_sequences: [] } },
    { type: "planner_steer_submitted", receipt_in_metadata: true, planning_id: "two", request_id: id, instruction: "same" },
    { type: "planner_turn_aborted", planning: { planningId: "one" } },
    { type: "graph_revised", planning: { planningId: "two", goal: "internal rewrite" } },
  ];
  const plans = { one: exportReply("One"), two: exportUser("internal rewrite") + exportReply("Two") +
    exportUser("rewritten", id, true) + exportReply("Three") };
  assert.deepEqual(await render({ planType: "graph", events, plans }),
    ["U: Start", "A: One", "U: /literal", "A: Two", "U: same", "A: Three"]);
});

test("Markdown chronology respects retained execution tags and unresolved Planner prefixes without cutting traces", async t => {
  const render = await exportFixture(t);
  const [pending, follow, steer] = [1, 2, 3].map(exportRequest);
  const anchor = { id: "anchor", node: "task", startedAt: 10, sessionId: "s" };
  const next = { ...anchor, id: "next", output: "\n── Final response ──\nNew answer\n" };
  const prefix = exportUser("Start") + exportReply("First") + exportUser("改写", steer) + exportReply("Kept");
  const logs = { anchor: prefix + exportUser("removed", follow) + exportReply("Old answer"), next: "" };
  const events = [
    { type: "started", execution: anchor },
    ...[pending, follow, steer].map((request_id, i) => ({ type: "steered", node: "task", execution_id: "anchor",
      request_id, instruction: ["Not consumed", "Overtaken", "Retained"][i] })),
    { type: "conversation_edited", target: "task", from_execution_id: "anchor", from_event_sequence: 3,
      from_output_offset: Buffer.byteLength(prefix), instruction: "Replacement" },
    { type: "started", execution: next, message_sequences: [5] },
  ];
  const run = { events, executions: [anchor, next], supersededExecutionIds: ["anchor"], logs };
  events[4].retained_steer_sequences = [4];
  assert.deepEqual(await render(run), ["U: Start", "A: First", "U: Retained", "A: Kept", "U: Replacement", "A: New answer"]);
  events[4].retained_steer_sequences = [];
  assert.deepEqual(await render(run), ["U: Start", "A: First", "A: Kept", "U: Replacement", "A: New answer"]);
  assert.equal((await render(run, "trace")).logs[0].content, logs.anchor);
  for (const end_offset of [undefined, 0]) {
    const plan = { planType: "graph", events: [
      { type: "created", planning: { planningId: "old", goal: "Start", createdAt: 10 } },
      { type: "planner_steer_submitted", receipt_in_metadata: true, planning_id: "old", request_id: follow, instruction: "Discarded" },
      { type: "planner_conversation_edited", instruction: "Edited", planner_cut: {
        replacement: { planning_id: "pending", request_id: "edit-632" },
        removed_planning_ids: [],
        removed_input_sequences: [2], prefix: { planning_id: "old", request_id: follow, end_offset } } },
    ] };
    assert.deepEqual(await render(plan), ["U: Start", "U: Edited"]);
    const old = exportUser("Discarded", follow, true) + exportReply("Obsolete");
    assert.equal((await render({ ...plan, plans: { old } }, "trace")).logs[0].content, old);
  }
});

test("a second edit retires the earlier replacement from Markdown, notifications and cached Planner pages but not the trace", async t => {
  const render = await exportFixture(t);
  const { plannerBranch } = await server.ssrLoadModule("/src/lib/plannerHistory.ts");
  const { planningTranscript } = await server.ssrLoadModule("/src/services/planningTranscript.ts");
  const { selectFinalOutputSources } = await server.ssrLoadModule("/src/services/notificationTranscript.ts");
  const { invalidateTranscriptCaches } = await server.ssrLoadModule("/src/services/transcriptCache.ts");
  const image = { type: "image", mimeType: "image/png", data: "QUJD" };
  const [later, recalled, first] = [1, 2, 3].map(exportRequest);
  const original = { planningId: "original", goal: "Start", createdAt: 10, status: "success", roles: { planner: {} } };
  const revision = { ...original, planningId: "revision", goal: "REPLACEMENT" };
  const opening = exportUser("Start") + exportReply("保留 🚀");
  const prefix = opening + exportUser("changed", first, true) + exportReply("EARLIER");
  const plans = { original: prefix + exportUser("changed", later, true) + exportReply("LATER"),
    revision: exportUser("REPLACEMENT") + exportReply("DISCARDED") };
  const receipt = (request_id, status, offset) => ({ type: "planner_steer_status", planning_id: "original",
    request_id, status, user_turn_offset: offset });
  const edit = (request_id, planning_id, text, kept, removed_input_sequences, removed_planning_ids) => ({
    type: "planner_conversation_edited", old_instruction: "changed", instruction: text,
    planner_cut: {
      replacement: { planning_id: planning_id, request_id: `edit-${planning_id}` },
      removed_planning_ids, removed_input_sequences,
      prefix: { planning_id: "original", request_id, end_offset: Buffer.byteLength(kept) } },
  });
  const events = [{ type: "created", planning: original },
    ...[later, recalled, first].map(request_id => ({ type: "planner_steer_submitted", planning_id: "original",
      instruction: "same", request_id, images: [image], receipt_in_metadata: true })),
    receipt(recalled, "withdrawn"), receipt(first, "consumed", Buffer.byteLength(opening)),
    receipt(later, "consumed", Buffer.byteLength(prefix)), edit(later, "revision", "REPLACEMENT", prefix, [2, 3], []),
    { type: "graph_revised", planning: revision }];
  const run = { planType: "graph", phase: "completed", planning: revision, plans, events };
  assert.deepEqual(await render(run), ["U: Start", "A: 保留 🚀", "U: same", "A: EARLIER", "U: REPLACEMENT", "A: DISCARDED"]);
  const reader = () => planningTranscript("recut", Object.keys(plans), { branch: plannerBranch(events) });
  t.after(() => invalidateTranscriptCaches("recut"));
  const mounted = reader();
  for (const [id, text] of [["original", prefix], ["revision", plans.revision]]) {
    const end = Buffer.byteLength(text);
    mounted.store(id, { start: 0, end, total: end, text, settled: true });
  }
  assert.match(mounted.cachedOutput(), /DISCARDED/);
  events.push(edit(first, "final", "FINAL", opening, [4, 8], ["revision"]));
  assert.equal(reader().cachedOutput(), "");
  assert.deepEqual(await render(run), ["U: Start", "A: 保留 🚀", "U: FINAL"]);
  const trace = await render(run, "trace");
  assert.deepEqual(selectFinalOutputSources(trace.snapshot), []);
  assert.deepEqual(Object.fromEntries(trace.logs.map(({ id, content }) => [id, content])), plans);
  assert.deepEqual(trace.snapshot.events.filter(e => e.images).map(e => e.images), [[image], [image], [image]]);
});

test("Markdown chronology never treats an opening as a receipt for an equal Planner input", async t => {
  const render = await exportFixture(t);
  const events = [
    { type: "created", planning: { planningId: "plan", goal: "Start" } },
    { type: "planner_steer_submitted", request_id: exportRequest(2), receipt_in_metadata: true, planning_id: "plan", instruction: "same" },
  ];
  const tool = JSON.stringify({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} }) + "\n";
  const plans = { plan: tool + exportUser("same") + exportReply("First") + exportUser("same", exportRequest(2), true) + exportReply("Second") };
  assert.deepEqual(await render({ planType: "graph", events, plans }), ["U: Start", "A: First", "U: same", "A: Second"]);
});

test("Markdown never restores a rewritten Planner input beyond its recorded cut", async t => {
  const render = await exportFixture(t);
  const [first, second] = [1, 2].map(exportRequest);
  const prefix = exportUser("Start") + exportReply("Initial") + exportUser("changed", first, true) + exportReply("Kept");
  const events = [
    { type: "created", planning: { planningId: "p", goal: "Start" } },
    ...[first, second].flatMap((request_id, i) => [
      { type: "planner_steer_submitted", receipt_in_metadata: true, planning_id: "p", request_id, instruction: i ? "Discarded" : "Keep" },
      { type: "planner_steer_status", planning_id: "p", request_id, status: "consumed" },
    ]),
    { type: "planner_conversation_edited", old_instruction: "rephrased", instruction: "Edited",
      planner_cut: {
        replacement: { planning_id: "next", request_id: "edit-709" },
        removed_planning_ids: [], removed_input_sequences: [4],
        prefix: { planning_id: "p", end_offset: Buffer.byteLength(prefix) } } },
    { type: "graph_revised", planning: { planningId: "next", goal: "Edited" } },
  ];
  const plans = {
    p: prefix + exportUser("rephrased", second, true) + exportReply("Removed"),
    next: exportUser("Edited") + exportReply("New"),
  };
  assert.deepEqual(await render({ planType: "graph", events, plans }), [
    "U: Start", "A: Initial", "U: Keep", "A: Kept", "U: Edited", "A: New",
  ]);
});

test("Markdown removes the transformed replacement only from its selected view", async t => {
  const render = await exportFixture(t);
  const plans = { original: exportUser("Start") + exportReply("Before"),
    middle: exportUser("transformed") + exportReply("Obsolete"),
    next: exportUser("latest") + exportReply("After") };
  const events = [
    { type: "created", planning: { planningId: "original", goal: "Start" } },
    { type: "planner_conversation_edited", instruction: "previous", planner_cut: {
      replacement: { planning_id: "middle", request_id: "edit-729" },
      removed_planning_ids: [], removed_input_sequences: [] } },
    { type: "graph_revised", planning: { planningId: "middle", goal: "previous" } },
    { type: "planner_conversation_edited", old_instruction: "transformed", instruction: "latest",
      planner_cut: {
        replacement: { planning_id: "next", request_id: "edit-732" },
        removed_planning_ids: ["middle"], removed_input_sequences: [2] } },
    { type: "graph_revised", planning: { planningId: "next", goal: "latest" } },
  ];
  const run = { planType: "graph", events, plans };
  assert.deepEqual(await render(run), ["U: Start", "A: Before", "U: latest", "A: After"]);
  const trace = await render(run, "trace");
  assert.deepEqual(trace.logs.map(row => row.content), Object.values(plans));
  assert.deepEqual(trace.snapshot.events[1].planner_cut.removed_input_sequences, []);
  assert.deepEqual(await render({ ...run, events: events.slice(0, 3) }), ["U: Start", "A: Before", "U: previous", "A: Obsolete"]);
});

test("Planner Markdown exports the selected branch while raw traces retain the full history", { timeout: 30_000 }, async () => {
  const row = (role, text, id) => JSON.stringify({ type: "message_end", message: {
    role, content: [{ type: "text", text }], piNPlannerSteerId: id } }) + "\n";
  const keep = "11111111-1111-4111-8111-111111111111";
  const edited = "22222222-2222-4222-8222-222222222222";
  const prefix = row("user", "Original") + row("user", "keep me", keep) + row("assistant", "保留这条答复");
  const logs = {
    first: prefix + row("user", "changed by extension", edited) + row("assistant", "abandoned answer"),
    dropped: row("user", "abandoned turn") + row("assistant", "obsolete answer"),
    next: row("user", "replacement") + row("assistant", "new answer"),
  };
  const attempt = (planningId, goal, createdAt) => ({ planningId, goal, createdAt, roles: { planner: {} } });
  const events = [
    { type: "created", planning: attempt("first", "Original", 1) },
    { type: "planner_steer_submitted", receipt_in_metadata: true, planning_id: "first", request_id: edited, instruction: "abandoned request" },
    { type: "planner_steer_submitted", receipt_in_metadata: true, planning_id: "first", request_id: keep, instruction: "keep me" },
    { type: "planner_steer_status", planning_id: "first", request_id: keep, status: "consumed" },
    { type: "graph_revised", planning: attempt("dropped", "abandoned turn", 5) },
    { type: "planner_conversation_edited", instruction: "replacement", old_instruction: "changed by extension",
      planner_cut: {
        replacement: { planning_id: "next", request_id: "edit-762" },
        removed_planning_ids: ["dropped"], removed_input_sequences: [2],
        prefix: { planning_id: "first", request_id: edited, end_offset: Buffer.byteLength(prefix) } } },
    { type: "graph_revised", planning: attempt("next", "replacement", 7) },
  ].map((e, index) => ({ sequence: index + 1, timestamp: index + 1, ...e }));
  const { context, page, errors, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "history" && ["edited", "foreign-receipt"].includes(body.runId)) {
      const history = body.runId === "edited" ? events : events.map(event =>
        event.type === "planner_steer_status" ? { ...event, planning_id: "other", status: "withdrawn" } : event);
      result = { ...snapshot(body.runId, "Original"), ...runFixture(body.runId, 7), planType: "graph", approved: true, events: history };
    }
    else if (command === "get_planning_output") {
      const data = Buffer.from(logs[body.planningId]);
      const content = data.subarray(body.offset, body.offset + body.limit);
      result = { planningId: body.planningId, role: "planner", content: content.toString(), startOffset: body.offset,
        nextOffset: body.offset + content.length, totalBytes: data.length, complete: true, running: false };
    } else return false;
    await route.fulfill({ json: { result } }); return true;
  });
  try {
    const download = async (format, id = "edited") => {
      const [file] = await Promise.all([
        page.waitForEvent("download"),
        page.evaluate(async args => (await import("/src/services/conversationExport.ts")).exportConversation(...args), [id, format]),
      ]);
      const chunks = [];
      for await (const chunk of await file.createReadStream()) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    };
    await assert.rejects(page.evaluate(async () => (await import("/src/services/conversationExport.ts"))
      .exportConversation("foreign-receipt", "markdown")), /Invalid delivery facts/);
    const md = await download("markdown");
    assert.doesNotMatch(md, /abandoned|obsolete|changed by extension/);
    assert.match(md, /Original.*keep me.*保留这条答复.*replacement.*new answer/s);
    assert.equal(md.match(/replacement/g).length, 1);
    assert.ok(!calls.some(c => c.command === "get_planning_output" && c.body.planningId === "dropped"));
    const trace = JSON.parse(await download("trace")).conversations[0];
    assert.deepEqual(Object.fromEntries(trace.logs.map(({ id, content }) => [id, content])), logs);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Direct-only workspaces keep Direct branches but hide both Switch to Compile actions", async () => {
  const log = JSON.stringify({ type: "message", id: "reply", message: {
    role: "assistant", timestamp: 10, stopReason: "stop", content: [{ type: "text", text: "Done" }] } }) + "\n";
  const direct = { ...snapshot("a", "Opening"), graph: { nodes: [{ id: "task", task: "Opening" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    executions: [{ id: "source", node: "task", startedAt: 1, completedAt: 11, status: "completed", outputBytes: log.length }] };
  const { context, page } = await openApp(async (route, command, body) => {
    let result;
    if (command === "repository_status") result = { repository, valid: true, directOnly: true };
    else if (["snapshot", "history"].includes(command)) result = direct;
    else if (command === "get_execution_output") result = { runId: body.runId, executionId: body.executionId,
      content: log, startOffset: 0, nextOffset: log.length, totalBytes: log.length, complete: true, running: false, status: "completed" };
    else return false;
    await route.fulfill({ json: { result } }); return true;
  }, "zh-CN");
  try {
    const card = page.locator('.run-item[data-run-id="a"]');
    await card.click();
    await expect(page.getByRole("button", { name: "分支", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "转到 Compile" })).toHaveCount(0);
    await card.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "创建分支" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "转到 Compile" })).toHaveCount(0);
  } finally { await context.close(); }
});

test("switch to Compile from a Direct reply or the sidebar and continue with the Planner", { timeout: 30_000 }, async () => {
  const answer = (id, timestamp, text) => JSON.stringify({ type: "message", id, message: {
    role: "assistant", timestamp, stopReason: "stop", content: [{ type: "text", text }] } }) + "\n";
  const first = answer("first", 10, "First answer: `docs/guide.md` 🦆");
  const log = first + JSON.stringify({ type: "message", id: "u2", message: { role: "user", content: "Follow up" } }) + "\n" +
    answer("last", 20, "Second answer");
  const direct = { ...snapshot("a", "Opening"), ...runFixture("a", 2),
    originalGoal: "Opening", graph: { nodes: [{ id: "task", task: "Opening" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    executions: [{ id: "source", node: "task", startedAt: 1, completedAt: 21, status: "completed", outputBytes: Buffer.byteLength(log) }],
    events: [{ type: "conversation_branched", execution_id: "source", sequence: 2, timestamp: 23 }] };
  const compile = (runId, output) => ({ ...snapshot(runId, "Opening"), ...runFixture(runId, 3), planType: "graph",
    events: [{ type: "created", sequence: 1, timestamp: 30 }, { type: "routed", plan_type: "graph", sequence: 2, timestamp: 31 },
      { type: "conversation_branched", execution_id: runId, planner_history_bytes: Buffer.byteLength(output), sequence: 3, timestamp: 32 }] });
  const snapshots = { a: direct, earlier: compile("earlier", first), latest: compile("latest", log) };
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    let result;
    if (command === "branch_conversation") result = body.checkpoint ? snapshots.earlier : snapshots.latest;
    else if (command === "get_workspace_file_preview") result = { path: body.path, content: "Project guide" };
    else if (["snapshot", "history"].includes(command) && snapshots[body.runId]) result = snapshots[body.runId];
    else if (command === "get_execution_output") {
      // Never pre-clip for the caller. Even a longer log may supply only the
      // Direct prefix recorded when this Compile conversation was created.
      const kept = Buffer.from(log).subarray(0, body.endOffset);
      result = { runId: body.runId, executionId: body.executionId, content: kept.toString(), startOffset: 0,
        nextOffset: kept.length, totalBytes: kept.length, complete: true, running: false, status: "completed" };
    } else if (command === "get_planning_output") {
      const content = [
        { type: "message_end", message: { role: "user", content: "Opening", timestamp: 41 } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Planner answer" }], timestamp: 42 } },
      ].map(JSON.stringify).join("\n") + "\n";
      result = { planningId: "first-plan", role: "planner", content, startOffset: 0,
        nextOffset: content.length, totalBytes: content.length, complete: true, running: false };
    } else if (command === "plan_goal_stream") {
      const planning = { planningId: "first-plan", runId: "latest", planType: "graph", status: "success",
        goal: body.goal, createdAt: 40, roles: {} };
      snapshots.latest = { ...snapshots.latest, ...runFixture("latest", 4), planning, planningId: planning.planningId, events: [
        ...snapshots.latest.events, { type: "graph_revised", sequence: 4, timestamp: 43, planning }] };
      await route.fulfill({ contentType: "text/event-stream", body:
        `event: run_started\ndata: {"runId":"latest"}\n\nevent: complete\ndata: ${completeFrame(snapshots.latest)}\n\n` });
      return true;
    } else if (command === "composer_command") result = { instance: "i", commands: [] };
    else return false;
    await route.fulfill({ json: { result } }); return true;
  }, "zh-CN");
  try {
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    const stream = page.locator(".chat-messages-stream");
    const action = stream.getByRole("button", { name: "转到 Compile", exact: true });
    const menu = page.getByRole("menuitem", { name: "转到 Compile", exact: true });
    await card("a").click();
    await expect(action).toHaveCount(2);
    await stream.locator(".reply-actions").first().hover();
    await expect(action.first()).toHaveCSS("opacity", "1");
    const bar = stream.locator(".reply-actions").first();
    const before = await bar.boundingBox();
    const hint = button => button.evaluate(el => getComputedStyle(el, "::after").content);
    for (const name of ["复制", "分支", "转到 Compile"]) {
      const button = bar.getByRole("button", { name, exact: true });
      await button.hover();
      await expect.poll(() => hint(button)).toBe(JSON.stringify(name));
      assert.equal(await button.getAttribute("title"), null, "only one tooltip");
    }
    assert.deepEqual(await bar.boundingBox(), before);
    assert.equal(await action.first().evaluate(el => el.previousElementSibling.getAttribute("aria-label")), "分支");
    await expect(action.first().locator("svg.lucide-forward")).toHaveCount(1);
    await page.mouse.move(0, 0);
    await expect.poll(() => hint(action.first())).toBe("none");
    await bar.getByRole("button", { name: "分支", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(action.first()).toBeFocused();
    await expect.poll(() => hint(action.first())).toBe(JSON.stringify("转到 Compile"));
    await action.first().click();
    await expect(stream).toContainText(/Opening.*First answer.*🦆.*从这里开始使用 Compile/s);
    assert.equal(calls.find(c => c.command === "get_execution_output" && c.body.runId === "earlier").body.endOffset,
      Buffer.byteLength(first));
    await expect(stream).not.toContainText("Second answer");
    await expect(action).toHaveCount(0);
    await stream.locator(".markdown-file-link").click();
    await expect(page.getByTestId("workspace-file-preview")).toContainText("Project guide");
    const preview = calls.find(c => c.command === "get_workspace_file_preview").body;
    assert.equal(preview.runId, "earlier");
    assert.equal(preview.executionId, undefined, "transfer log IDs are not workspace IDs");
    await card("earlier").click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(menu).toHaveCount(0);
    await page.keyboard.press("Escape");
    await card("a").click({ button: "right" });
    await expect(menu.locator("svg.lucide-forward")).toHaveCount(1);
    await menu.click();
    await expect(stream).toContainText(/Opening.*First answer.*Follow up.*Second answer.*从这里开始使用 Compile/s);
    const branches = calls.filter(c => c.command === "branch_conversation");
    assert.deepEqual(branches.map(({ body: { runId, mode, checkpoint } }) => [runId, mode, checkpoint]), [
      ["a", "graph", { executionId: "source", entryId: "first", timestamp: 10 }], ["a", "graph", undefined],
    ]);
    assert.ok(!calls.some(c => c.command === "plan_goal_stream"));
    // Even identical text is a new turn after the transfer, not a duplicate header.
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("Opening");
    const request = page.waitForRequest("**/api/plan_goal_stream");
    await input.press("Enter");
    const { mode, revisionRunId, goal } = (await request).postDataJSON();
    assert.deepEqual([mode, revisionRunId, goal], ["graph", "latest", "Opening"]);
    await expect(stream).toContainText(/Second answer.*从这里开始使用 Compile.*Opening.*Planner answer/s);
    await expect(stream.locator(".chat-message-row.user")).toHaveCount(3);
    const download = page.waitForEvent("download");
    await page.evaluate(async () => (await import("/src/services/conversationExport.ts")).exportConversation("latest", "markdown"));
    const chunks = [];
    for await (const chunk of await (await download).createReadStream()) chunks.push(chunk);
    assert.match(Buffer.concat(chunks).toString(), /Opening.*First answer.*Follow up.*Second answer.*Opening.*Planner answer/s);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("rapidly reopening a sidebar section restores its cards and folded cards stay out of multi-select", { timeout: 30_000 }, async () => {
  const { context, page, calls, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const button = name => page.getByRole("button", { name, exact: true });
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    await card("a").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to section" }).click();
    const input = page.getByRole("textbox", { name: "Section name" });
    await input.fill("Test section");
    await input.press("Enter");
    await page.locator(".run-section-dialog").waitFor({ state: "detached" });
    const heading = button("Test section");
    const height = await card("a").evaluate(el => el.offsetHeight);
    await heading.click();
    await page.locator('.run-item[data-run-id="a"][inert]').waitFor({ state: "attached" });
    await heading.evaluate(el => el.click());
    await expect(card("a")).toHaveCSS("opacity", "1");
    assert.equal(await card("a").evaluate(el => el.offsetHeight), height);
    await page.locator(".runs-label .sidebar-section-main").hover();
    await button("Select conversations").click();
    await button("Select all").click();
    await heading.click();
    await expect(page.locator(".selection-count")).toHaveText("Selected: 1");
    await button("Move to section").click();
    await page.getByRole("menuitem", { name: "Test section" }).click();
    await expect(heading).toHaveAttribute("aria-expanded", "true");
    await expect(card("a")).toBeVisible();
    await expect(card("b")).toBeVisible();
    assert.equal(calls.some(call => call.command === "delete_run"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("new sidebar section dialog animates its surface and veil and returns focus on dismissal", { timeout: 30_000 }, async () => {
  const { context, page } = await openApp(async () => false, "en", "no-preference");
  try {
    const a = page.locator('.run-item[data-run-id="a"]');
    await a.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to section" }).click();
    await page.waitForFunction(() => {
      const form = document.querySelector(".run-section-dialog");
      const veil = form?.parentElement.querySelector(".modal-backdrop-tint");
      if (!form || !veil) return false;
      const surface = getComputedStyle(form);
      const alpha = Number(getComputedStyle(veil).opacity);
      return surface.transform !== "none" && Number(surface.opacity) > 0 && Number(surface.opacity) < 1 && alpha > 0 && alpha < 1;
    });
    const dialog = page.locator(".run-section-dialog");
    await expect(dialog).toHaveCSS("opacity", "1");
    await expect(dialog.getByRole("textbox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(a).toBeFocused();
    await dialog.waitFor({ state: "detached" });
  } finally { await context.close(); }
});

test("empty sidebar sections stay in the heading and move menu until explicitly deleted", { timeout: 30_000 }, async () => {
  const { context, page, calls, errors } = await openApp(async () => false);
  try {
    const button = name => page.getByRole("button", { name, exact: true });
    const item = name => page.getByRole("menuitem", { name, exact: true });
    const a = page.locator('.run-item[data-run-id="a"]');
    const move = async () => {
      await a.click({ button: "right" });
      await item("Move to section").click();
    };
    await move();
    const name = page.getByRole("textbox", { name: "Section name" });
    await name.fill("Work");
    await name.press("Enter");
    await move();
    await item("Remove from section").click();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(button("Work")).toBeVisible();
    await move();
    await item("Work").click();
    await button("Work").click();
    await expect(a).toHaveCount(0);
    await button("Work").click({ button: "right" });
    await item("Delete section").click();
    const dialog = page.getByRole("alertdialog", { name: "Delete section" });
    await expect(dialog).toContainText("not be deleted");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(button("Work")).toHaveAttribute("aria-expanded", "false");
    await button("Work").press("Shift+F10");
    await item("Delete section").click();
    await dialog.getByRole("button", { name: "Delete section" }).click();
    await expect(a).toBeVisible();
    await expect(button("Work")).toHaveCount(0);
    await move();
    await name.fill("Work");
    await name.press("Enter");
    await move();
    await item("Remove from section").click();
    const more = button("More actions for section Work");
    await page.mouse.move(0, 0);
    await expect(more).toHaveCSS("opacity", "0");
    await button("Work").hover();
    await expect(more).toHaveCSS("opacity", "1");
    const iconCenter = locator => locator.locator("svg").evaluate(svg => {
      const rect = svg.getBoundingClientRect();
      return rect.left + rect.width / 2;
    });
    const addCenter = await iconCenter(button("New conversation"));
    assert.ok(Math.abs(await iconCenter(more) - addCenter) < 0.5);
    await page.locator(".runs-list").evaluate(list => { list.style.maxHeight = "48px"; });
    assert.ok(Math.abs(await iconCenter(more) - addCenter) < 0.5, "showing the scrollbar preserves icon alignment");
    await more.click();
    await item("Delete section").click();
    await expect(button("Work")).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(".run-item")).toHaveCount(2);
    await expect(button("Work")).toHaveCount(0);
    assert.equal(calls.some(call => call.command === "delete_run"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the conversation card context menu omits Select conversations", async () => {
  const { context, page } = await openApp(async () => false);
  try {
    await page.locator('.run-item[data-run-id="a"]').click({ button: "right" });
    const menu = page.getByRole("menu");
    await menu.getByRole("menuitem", { name: "Copy prompt", exact: true }).waitFor();
    assert.equal(await menu.getByRole("menuitem", { name: "Select conversations", exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    const header = page.locator(".runs-label");
    await header.locator(".sidebar-section-main").hover();
    await header.getByRole("button", { name: "Select conversations", exact: true }).click();
    await page.getByText("Selected: 0", { exact: true }).waitFor();
  } finally { await context.close(); }
});

async function copyPrompt(page, runId, label = "Copy prompt") {
  await page.locator(`.run-item[data-run-id="${runId}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

test("the single conversation deletion dialog uses a fully Chinese title", { timeout: 30_000 }, async () => {
  const { context, page, calls } = await openApp(async () => false, "zh-CN");
  try {
    await page.locator('.run-item[data-run-id="a"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "删除此条历史", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "删除对话", exact: true });
    await dialog.getByRole("button", { name: "删除对话", exact: true }).waitFor();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(calls.some(call => call.command === "delete_run"), false);
  } finally { await context.close(); }
});

async function deleteHistory(page, runId) {
  await page.locator(`.run-item[data-run-id="${runId}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete this history entry", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete conversation", exact: true }).click();
}

test("hovering a sidebar conversation shows its first prompt and local update time", { timeout: 30_000 }, async () => {
  const updatedAt = Date.UTC(2025, 5, 2, 15, 45);
  const firstPrompt = "Original prompt\nwith a second line";
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command !== "history" || body.view !== "sidebar") return false;
    await route.fulfill({ json: { result: { firstPrompt, updatedAt } } });
    return true;
  });
  try {
    const card = page.locator('.run-item[data-run-id="b"]');
    const tooltip = page.getByRole("tooltip");
    assert.equal(await card.textContent(), "Old summary b");
    assert.equal(calls.some(call => call.body.view === "sidebar"), false);

    await card.hover();
    await tooltip.waitFor();
    const previewStyle = await tooltip.evaluate(el => {
      const style = getComputedStyle(el);
      return { width: el.offsetWidth, boxShadow: style.boxShadow, background: style.backgroundColor };
    });
    assert.ok(previewStyle.width < 280, `the short preview should fit its content (${previewStyle.width}px)`);
    assert.equal(previewStyle.background, "rgb(255, 255, 255)");
    assert.equal(previewStyle.boxShadow, "rgba(24, 24, 24, 0.04) 0px 0px 8px 0px");
    assert.equal(await tooltip.locator(".sidebar-run-preview-prompt").textContent(), firstPrompt);
    assert.equal(await tooltip.locator(".sidebar-run-preview-time").evaluate(el => getComputedStyle(el).borderTopWidth), "0px");
    assert.equal(await tooltip.locator("time").getAttribute("datetime"), new Date(updatedAt).toISOString());
    const localTime = await page.evaluate(value => new Intl.DateTimeFormat("en", {
      dateStyle: "medium", timeStyle: "short",
    }).format(value), updatedAt);
    assert.equal(await tooltip.locator("time").textContent(), localTime);
    assert.equal(await tooltip.textContent(), `${firstPrompt}Updated at${localTime}`);
    assert.deepEqual(calls.filter(call => call.body.view === "sidebar").map(call => call.body.runId), ["b"]);

    await page.mouse.move(650, 120);
    await tooltip.waitFor({ state: "detached" });

    await card.click({ button: "right" });
    const menu = page.getByRole("menu");
    await menu.waitFor();
    assert.equal(await menu.evaluate(el => getComputedStyle(el).boxShadow), previewStyle.boxShadow);
    await expect(menu).toHaveCSS("background-color", previewStyle.background);
    await menu.getByRole("menuitem", { name: "Pin conversation", exact: true }).hover();
    await expect(page.getByRole("menu", { name: "Pin color", exact: true })).toHaveCSS("background-color", previewStyle.background);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar divider accepts two slightly offset clicks without mistaking a drag for a click", async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const sidebar = page.locator(".sidebar");
    const width = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
    const initial = await width();
    await page.mouse.move(initial, 360);
    await page.mouse.down();
    await page.mouse.move(310, 360);
    await page.mouse.up();
    assert.equal(await width(), 310);

    // Two separate presses, without the browser synthesizing a dblclick.
    await page.mouse.down();
    await page.mouse.move(313, 361);
    assert.equal(await width(), 310, "slight movement does not start a resize");
    await page.mouse.up();
    assert.equal(await width(), 310, "the preceding drag was not the first click");
    await page.mouse.click(319, 363);
    assert.equal(await width(), initial, "the second click near the center grip resets the width");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_sidebar_width_v1")), "");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the sidebar edge resizes live and remembers its width across collapse and restart", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const sidebar = page.locator(".sidebar");
    const edge = page.getByRole("separator", { name: "Resize sidebar" });
    const expand = page.getByRole("button", { name: "Expand sidebar" });
    const width = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
    const initial = await width();
    assert.equal(Math.round(initial), 268);
    assert.equal(await sidebar.locator(".sidebar-brand-row button").count(), 0);
    assert.equal(await edge.getAttribute("title"), null);
    assert.equal(await edge.evaluate(el => el.tabIndex), -1);
    const startDrag = async () => {
      await page.mouse.move(await width(), 200);
      await page.mouse.down();
    };
    await startDrag();
    await page.mouse.move(450, 200, { steps: 4 });
    await expect.poll(width, { message: "the limit is 20% above the responsive default" }).toBeCloseTo(321.29, 1);
    await page.mouse.move(90, 240, { steps: 3 });
    await expect.poll(width).toBe(90);
    await page.mouse.move(80, 240);
    await expect.poll(width, { message: "the sidebar snaps shut before the pointer reaches the left edge" }).toBe(0);
    await page.mouse.move(255, 200);
    await expect.poll(width).toBe(255);
    await page.mouse.up();
    assert.equal(await width(), 255, "reversing the drag before release keeps the sidebar open");
    await startDrag();
    await page.mouse.move(80, 220, { steps: 5 });
    await page.mouse.up();
    await expect(expand).toBeVisible();
    assert.equal(await width(), 0);
    assert.equal((await page.locator(".main").boundingBox()).x, 0, "no rail is reserved");
    const tab = await expand.evaluate(el => {
      const bar = getComputedStyle(el, "::before");
      const rect = el.getBoundingClientRect();
      return { left: rect.left, center: rect.top + rect.height / 2, color: bar.backgroundColor,
        size: [bar.width, bar.height], target: [rect.width, rect.height],
        inset: getComputedStyle(el).paddingLeft,
        rounded: [bar.borderTopLeftRadius, bar.borderTopRightRadius, bar.borderBottomLeftRadius, bar.borderBottomRightRadius]
          .every(radius => parseFloat(radius) >= parseFloat(bar.width) / 2),
        title: el.title, tabIndex: el.tabIndex };
    });
    assert.deepEqual(tab, { left: 0, center: 360, color: "rgb(255, 255, 255)", size: ["8px", "58px"],
      target: [28, 88], inset: "8px", rounded: true, title: "", tabIndex: -1 });
    const finish = (el, pseudo) => {
      const style = getComputedStyle(el, pseudo);
      return [style.border, style.boxShadow];
    };
    const composerFinish = await page.locator(".landing-composer .prompt-box-container").evaluate(finish);
    assert.deepEqual(await expand.evaluate(finish, "::before"), composerFinish);
    await expand.hover();
    assert.deepEqual(await expand.evaluate(finish, "::before"), composerFinish, "hover only changes the bar's size");
    await expand.click();
    await expect.poll(width, { message: "clicking the handle restores the custom width" }).toBe(255);
    await startDrag();
    await page.mouse.move(0, 200);
    await page.mouse.up();

    await page.evaluate(() => localStorage.setItem("pi_n_sidebar_collapsed_v1", "true"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="a"]').waitFor();
    assert.equal(await sidebar.evaluate(element => element.classList.contains("is-collapsed")), false,
      "a new launch starts expanded");
    assert.equal(await width(), 255, "the width, not the collapsed state, persists");
    await startDrag();
    await page.mouse.move(120, 200);
    await page.mouse.up();
    assert.equal(await width(), 240, "the minimum keeps the sidebar usable");
    await edge.dblclick();
    assert.equal(await width(), initial, "double-click restores automatic sizing");
    await page.setViewportSize({ width: 1920, height: 720 });
    assert.equal(await width(), 315.875);
    await startDrag();
    await page.mouse.move(350, 200);
    await page.mouse.up();
    assert.equal(await width(), 350);
    await page.setViewportSize({ width: 900, height: 720 });
    assert.ok(Math.abs(await width() - 303.24) < 0.02, "a saved width never overrides a smaller system maximum");
    await page.setViewportSize({ width: 1920, height: 720 });
    assert.equal(await width(), 350, "the narrower window does not overwrite the user's width");
    await startDrag();
    await page.mouse.move(500, 200);
    await page.mouse.up();
    const maximum = await width();
    assert.ok(Math.abs(maximum - 379.05) < 0.02);
    await page.reload({ waitUntil: "domcontentloaded" });
    await edge.waitFor();
    assert.equal(await width(), maximum, "the maximum width also persists across restarts");
    await page.setViewportSize({ width: 3840, height: 720 });
    assert.equal(await width(), maximum, "dragging past the limit saves only the visible width");
    await edge.dblclick();
    assert.equal(await width(), 451.25, "double-click restores the responsive default");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const dragWidth of [null, 90]) {
  test(`sidebar snap slides to the edge without jumping on release (${dragWidth ? "slow" : "fast"} drag)`,
    () => checkSidebarSnap(dragWidth));
}

async function checkSidebarSnap(dragWidth) {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const sidebar = page.locator(".sidebar");
    const content = sidebar.locator(".sidebar-content");
    const startWidth = (await sidebar.boundingBox()).width;
    await page.mouse.move(startWidth, 200);
    await page.mouse.down();
    if (dragWidth) {
      await page.mouse.move(dragWidth, 200);
      await expect(sidebar).toHaveCSS("width", `${dragWidth}px`);
    }
    const contentWidth = dragWidth ? 240 : startWidth;
    assert.equal(await content.evaluate(el => el.getBoundingClientRect().width), contentWidth);
    // Pause in the same frame as the snap, even when a browser round trip
    // would take longer than the transition.
    await sidebar.evaluate(el => {
      const observer = new MutationObserver(() => {
        if (!el.classList.contains("is-collapsed")) return;
        observer.disconnect();
        for (const animation of el.getAnimations({ subtree: true })) {
          if (!["width", "visibility"].includes(animation.transitionProperty)) continue;
          animation.pause();
          animation.currentTime = animation.effect.getComputedTiming().endTime / 4;
        }
      });
      observer.observe(el, { attributeFilter: ["class"] });
    });
    await page.mouse.move(70, 200);
    const midSnap = (await page.locator(".sidebar.is-collapsed").boundingBox()).width;
    assert.ok(midSnap > 0 && midSnap < (dragWidth ?? startWidth), "the sidebar starts sliding before release");
    assert.equal(await content.evaluate(el => el.getBoundingClientRect().width), contentWidth);
    await page.mouse.up();
    await page.locator(".sidebar-expand").waitFor();
    assert.equal((await sidebar.boundingBox()).width, midSnap);
    await expect(content).toHaveCSS("visibility", "visible");
    assert.equal(await content.evaluate(el => el.getBoundingClientRect().width), contentWidth);
    await sidebar.evaluate(el => el.getAnimations({ subtree: true }).forEach(animation => {
      if (animation.playState === "paused") animation.play();
    }));
    await expect(sidebar).toHaveCSS("width", "0px");
    await expect(content).toHaveCSS("visibility", "hidden");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

test("touch cancellation restores the sidebar and tapping the bar reopens it", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = (type, touchPoints = []) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    const sidebar = page.locator(".sidebar");
    const width = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
    const initial = await width();
    const dragLeft = async () => {
      await touch("touchStart", [{ x: initial, y: 300 }]);
      await touch("touchMove", [{ x: 8, y: 300 }]);
      await expect.poll(width).toBe(0);
    };
    await dragLeft();
    await touch("touchCancel");
    await expect.poll(width).toBe(initial);
    await dragLeft();
    await touch("touchEnd");
    await page.locator(".sidebar-expand").waitFor();
    // A quick swipe must not swallow the first tap on the restore handle.
    await touch("touchStart", [{ x: 10, y: 360 }]);
    await touch("touchEnd");
    await expect.poll(width).toBe(initial);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("interrupting a sidebar drag at the narrow breakpoint discards the uncommitted width", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const sidebar = page.locator(".sidebar");
    const width = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
    const initial = await width();
    await page.locator(".sidebar-resizer").hover();
    await page.mouse.down();
    await page.mouse.move(10, 340);
    await expect.poll(width).toBe(0);
    await page.setViewportSize({ width: 640, height: 720 });
    await page.locator(".sidebar-expand").waitFor();
    await page.mouse.up();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator(".sidebar-resizer").waitFor();
    assert.equal(await width(), initial, "the sidebar must not stay stuck at zero width without a restore handle");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("workspace and conversation list expansion states persist independently", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const workspaces = page.locator(".projects-list-disclosure");
    const conversations = page.locator(".runs-list-disclosure");
    await page.locator(".projects-label .sidebar-section-main").hover();
    await page.getByRole("button", { name: "Collapse workspace list", exact: true }).click();
    await page.locator(".runs-label .sidebar-section-main").hover();
    await page.getByRole("button", { name: "Collapse conversation list", exact: true }).click();
    assert.equal(await workspaces.evaluate(element => element.classList.contains("is-folded")), true);
    assert.equal(await conversations.evaluate(element => element.classList.contains("is-folded")), true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "attached" });
    assert.equal(await workspaces.evaluate(element => element.classList.contains("is-folded")), true);
    assert.equal(await conversations.evaluate(element => element.classList.contains("is-folded")), true);

    await page.locator(".projects-label .sidebar-section-main").hover();
    await page.getByRole("button", { name: "Expand workspace list", exact: true }).click();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "attached" });
    assert.equal(await workspaces.evaluate(element => element.classList.contains("is-folded")), false);
    assert.equal(await conversations.evaluate(element => element.classList.contains("is-folded")), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar titles truncate on one line while composer CJK prose wraps cleanly", { timeout: 30_000 }, async () => {
  const prose = "检查有没有问题，主要是侧边栏中文标题应该在用完这行剩余空间后显示省略号";
  const url = "中https://example.com/a/very/long/path";
  const { context, page, errors } = await openApp(async (route, command) => {
    if (command !== "bootstrap") return false;
    const runs = ["a", "b"];
    const conversations = runs.map((runId, index) => ({ runId, repository, title: [prose, url][index], phase: "completed", planType: "serial" }));
    await route.fulfill({ json: { result: { config, snapshot: empty, runs, conversations, dataPath: "/mock", repositoryInfo: null } } });
    return true;
  });
  try {
    const pitch = await page.locator(".runs-list .run-item").evaluateAll(([first, second]) => second.offsetTop - first.offsetTop);
    assert.equal(pitch, 33, "31px conversation cards have a 2px gap");
    for (const title of [prose, url]) {
      const label = page.getByRole("button", { name: title, exact: true }).locator(".run-title-text");
      const layout = await label.evaluate(element => {
        element.style.width = "160px";
        const style = getComputedStyle(element);
        return {
          overflows: element.scrollWidth > element.clientWidth,
          fontSize: style.fontSize,
          whiteSpace: style.whiteSpace,
          overflow: style.overflowX,
          textOverflow: style.textOverflow,
        };
      });
      assert.deepEqual(layout, { overflows: true, fontSize: "14px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" });
    }

    const composerLines = await page.evaluate(() => {
      const textarea = document.createElement("textarea");
      textarea.className = "prompt-box-textarea";
      textarea.rows = 1;
      Object.assign(textarea.style, { position: "fixed", left: "-10000px", top: "0", width: "400px", height: "0px" });
      // The composer container owns the textarea's line-height variable.
      document.querySelector(".prompt-box-container").append(textarea);
      const lineCount = () => {
        const style = getComputedStyle(textarea);
        const contentHeight = textarea.scrollHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        return Math.round(contentHeight / parseFloat(style.lineHeight));
      };
      // Punctuated CJK prose should fill each line across the available width
      // instead of forcing each comma-delimited clause onto a new short line.
      const punctuated = "第一行可以正确地占据输入框的宽度，第二行之后的中文内容也应该占满可用空间，而不是遇到逗号就提前换行。";
      textarea.value = punctuated;
      const punctuatedLines = lineCount();
      textarea.value = punctuated.replace(/[，。]/g, "字");
      const unpunctuatedLines = lineCount();
      textarea.value = "https://example.com/a/very/long/path/that/must/wrap/without/horizontal/overflow";
      const urlLines = lineCount();
      const urlOverflow = textarea.scrollWidth > textarea.clientWidth;
      textarea.remove();
      return { punctuatedLines, unpunctuatedLines, urlLines, urlOverflow };
    });
    assert.equal(composerLines.punctuatedLines, composerLines.unpunctuatedLines,
      `punctuated CJK prose must wrap across the full composer width without premature clause breaks: ${JSON.stringify(composerLines)}`);
    assert.ok(composerLines.urlLines > 1 && !composerLines.urlOverflow,
      `long URLs still wrap inside the composer width: ${JSON.stringify(composerLines)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar scrollbars reveal before the resize handle and workbench hover starts before the native track", async t => {
  const withScrollbars = await connectOrLaunchBrowser({ shared: false, ignoreDefaultArgs: ["--hide-scrollbars"] });
  t.after(() => withScrollbars.close());
  const { context, page, errors } = await openApp(async () => false, "en", "reduce", withScrollbars);
  try {
    await page.locator('.run-item[data-run-id="a"]').click();
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await page.addStyleTag({ content: `
      .projects-list-view, .runs-list-view, .chat-messages-stream { min-height: 2000px; }
    ` });
    for (const selector of [".projects-list", ".runs-list", ".initial-query-scroll"]) {
      const workbench = selector === ".initial-query-scroll";
      const scroller = page.locator(selector);
      const { left, right, y, width, gutter, thumbWidth, capRadius } = await scroller.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const gutter = el.offsetWidth - el.clientWidth - el.clientLeft;
        const thumb = getComputedStyle(el, "::-webkit-scrollbar-thumb");
        return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2, width: el.clientWidth, gutter,
          thumbWidth: gutter - parseFloat(thumb.borderLeftWidth) - parseFloat(thumb.borderRightWidth),
          capRadius: Math.min(gutter / 2, parseFloat(thumb.borderTopLeftRadius)) - parseFloat(thumb.borderTopWidth) };
      });
      assert.equal(thumbWidth, workbench ? 6 : 4, `${selector} visible thumb width`);
      if (!workbench) assert.equal(capRadius, thumbWidth / 2, `${selector} retains rounded ends inside the transparent border`);
      const paint = () => scroller.evaluate(el => getComputedStyle(el).getPropertyValue("--edge-scrollbar-color"));
      const hidden = "rgba(0, 0, 0, 0)";
      await page.mouse.move(left + gutter / 2, y);
      assert.equal(await paint(), hidden, `${selector} left edge`);
      await page.mouse.move(right - 30, y);
      assert.equal(await paint(), hidden, `${selector} content`);
      // Check the actual track, not just the scroller's inherited CSS variable.
      const track = async () => {
        const box = await scroller.boundingBox();
        return page.screenshot({ clip: { x: right - gutter, y: box.y, width: gutter, height: box.height } });
      };
      const beforeHover = await track();
      await page.mouse.move(right - 20, y);
      if (workbench) {
        assert.equal(await paint(), hidden, "workbench reveal stays in the right margin");
        const box = await scroller.boundingBox();
        // Reproduce a stale transparent scrollbar color in both the web client and WKWebView.
        await scroller.evaluate(el => el.style.setProperty("--edge-scrollbar-color", "transparent"));
        for (const macOS of [false, true]) {
          await page.locator(".app-shell").evaluate((el, mac) => el.classList.toggle("is-tauri-macos", mac), macOS);
          for (const offset of [12, box.height / 2, box.height - 12]) {
            await page.mouse.move(right - gutter / 2, box.y + offset);
            const label = `${macOS ? "macOS" : "web"} track at y=${offset}`;
            assert.ok(!beforeHover.equals(await track()), `${label} reveals the thumb on direct entry`);
            await page.mouse.move(right - 30, box.y + offset);
            assert.ok(beforeHover.equals(await track()), `${label} hides on exit`);
          }
        }
        await scroller.evaluate(el => el.style.removeProperty("--edge-scrollbar-color"));
        // WKWebView may consume pointer movement on the native track itself.
        await page.mouse.move(right - gutter - 6, y);
        assert.ok(!beforeHover.equals(await track()), "approaching the workbench edge paints the thumb without clicking");
        await page.mouse.move(right - 30, y);
        assert.ok(beforeHover.equals(await track()), "moving back into the conversation hides the thumb");
        // The overlay scrollbar can pass pointer events through to a descendant.
        await scroller.locator(".chat-messages-stream").dispatchEvent("pointermove", {
          pointerType: "mouse", clientX: right - gutter / 2, clientY: y,
        });
        assert.ok(!beforeHover.equals(await track()), "a child target over the track still reveals the thumb");
        // The title bar, floating composer or another overlay may receive all the
        // events along the right edge, without any move reaching the scroller.
        const pane = await page.locator(".workbench").boundingBox();
        await page.evaluate(({ right, top, height }) => {
          const overlay = document.createElement("div");
          overlay.id = "edge-overlay";
          Object.assign(overlay.style, { position: "fixed", zIndex: "9999", left: `${right - 32}px`,
            top: `${top}px`, width: "32px", height: `${height}px` });
          overlay.onpointermove = event => event.stopPropagation();
          document.body.append(overlay);
        }, { right, top: pane.y, height: pane.height });
        for (const offset of [2, pane.height / 2, pane.height - 2]) {
          await page.mouse.move(right - 4, pane.y + offset);
          assert.ok(!beforeHover.equals(await track()), `the edge reveals under an overlay at y=${offset}`);
          await page.mouse.move(right - 30, pane.y + offset);
          assert.ok(beforeHover.equals(await track()), `leaving the edge under an overlay hides at y=${offset}`);
        }
        await page.locator("#edge-overlay").evaluate(el => el.remove());
      } else {
        assert.notEqual(await paint(), hidden, `${selector} reveals over the right edge of a card`);
        assert.ok(!beforeHover.equals(await track()), `${selector} paints the thumb before any click`);
        const handle = await page.locator(".sidebar-resizer").boundingBox();
        assert.ok(handle.x >= right + 2, `${selector} leaves space between the track and resizer`);
      }
      await page.mouse.move(right - gutter / 2, y);
      assert.notEqual(await paint(), hidden, `${selector} empty track`);
      assert.equal(await scroller.evaluate(el => el.clientWidth), width, `${selector} keeps its width`);
      // WKWebView can retain the hidden color even after the hover attribute changes.
      await scroller.evaluate(el => el.style.setProperty("--edge-scrollbar-color", "transparent"));
      assert.ok(!beforeHover.equals(await track()), `${selector} paints even with a stale transparent color`);
      await scroller.evaluate(el => el.style.removeProperty("--edge-scrollbar-color"));
      await page.mouse.move(right - 30, y);
      assert.equal(await paint(), hidden, `${selector} leaves the reveal area`);
      assert.ok(beforeHover.equals(await track()), `${selector} hides when returning to content`);
      if (workbench) {
        const { top, center } = await scroller.evaluate(el => ({
          top: el.scrollTop,
          center: el.getBoundingClientRect().top + (el.scrollTop + el.clientHeight / 2) * el.clientHeight / el.scrollHeight,
        }));
        await page.mouse.move(right - gutter / 2, center);
        await page.mouse.down();
        await page.mouse.move(right - gutter / 2, center + (center > y ? -60 : 60), { steps: 5 });
        await page.mouse.up();
        await expect.poll(() => scroller.evaluate(el => el.scrollTop), { message: "the revealed thumb supports native dragging" })
          .not.toBe(top);
      } else {
        await page.mouse.move(right - gutter / 2, (await scroller.boundingBox()).y + 12);
        assert.ok(!beforeHover.equals(await track()), `${selector} reveals again over the thumb`);
        // Simulate WebKit retaining the last inherited color when leaving the native thumb.
        await scroller.evaluate(el => el.style.setProperty("--edge-scrollbar-color", "var(--scrollbar-thumb)"));
        await page.mouse.move(right + 4, y);
        assert.ok(beforeHover.equals(await track()), `${selector} hides at the resize handle even with a stale color`);
        await scroller.evaluate(el => el.style.removeProperty("--edge-scrollbar-color"));
      }
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("dragging across the sidebar does not select its text", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const project = page.getByRole("button", { name: "Sidebar /mock/sidebar", exact: true });
    const run = page.locator('.run-item[data-run-id="a"]');
    assert.equal(await project.evaluate(element => getComputedStyle(element).userSelect), "none");
    assert.equal(await run.evaluate(element => getComputedStyle(element).userSelect), "none");
    const start = await project.boundingBox();
    const end = await run.boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar cards match the workbench corners and sent bubbles match the conversation input", { timeout: 30_000 }, async () => {
  const { context, page } = await openApp(async () => false);
  try {
    const conversation = page.locator('.run-item[data-run-id="a"]');
    await conversation.click();
    const radius = locator => locator.evaluate(element => getComputedStyle(element).borderRadius);
    const composer = page.locator(".pane-bottom-chat .prompt-box-container");
    const bubble = page.locator(".chat-bubble-user").filter({ hasText: "Prompt a" });
    assert.equal(await radius(bubble), await radius(composer), "sent message bubble matches the input");
    for (const text of [bubble, composer.locator(".prompt-box-textarea")]) {
      assert.deepEqual(await text.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.fontSize, style.lineHeight, style.fontWeight];
      }), ["14px", "22px", "500"]);
    }
    assert.equal(await bubble.evaluate(el => el.offsetHeight), 46, "single-line messages retain the sidebar logo alignment");
    const main = page.locator(".app-shell > .main");
    const corner = await main.evaluate(el => getComputedStyle(el).borderTopLeftRadius);
    await expect(main).toHaveCSS("border-radius", `${corner} 0px 0px ${corner}`);
    await expect(main).not.toHaveCSS("box-shadow", "none");
    const footerSpacing = await page.locator(".sidebar").evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const footer = element.querySelector(".sidebar-bottom").getBoundingClientRect();
      return [bounds.bottom - footer.bottom, bounds.bottom - footer.top];
    });
    assert.deepEqual(footerSpacing, [6, 47], "the 47px footer leaves 6px below Settings");
    await expect(page.locator(".sidebar-bottom-btn")).toHaveCSS("height", "35px");
    await expect(page.locator(".sidebar-bottom-btn")).toHaveCSS("font-size", "13px");
    await expect(page.locator(".sidebar-theme-btn")).toHaveCSS("height", "26px");
    const other = page.locator('.run-item[data-run-id="b"]');
    for (const card of [page.locator(".project-workspace-item").first(), conversation, other]) {
      assert.deepEqual(await card.evaluate(el => {
        const style = getComputedStyle(el);
        return [el.getBoundingClientRect().height, style.paddingTop, style.paddingBottom];
      }), [31, "4px", "4px"], "workspace and conversation cards share the same height and vertical padding");
    }
    await conversation.hover();
    await expect(conversation.locator(".run-title-text")).toHaveCSS("color", "rgb(44, 44, 44)");
    await expect(other.locator(".run-title-text")).toHaveCSS("color", "rgb(64, 64, 64)");
    await other.hover();
    await expect(page.locator(".sidebar-bottom-btn")).toHaveCSS("font-weight", "500");
    for (const heading of [".projects-label", ".runs-label"]) {
      const title = page.locator(`${heading} .sidebar-section-title`);
      await expect(title).toHaveCSS("font-size", "14px");
      await expect(title).toHaveCSS("font-weight", "500");
    }
    const headingGaps = await page.locator(".sidebar").evaluate(sidebar => {
      const rect = selector => sidebar.querySelector(selector).getBoundingClientRect();
      return [rect(".project-workspace-item").top - rect(".projects-label .sidebar-section-title").bottom,
        rect(".runs-list").top - rect(".runs-label .sidebar-section-title").bottom];
    });
    assert.deepEqual(headingGaps, [8, 8], "Workspace and Conversation have the same gap below their labels");
    await expect(page.locator(".sidebar-add-btn svg[width='17'][height='17']")).toHaveCount(2);
    const iconMetrics = svg => {
      const stroke = parseFloat(getComputedStyle(svg.firstElementChild).strokeWidth);
      // getBBox includes the drawing's scale but excludes its round caps.
      const width = svg.getBBox().width * svg.clientWidth / svg.viewBox.baseVal.width + stroke;
      return { width: Number(width.toFixed(1)), stroke };
    };
    assert.deepEqual(await page.locator(".projects-label .sidebar-add-btn svg").evaluate(iconMetrics),
      { width: 11.9, stroke: 1.4 }, "the plus fits the 17px slot");
    assert.deepEqual(await composer.locator(".prompt-box-send-btn .lucide-arrow-up").evaluate(iconMetrics),
      { width: 11.9, stroke: 1.4 }, "the send arrow matches the plus stroke without scaling up");
    const add = await page.locator(".projects-label .sidebar-add-btn").boundingBox();
    const workspace = await page.locator(".project-workspace-item").first().boundingBox();
    assert.ok(add.y + add.height <= workspace.y, "Add does not overlap the first workspace");
    await expect(page.locator(".project-workspace-item.active .proj-name-row strong")).toHaveCSS("font-weight", "450");
    await expect(conversation.locator(".run-title-text")).toHaveCSS("font-weight", "450");
    await expect(other.locator(".run-title-text")).toHaveCSS("font-weight", "450");
    await expect(conversation.locator(".run-title-text")).toHaveCSS("color", "rgb(44, 44, 44)");
    await expect(other.locator(".run-title-text")).toHaveCSS("color", "rgb(44, 44, 44)");
    for (const [card, background] of [
      [page.locator(".sidebar .project-workspace-item.active"), "rgb(242, 242, 242)"],
      [conversation, "rgb(242, 242, 242)"],
      [other, "rgb(246, 246, 246)"],
    ]) {
      assert.equal(await radius(card), corner);
      const colors = await card.evaluate(async element => {
        await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
        const style = getComputedStyle(element);
        return [style.backgroundColor, style.borderColor, style.boxShadow];
      });
      assert.deepEqual(colors, [background, "rgba(0, 0, 0, 0)", "none"],
        "hovered and selected card backgrounds stay neutral without borders or shadows");
    }
  } finally { await context.close(); }
});

test("slight movement during a sidebar click still opens the card", { timeout: 30_000 }, async () => {
  const { context, page, calls } = await openApp(async () => false);
  try {
    const card = page.locator('.run-item[data-run-id="a"]');
    await card.hover();
    const { x, y, width, height } = await card.boundingBox();
    await page.mouse.down();
    await page.mouse.move(x + width / 2, y + height / 2 + 2);
    assert.equal(await page.locator('.runs-list[data-dragging="true"]').count(), 0);
    await page.mouse.up();
    await page.locator('.run-item[data-run-id="a"].chosen:not(.is-loading)').waitFor();
    assert.equal(calls.filter(call => call.command === "snapshot" && call.body.runId === "a").length, 1);
  } finally { await context.close(); }
});

test("sidebar cards and menus support keyboard navigation without opening conversations", { timeout: 30_000 }, async () => {
  const { context, page, calls, errors } = await openApp(async () => false);
  try {
    const project = page.getByRole("button", { name: "Sidebar /mock/sidebar", exact: true });
    await project.focus();
    assert.equal(await project.getAttribute("aria-current"), "true");
    assert.equal(await project.getAttribute("aria-label"), `Sidebar\n${repository}`);
    await project.hover();
    assert.equal(await page.locator(".sidebar [title], .sidebar [role='tooltip']").count(), 0,
      "sidebar labels remain accessible without hover tooltips");
    await page.keyboard.press("Shift+F10");
    assert.equal(await project.getAttribute("aria-expanded"), "true");
    const path = page.getByRole("menuitem", { name: "Copy repository path", exact: true });
    assert.equal(await path.evaluate(item => item === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [repository]);
    assert.equal(await project.evaluate(item => item === document.activeElement), true);
    assert.equal(await project.getAttribute("aria-expanded"), "false");

    const run = page.locator('.run-item[data-run-id="a"]');
    await run.focus();
    assert.equal(await run.getAttribute("title"), null);
    assert.ok((await run.innerText()).trim(), "the full conversation label supplies the accessible name");
    await page.keyboard.press("ContextMenu");
    const items = page.getByRole("menuitem");
    const focused = () => items.evaluateAll(elements => elements.findIndex(item => item === document.activeElement));
    assert.equal(await focused(), 0);
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), (await items.count()) - 1);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), 0);
    await page.keyboard.press("End");
    assert.equal(await focused(), (await items.count()) - 1);
    await page.keyboard.press("Home");
    assert.equal(await focused(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.equal(await run.evaluate(item => item === document.activeElement), true);

    await page.keyboard.press("Shift+F10");
    await page.keyboard.press("Tab");
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.equal(await page.locator('.run-item[data-run-id="b"]').evaluate(item => item === document.activeElement), true);
    await page.keyboard.press("Shift+F10");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await run.evaluate(item => item === document.activeElement), true);
    await page.keyboard.press("Shift+F10");
    await page.locator(".runs-list").evaluate(list => {
      list.style.maxHeight = "40px";
      list.scrollTop = list.scrollHeight;
    });
    await page.getByRole("menu").waitFor({ state: "detached" });
    assert.equal(calls.some(call => call.command === "history" || call.command === "load_run"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar menus and submenus survive unrelated streaming auto-scroll", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    // A sibling pane grows and pins to the bottom just like streamed output.
    // Use real browser scroll events, not a synthetic event or a timer delay.
    await page.evaluate(() => {
      const pane = document.createElement("div");
      pane.id = "streaming-scroll-fixture";
      pane.style.cssText = "position:fixed;right:0;bottom:0;width:300px;height:80px;overflow:auto";
      document.body.append(pane);
      window.streamScrolls = 0;
      pane.addEventListener("scroll", () => window.streamScrolls++);
    });
    const stream = () => page.evaluate(async () => {
      const pane = document.getElementById("streaming-scroll-fixture");
      const before = window.streamScrolls;
      for (let chunk = 0; chunk < 8; chunk++) {
        const row = document.createElement("p");
        row.textContent = "Streaming rich text output";
        row.style.height = "40px";
        pane.append(row);
        pane.scrollTop = pane.scrollHeight;
        await new Promise(requestAnimationFrame);
      }
      await new Promise(requestAnimationFrame);
      return window.streamScrolls - before;
    });

    await page.locator(".project-workspace-item").click({ button: "right" });
    assert.ok(await stream() > 0);
    assert.equal(await page.getByRole("menu").count(), 1);
    await page.getByRole("menuitem", { name: "Copy repository path", exact: true }).click();
    await page.waitForFunction(() => window.copiedTexts.includes("/mock/sidebar"));

    const run = page.locator('.run-item[data-run-id="a"]');
    await run.click({ button: "right" });
    const pin = page.getByRole("menuitem", { name: "Pin conversation", exact: true });
    await pin.focus();
    await page.keyboard.press("ArrowRight");
    const submenu = page.getByRole("menu", { name: "Pin color", exact: true });
    await submenu.waitFor();
    assert.ok(await stream() > 0);
    assert.equal(await page.getByRole("menu").count(), 2);
    assert.equal(await submenu.evaluate(menu => menu.contains(document.activeElement)), true);
    await submenu.getByRole("menuitem", { name: "Coral", exact: true }).click();
    await page.locator('.run-item[data-run-id="a"] .run-pin-dot[data-pin-color="coral"]').waitFor();
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [language, reducedMotion] of [["en", "no-preference"], ["zh-CN", "reduce"]]) {
  test(`sidebar menus fit measured content and dismiss on layout changes (${language}, ${reducedMotion})`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await openApp(async () => false, language, reducedMotion);
    try {
      for (const selector of [".project-workspace-item", '.run-item[data-run-id="b"]']) {
        await page.locator(selector).evaluate(card => card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 1279, clientY: 719 })));
        const menu = page.getByRole("menu");
        // Text scaling may change the menu after its first measurement.
        await page.addStyleTag({ content: ".keyboard-context-menu .context-menu-item { font-size: 22px; }" });
        await page.waitForFunction(() => {
          const box = document.querySelector(".keyboard-context-menu")?.getBoundingClientRect();
          return box && box.left >= 7 && box.top >= 7 && box.right <= innerWidth - 7 && box.bottom <= innerHeight - 7;
        });
        await menu.evaluate(element => Promise.allSettled(element.getAnimations().map(animation => animation.finished)));
        const box = await menu.boundingBox();
        assert.ok(box.x >= 7 && box.y >= 7 && box.x + box.width <= 1273 && box.y + box.height <= 713, JSON.stringify(box));
        await page.keyboard.press("Escape");
      }
      await page.locator('.run-item[data-run-id="b"]').click({ button: "right" });
      await page.setViewportSize({ width: 360, height: 300 });
      await page.getByRole("menu").waitFor({ state: "detached" });
      await page.locator(".sidebar-expand").click();
      await page.locator(".project-workspace-item").evaluate(card => card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 359, clientY: 299 })));
      await page.waitForFunction(() => {
        const box = document.querySelector(".keyboard-context-menu")?.getBoundingClientRect();
        return box && box.left >= 7 && box.top >= 7 && box.right <= 353 && box.bottom <= 293;
      });
      // The edge dismisses the menu without becoming a focus target.
      const edge = page.locator(".sidebar-resizer");
      await edge.click({ position: { x: 4, y: 12 } });
      assert.equal(await page.getByRole("menu").count(), 0);
      await expect(edge).not.toBeFocused();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("collapsed sidebar handle previews, reverses and commits a drag", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false, "en");
  try {
    const edge = page.locator(".sidebar-resizer");
    const handle = page.locator(".sidebar-expand");
    const sidebar = page.locator(".sidebar");
    await edge.dragTo(page.locator(".app-shell"), { targetPosition: { x: 0, y: 200 } });
    await expect(sidebar).toHaveCSS("width", "0px");
    const { x, y } = await handle.boundingBox();
    await page.mouse.move(x + 8, y + 40);
    await page.mouse.down();
    await page.mouse.move(x + 158, y + 40);
    await expect(sidebar).toHaveCSS("width", "150px");
    await page.mouse.move(x + 28, y + 40);
    await page.mouse.up();
    await expect(sidebar).toHaveCSS("width", "0px");
    await handle.hover({ position: { x: 8, y: 40 } });
    await page.mouse.down();
    await page.mouse.move(x + 258, y + 40);
    await page.mouse.up();
    await expect(edge).toBeVisible();
    await expect(sidebar).toHaveCSS("width", "250px");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("collapsed sidebar lists leave the tab order and the edge never takes focus", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const input = page.locator(".landing-composer textarea");
    await input.fill("Keep this draft");
    const edge = page.getByRole("separator", { name: "Resize sidebar" });
    await edge.dragTo(page.locator(".app-shell"), { targetPosition: { x: 0, y: 200 } });
    const expand = page.getByRole("button", { name: "Expand sidebar" });
    await expect(expand).toBeVisible();
    await expect(input).toBeFocused();
    assert.equal(await page.locator(".sidebar-content").evaluate(el => el.inert), true);
    const barSize = () => expand.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return [style.width, style.height];
    });
    assert.deepEqual(await barSize(), ["8px", "58px"], "closing alone does not enlarge the handle");
    await expand.hover({ position: { x: 25, y: 8 } });
    await expect.poll(barSize).toEqual(["10px", "66px"]);
    assert.equal(await page.locator(".sidebar [title], .sidebar [role='tooltip']").count(), 0);
    await page.mouse.move(80, 360);
    await expect.poll(barSize, { intervals: [30], timeout: 400 }).toEqual(["8px", "58px"]);
    await expand.click();
    await expect(input).toBeFocused();
    await expect(edge).not.toBeFocused();
    await page.locator(".project-workspace-item").waitFor({ state: "visible" });
    assert.equal(await page.locator(".sidebar-content").evaluate(el => el.inert), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("theme motion crossfades the canvas and lets the latest toggle win", async () => {
  const { context, page } = await openApp(async () => false, "en", "no-preference");
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  try {
    // Put the second conversation title under the fade before capturing the old theme.
    await page.setViewportSize({ width: 1280, height: 282 });
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".runs-list-slot"), "::after").opacity === "1");
    const toggle = page.locator(".sidebar-theme-btn");
    const { layers, fade } = await toggle.evaluate(async button => {
      const start = document.startViewTransition.bind(document);
      let transition;
      document.startViewTransition = update => transition = start(update);
      button.click();
      await transition.ready;
      const layers = document.getAnimations().map(animation => animation.effect.pseudoElement);
      const edge = getComputedStyle(document.querySelector(".runs-list-slot"), "::after");
      const canvas = getComputedStyle(button.closest(".sidebar")).backgroundColor;
      const fade = [edge.opacity, edge.backdropFilter, edge.backgroundImage.includes(canvas)];
      button.click();
      await transition.finished;
      return { layers, fade };
    });
    assert.ok(layers.includes("::view-transition-new(root)"));
    assert.ok(layers.includes("::view-transition-new(theme-icon)"));
    assert.deepEqual(fade, ["1", "none", true], "the new theme paints the fade without sampling the backdrop");
    await expect(toggle).toHaveAccessibleName("Switch to dark mode");
    await expect(page.locator("html")).not.toHaveClass(/theme-transition|dark/);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const instant = await toggle.evaluate(button => {
      button.click();
      return document.documentElement.matches(".dark:not(.theme-transition)");
    });
    assert.equal(instant, true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("sidebar fades conversations above Settings only while more remain below", async () => {
  const { context, page } = await openApp(async () => false);
  try {
    const list = page.locator(".runs-list");
    const fade = () => page.locator(".runs-list-slot").evaluate(el => {
      const style = getComputedStyle(el, "::after");
      return [style.opacity, style.pointerEvents];
    });
    await expect(page.locator(".sidebar-bottom")).toHaveCSS("border-top-width", "0px");
    await expect.poll(fade).toEqual(["0", "none"]);
    // Leave less than the 10px drag shadow gutter below the viewport.
    await page.setViewportSize({ width: 1280, height: 282 });
    await expect.poll(fade).toEqual(["1", "none"]);
    const edge = await page.locator(".runs-list-slot").evaluate(el => {
      const style = getComputedStyle(el, "::after");
      return [style.height, style.backgroundImage.includes("to top"), style.maskImage, style.backdropFilter];
    });
    assert.deepEqual(edge, ["20px", true, "none", "none"], "a single gradient fades the bottom 20px");
    const { x, y, width } = await list.locator(".run-item").first().boundingBox();
    await page.mouse.move(x + width / 2, y + 12);
    await page.mouse.down();
    await page.mouse.move(x + width / 2, y + 6);
    await expect(list).toHaveClass(/is-dragging/);
    await expect.poll(fade).toEqual(["1", "none"]);
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect.poll(fade).toEqual(["0", "none"]);
    await list.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(fade).toEqual(["1", "none"]);
    await page.mouse.up();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect.poll(fade).toEqual(["0", "none"]);
  } finally { await context.close(); }
});

test("sidebar theme switch aligns with Add and restores a readable dark canvas on reload", async () => {
  const { context, page } = await openApp(async () => false);
  try {
    const toggle = page.locator(".sidebar-theme-btn");
    await expect(toggle).toHaveAccessibleName("Switch to dark mode");
    await expect(toggle).toHaveAccessibleDescription("Currently following system");
    const centers = await page.locator(".sidebar-add-btn svg, .sidebar-theme-btn svg").evaluateAll(icons => icons.map(icon => {
      const { left, width } = icon.getBoundingClientRect();
      return left + width / 2;
    }));
    assert.equal(centers.length, 3);
    assert.ok(Math.max(...centers) - Math.min(...centers) < 0.5);
    const canvas = page.locator(".app-shell");
    const light = await canvas.evaluate(el => getComputedStyle(el).backgroundColor);
    const gridColors = selector => page.locator(selector).evaluate(el => {
      const style = getComputedStyle(el);
      return [...new Set(["--grid-coral", "--grid-blue", "--grid-yellow"].map(name => style.getPropertyValue(name)))];
    });
    assert.equal((await gridColors(".landing-page-grid")).length, 3);
    await toggle.press("Enter");
    await expect(toggle).toHaveAccessibleName("Switch to light mode");
    await expect(toggle).toHaveAccessibleDescription("");
    const { background, contrast } = await canvas.evaluate(el => {
      const style = getComputedStyle(el);
      const luminance = rgb => rgb.match(/\d+/g).reduce((total, value, i) => {
        const c = Number(value) / 255;
        return total + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
      return { background: style.backgroundColor, contrast: (luminance(style.color) + 0.05) / (luminance(style.backgroundColor) + 0.05) };
    });
    assert.notEqual(background, "rgb(0, 0, 0)");
    assert.ok(contrast >= 7, `dark text contrast: ${contrast}`);
    await page.reload();
    await expect(toggle).toHaveAccessibleName("Switch to light mode");
    await expect(canvas).toHaveCSS("background-color", background);
    const lines = await gridColors(".landing-page-grid");
    assert.equal(lines.length, 1);
    await page.locator(".sidebar-bottom-btn").click();
    await expect(page.getByRole("radio", { name: /Light gray grid/ })).toBeChecked();
    assert.deepEqual(await gridColors(".settings-background-preview-grid"), lines);
    await page.keyboard.press("Escape");
    await toggle.click();
    await expect(canvas).toHaveCSS("background-color", light);
    assert.equal((await gridColors(".landing-page-grid")).length, 3);
  } finally { await context.close(); }
});

test("the Chinese sidebar localizes navigation labels and project actions", { timeout: 30_000 }, async () => {
  const { context, page } = await openApp(async () => false, "zh-CN");
  try {
    const header = page.locator(".projects-label");
    await header.getByText("工作区", { exact: true }).waitFor();
    await page.locator(".runs-label").getByText("对话", { exact: true }).waitFor();
    await expect(page.locator(".sidebar-bottom").getByRole("button", { name: "设置", exact: true })).toHaveText("设置");
    await expect(page.locator(".sidebar-theme-btn")).toHaveAccessibleName("切换到深色模式");
    await header.getByRole("button", { name: "收起项目列表", exact: true }).press("Enter");
    await header.getByRole("button", { name: "展开项目列表", exact: true }).press("Enter");
    await header.locator(".sidebar-section-main").hover();
    await header.getByRole("button", { name: "查看已归档项目", exact: true }).click();
    await page.getByText("暂无已归档项目", { exact: true }).waitFor();
    await header.getByRole("button", { name: "返回项目列表", exact: true }).click();
    await page.locator(".project-workspace-item").click({ button: "right" });
    await page.getByRole("menuitem", { name: "归档项目", exact: true }).waitFor();
    await page.getByRole("menuitem", { name: "从项目列表移除", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "移除项目", exact: true }).waitFor();
  } finally { await context.close(); }
});

test("the Workspace chevron animates only the workspace list", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const workspace = page.getByRole("button", { name: `Sidebar ${repository}`, exact: true });
    const conversation = page.getByRole("button", { name: "Old summary a", exact: true });
    const collapse = page.getByRole("button", { name: "Collapse workspace list" });
    const expand = page.getByRole("button", { name: "Expand workspace list" });
    const archive = page.getByRole("button", { name: "View archived workspaces" });
    const track = page.locator(".projects-list-disclosure");
    await expect(page.locator(".sidebar-section-title")).toHaveText(["Workspace", "Conversation"]);
    await expect(page.locator(".sidebar-bottom-btn")).toHaveAccessibleName("Settings");
    const sampleHeight = () => track.evaluate(async el => {
      const initial = el.getBoundingClientRect().height;
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return [initial, el.getBoundingClientRect().height];
    });
    await workspace.waitFor();
    const headingGap = () => page.locator(".runs-label").evaluate(async heading => {
      await Promise.all(heading.getAnimations().map(animation => animation.finished));
      return heading.getBoundingClientRect().top - heading.previousElementSibling.getBoundingClientRect().bottom;
    });
    const openHeight = (await track.boundingBox()).height;
    assert.equal(await headingGap(), 12);
    await collapse.press("Enter");
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    assert.equal(await archive.count(), 0);
    const [closing, closed] = await sampleHeight();
    assert.ok(closing > 0 && closed === 0, "the list animates down to zero height");
    await workspace.waitFor({ state: "hidden" });
    assert.equal(await headingGap(), 4);
    assert.equal(await conversation.isVisible(), true);
    await expand.press("Space");
    const [opening, opened] = await sampleHeight();
    assert.ok(opening < openHeight && Math.abs(opened - openHeight) < 1, "the list animates back to its original height");
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    assert.equal(await workspace.getAttribute("aria-current"), "true");
    assert.equal(await headingGap(), 12);

    await archive.click();
    await page.getByText("No archived workspaces", { exact: true }).waitFor();
    assert.equal(await conversation.isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Conversation actions exclude Add from hover and hide Archive and Search when folded", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const header = page.locator(".runs-label");
    const workspace = page.getByRole("button", { name: `Sidebar ${repository}`, exact: true });
    const conversation = page.getByRole("button", { name: "Old summary a", exact: true });
    const collapse = page.getByRole("button", { name: "Collapse conversation list" });
    const expand = page.getByRole("button", { name: "Expand conversation list" });
    const opacity = button => button.evaluate(el => getComputedStyle(el.parentElement).opacity);
    await workspace.hover();
    assert.equal(await opacity(collapse), "0");
    await header.hover({ position: { x: 2, y: 2 } });
    assert.equal(await opacity(collapse), "1", "the header padding also reveals the actions");
    const search = page.getByRole("button", { name: /Search workspace conversations/ });
    await search.hover();
    assert.equal(await opacity(search), "1", "the revealed search button stays visible under the pointer");
    const add = page.getByRole("button", { name: "New conversation", exact: true });
    await add.hover();
    assert.equal(await opacity(collapse), "0", "hovering the add button does not reveal the actions");
    const { width } = await header.boundingBox();
    await header.hover({ position: { x: Math.floor(width) - 2, y: 2 } });
    assert.equal(await opacity(collapse), "0", "the padding to the right of Add is also outside the hover target");
    await header.hover({ position: { x: 2, y: 2 } });
    await collapse.click();
    await workspace.hover();
    await workspace.focus();
    await conversation.waitFor({ state: "hidden" });
    const archive = page.getByRole("button", { name: "View archived conversations" });
    assert.equal(await archive.count(), 0);
    assert.equal(await search.count(), 0);
    assert.equal(await opacity(expand), "1", "expand stays visible without hover or focus");
    await add.hover();
    assert.equal(await opacity(expand), "1", "the add button does not hide expand");
    await expand.press("Space");
    await conversation.waitFor();
    assert.equal(await archive.count(), 1);
    assert.equal(await workspace.isVisible(), true);
    assert.equal(await opacity(collapse), "1", "keyboard focus reveals the actions");

    await archive.click();
    const back = page.getByRole("button", { name: "Back to conversations" });
    assert.equal(await back.getAttribute("aria-pressed"), "true");
    await back.click();
    assert.equal(await archive.getAttribute("aria-pressed"), "false");
    await add.hover();
    assert.equal(await opacity(archive), "0", "click focus does not keep the hover actions open");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("archived sidebar lists keep their own header actions visible without hover", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    const workspace = page.locator(".projects-label");
    const conversation = page.locator(".runs-label");
    const opacity = header => header.locator(".section-actions").evaluate(el => getComputedStyle(el).opacity);
    for (const [header, other, archiveLabel, backLabel] of [
      [workspace, conversation, "View archived workspaces", "Back to workspaces"],
      [conversation, workspace, "View archived conversations", "Back to conversations"],
    ]) {
      await header.locator(".sidebar-section-main").hover();
      await header.getByRole("button", { name: archiveLabel }).click();
      await page.mouse.move(650, 120);
      assert.equal(await opacity(header), "1", `${backLabel} and its neighboring actions stay visible`);
      assert.equal(await opacity(other), "0", "the other section remains hover-only");

      await header.getByRole("button", { name: backLabel }).click();
      await page.mouse.move(650, 120);
      assert.equal(await opacity(header), "0", "returning to the active list restores hover-only actions");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Conversation folds its cards without animating the empty space above Settings", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const track = page.locator(".runs-list-disclosure");
    const footer = page.locator(".sidebar-bottom");
    const openHeight = (await track.boundingBox()).height;
    const contentHeight = (await page.locator(".runs-list-view").boundingBox()).height;
    assert.ok(Math.abs(openHeight - contentHeight) < 1, "a short list excludes the spare sidebar height");
    const initialFooterTop = await footer.evaluate(el => el.offsetTop);
    await page.getByRole("button", { name: "Collapse conversation list" }).press("Enter");
    const [closing, closed] = await track.evaluate(async el => {
      const start = el.getBoundingClientRect().height;
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return [start, el.getBoundingClientRect().height];
    });
    assert.ok(closing > 0 && closed === 0, "the list animates down to zero height");
    assert.equal(await footer.evaluate(el => el.offsetTop), initialFooterTop);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const reducedMotion of ["no-preference"]) {
  test(`deleted conversations leave the sidebar (${reducedMotion})`, { timeout: 30_000 }, async () => {
    const deleted = new Set();
    const { context, page, errors } = await openApp(async (route, command, body) => {
      if (command === "delete_run") {
        deleted.add(body.runId);
        await route.fulfill({ json: { result: null } });
        return true;
      }
      if ((command === "snapshot" || command === "history") && deleted.has(body.runId)) {
        await route.fulfill(missingRun);
        return true;
      }
      return false;
    }, "en", reducedMotion);
    try {
      for (const id of ["a", "b"]) {
        await deleteHistory(page, id);
        await page.waitForFunction(id => {
          const index = JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_workspace_runs"));
          return !Object.values(index).flat().includes(id);
        }, id);
        await page.locator(`.run-item[data-run-id="${id}"]`).waitFor({ state: "detached" });
      }
      await page.locator(".run-placeholder").waitFor();
      assert.equal(await page.locator(".run-item").count(), 0);
      assert.deepEqual([...deleted], ["a", "b"]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("deleting an already missing conversation prunes its card, but genuine failures retain it", { timeout: 30_000 }, async () => {
  let failure = "Cannot delete a running execution";
  const { context, page, calls, errors } = await openApp(async (route, command) => {
    if (command !== "delete_run") return false;
    await route.fulfill(failure === missingRun ? missingRun : { status: failure === "Offline" ? 503 : 400, json: { error: failure } });
    return true;
  });
  try {
    for (const message of ["Cannot delete a running execution", "Offline", "Run not found"]) {
      failure = message;
      await deleteHistory(page, "a");
      await page.getByRole("alert").getByText(message, { exact: true }).waitFor();
      assert.equal(await page.locator('.run-item[data-run-id="a"]').count(), 1);
      assert.deepEqual(await page.evaluate(repository => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_workspace_runs"))[repository], repository), ["a", "b"]);
    }
    failure = missingRun;
    await deleteHistory(page, "a");
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "detached" });
    assert.equal(await page.locator('.run-item[data-run-id="b"]').count(), 1);
    assert.deepEqual(await page.evaluate(repository => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_workspace_runs"))[repository], repository), ["b"]);
    for (const key of ["pi_n_run_labels", "pi_n_run_modes"]) {
      assert.equal(await page.evaluate(key => Object.hasOwn(JSON.parse(localStorage.getItem(`pi-n-format-v1:/mock:${key}`)), "a"), key), false);
    }
    assert.deepEqual(calls.filter(call => call.command === "delete_run").map(call => call.body.runId), ["a", "a", "a", "a"]);
    await page.getByRole("alert").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a late snapshot cannot reopen a conversation deleted while it was loading", { timeout: 30_000 }, async () => {
  let releaseSnapshot;
  let snapshotRequested;
  const requested = new Promise(resolve => { snapshotRequested = resolve; });
  const release = new Promise(resolve => { releaseSnapshot = resolve; });
  const { context, page, errors } = await openApp(async (route, command, body) => {
    if (command === "snapshot" && body.runId === "a") {
      snapshotRequested();
      await release;
      await route.fulfill({ json: { result: snapshot("a", "Deleted late snapshot") } });
      return true;
    }
    if (command === "delete_run") {
      await route.fulfill({ json: { result: null } });
      return true;
    }
    return false;
  });
  try {
    await page.locator('.run-item[data-run-id="a"]').click();
    await requested;
    await deleteHistory(page, "a");
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "detached" });
    releaseSnapshot();
    await page.waitForTimeout(500);
    assert.equal(await page.getByText("Deleted late snapshot", { exact: true }).count(), 0);
    assert.equal(await page.locator('.run-item[data-run-id="b"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    releaseSnapshot();
    await context.close();
  }
});

test("an empty Compile draft has no Graph IR editor in the conversation footer", { timeout: 30_000 }, async () => {
  const draft = { ...snapshot("b", "Keep this goal"), planType: "graph" };
  const { context, page, errors } = await openApp(async (route, command, body) => {
    if (body.runId !== "b" || !["history", "snapshot"].includes(command)) return false;
    await route.fulfill({ json: { result: draft } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    await expect(page.locator(".conversation-pane")).toContainText(draft.originalGoal);
    await expect(page.getByTestId("collapse-cards-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit Graph IR" })).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("saving a Compile draft keeps node workspace choices without copying retired settings", { timeout: 30_000 }, async () => {
  const draft = { ...snapshot("b", "Compile draft"), planType: "graph", phase: "awaiting_approval",
    ...runFixture("b", 19, { approvalSequence: 17, allow: ["editGraph"], turnOutcome: { status: "awaiting_approval", sequence: 17 } }),
    events: [{ type: "created", sequence: 17, timestamp: 1 }],
    config: { ...config, isolatedWorkspacesEnabled: false },
    originalGoal: "Compile draft", graph: { nodes: [{ id: "worker", task: "Task", isolatedWorkspace: false }], edges: [] },
    nodes: { worker: { status: "waiting", revision: 1 } } };
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (body.runId !== "b" || !["history", "snapshot", "save_graph"].includes(command)) return false;
    await route.fulfill({ json: { result: draft } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    await page.getByRole("button", { name: "Edit Graph IR" }).click();
    assert.deepEqual(JSON.parse(await page.locator(".json-editor").inputValue()), draft.graph);
    await page.getByRole("button", { name: "Validate and apply" }).click();
    await page.locator(".json-editor").waitFor({ state: "detached" });
    const saved = calls.find(call => call.command === "save_graph").body;
    assert.equal(saved.runId, "b");
    assert.equal(saved.draftSequence, 17);
    assert.equal(saved.graph.nodes[0].isolatedWorkspace, false);
    assert.ok(!("originalGoal" in saved.graph) && !("originalGoal" in saved));
    assert.ok(!("strictWorkspaceIsolation" in saved.config) && !("isolateParallelNodes" in saved.config));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("deleting the current conversation returns home without opening the next one", { timeout: 30_000 }, async () => {
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command === "delete_run") { await route.fulfill({ json: { result: null } }); return true; }
    if (command !== "snapshot" || body.runId !== "a") return false;
    await route.fulfill({ json: { result: { ...snapshot("a", "Prompt a"), config: { ...config, model: "test/custom" } } } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="a"]').click();
    const model = page.getByTestId("composer-model-selector").locator(".prompt-box-model-trigger-name");
    await expect(model).toHaveText("custom");
    await deleteHistory(page, "a");
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "detached" });
    await expect(page.locator(".app-shell.landing-active")).toBeVisible();
    await expect(model).toHaveText("model");
    await expect(page.locator('.run-item[data-run-id="b"]')).toBeVisible();
    assert.equal(calls.some(call => call.command === "snapshot" && call.body.runId === "b"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const first of ["delete", "navigation error"]) {
  test(`deleting during a failed switch restores the Home model (${first} first)`, { timeout: 30_000 }, async () => {
    await checkDeleteDuringFailedSwitch(first);
  });
}

async function checkDeleteDuringFailedSwitch(first) {
  const deleting = Promise.withResolvers(), deleted = Promise.withResolvers();
  const opening = Promise.withResolvers(), failed = Promise.withResolvers();
  const { context, page, errors } = await openApp(async (route, command, body) => {
    if (command === "delete_run") {
      deleting.resolve();
      await deleted.promise;
      await route.fulfill({ json: { result: null } });
    } else if (command === "snapshot" && body.runId === "a") {
      await route.fulfill({ json: { result: { ...snapshot("a", "Prompt a"), config: { ...config, model: "test/custom" } } } });
    } else if (command === "snapshot" && body.runId === "b") {
      opening.resolve();
      await failed.promise;
      await route.fulfill({ status: 503, json: { error: "Offline" } });
    } else return false;
    return true;
  });
  try {
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    const model = page.getByTestId("composer-model-selector").locator(".prompt-box-model-trigger-name");
    await card("a").click();
    await expect(model).toHaveText("custom");
    await deleteHistory(page, "a");
    await deleting.promise;
    await card("b").click();
    await opening.promise;
    const offline = page.getByRole("alert").getByText("Offline", { exact: true });
    if (first === "navigation error") {
      failed.resolve();
      await offline.waitFor();
    }
    deleted.resolve();
    await card("a").waitFor({ state: "detached" });
    failed.resolve();
    await expect(offline).toBeVisible();
    await expect(page.locator(".app-shell.landing-active")).toBeVisible();
    await expect(model).toHaveText("model");
    assert.deepEqual(errors, []);
  } finally { deleted.resolve(); failed.resolve(); await context.close(); }
}

test("deleting the retained conversation preserves the reader's pending selection", { timeout: 30_000 }, async () => {
  const release = Promise.withResolvers(), requested = Promise.withResolvers();
  const { context, page, calls } = await openApp(async (route, command, body) => {
    if (command === "delete_run") { await route.fulfill({ json: { result: null } }); return true; }
    if (command !== "snapshot" || body.runId !== "b") return false;
    requested.resolve();
    await release.promise;
    await route.fulfill({ json: { result: snapshot("b", "Selected conversation") } });
    return true;
  });
  try {
    const card = id => page.locator(`.run-item[data-run-id="${id}"]`);
    await card("a").click();
    await page.locator('[data-run-id="a"][aria-current="true"]').waitFor();
    await card("b").click(); await requested.promise;
    await deleteHistory(page, "a");
    await card("a").waitFor({ state: "detached" });
    release.resolve();
    await page.locator('[data-run-id="b"][aria-current="true"]').waitFor();
    assert.equal(calls.filter(call => call.command === "snapshot" && call.body.runId === "b").length, 1);
  } finally { release.resolve(); await context.close(); }
});

test("opening a confirmed missing conversation repairs the sidebar without hiding transient failures", { timeout: 30_000 }, async () => {
  let failure = "Offline";
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command !== "snapshot" || body.runId !== "a") return false;
    await route.fulfill(failure === missingRun ? missingRun : { status: 503, json: { error: failure } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="a"]').click();
    await page.getByRole("alert").getByText("Offline", { exact: true }).waitFor();
    assert.equal(await page.locator('.run-item[data-run-id="a"]').count(), 1);
    failure = missingRun;
    await page.locator('.run-item[data-run-id="a"]').click();
    await page.locator('.run-item[data-run-id="a"]').waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(repository => JSON.parse(localStorage.getItem("pi-n-format-v1:/mock:pi_n_workspace_runs"))[repository], repository), ["b"]);
    assert.equal(await page.locator('.run-item[data-run-id="b"]').count(), 1);
    assert.equal(calls.some(call => call.command === "delete_run"), false, "repairing a missing card never deletes another Run");
    await page.getByRole("alert").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("copy menu items remain legible while hovered", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    await page.locator('.run-item[data-run-id="a"]').click({ button: "right" });
    const menu = page.locator(".context-menu");
    await menu.evaluate(element => Promise.allSettled(element.getAnimations().map(animation => animation.finished)));

    for (const [label, icon] of [["Copy conversation ID", "hash"], ["Copy prompt", "copy"]]) {
      const item = page.getByRole("menuitem", { name: label, exact: true });
      await expect(item.locator(`svg.lucide-${icon}`)).toBeVisible();
      await page.mouse.move(1000, 650);
      await page.waitForTimeout(150);
      const bounds = await item.boundingBox();
      await page.evaluate(name => {
        const target = [...document.querySelectorAll(".context-menu-item")].find(element => element.textContent.trim() === name);
        const menu = target.closest(".context-menu");
        const values = color => color.match(/[\d.]+/g).map(Number);
        const luminance = rgb => {
          const [r, g, b] = rgb.map(value => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        window.hoverSamples = [];
        window.hoverCaptureDone = false;
        let started;
        const sample = now => {
          started ??= now;
          const style = getComputedStyle(target);
          if (target.matches(":hover")) {
            const foreground = values(style.color);
            const background = values(style.backgroundColor);
            const surface = values(getComputedStyle(menu).backgroundColor);
            const alpha = background[3] ?? 1;
            const combined = background.slice(0, 3).map((value, i) => value * alpha + surface[i] * (1 - alpha));
            const light = luminance(foreground), dark = luminance(combined);
            window.hoverSamples.push({ contrast: (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05),
              foreground: style.color, background: style.backgroundColor });
          }
          if (now - started < 300) requestAnimationFrame(sample);
          else window.hoverCaptureDone = true;
        };
        requestAnimationFrame(sample);
      }, label);
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.waitForFunction(() => window.hoverCaptureDone);
      const samples = await page.evaluate(() => window.hoverSamples);
      assert.ok(samples.length > 1, `${label} should remain hovered`);
      const lowContrast = samples.filter(sample => sample.contrast < 4.5);
      assert.equal(lowContrast.length, 0, `${label} loses contrast during hover: ${JSON.stringify(lowContrast.slice(0, 4))}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("copies the selected Run's complete current prompt without opening it", { timeout: 30_000 }, async () => {
  const prompt = `  第一行：完整提示词\n\n${"A long line with {braces} and 中文 ".repeat(20)}\nLast line  `;
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command !== "history" || body.runId !== "b") return false;
    await route.fulfill({ json: { result: snapshot("b", prompt) } });
    return true;
  });
  try {
    // Even at the bottom edge all three existing/new actions stay visible.
    await page.locator('.run-item[data-run-id="b"]').evaluate(card => card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 1275, clientY: 715 })));
    await page.locator(".context-menu").evaluate(menu => Promise.allSettled(menu.getAnimations().map(animation => animation.finished)));
    const bounds = await page.locator(".context-menu").boundingBox();
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1280 && bounds.y + bounds.height <= 720, JSON.stringify(bounds));
    assert.equal(await page.getByRole("menuitem", { name: "Delete this history entry", exact: true }).count(), 1);
    assert.equal(calls.filter(call => call.command === "history").length, 0, "opening a menu does not load histories");
    await page.getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [prompt]);
    assert.equal(await page.locator(".context-menu").count(), 0);
    assert.equal(await page.locator(".run-item.chosen").count(), 0, "copying does not open a conversation");
    assert.equal(calls.filter(call => call.command === "load_run").length, 0);
    assert.deepEqual(calls.filter(call => call.command === "history").map(call => call.body.runId), ["b"]);

    // Older clipboard implementations still support the writeText fallback.
    await page.evaluate(() => { delete navigator.clipboard.write; });
    await copyPrompt(page, "a");
    await page.waitForFunction(() => window.copiedTexts.length === 2);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [prompt, "Prompt a"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("copies the conversation ID without loading the Run", { timeout: 30_000 }, async () => {
  const { context, page, calls, errors } = await openApp(async () => false);
  try {
    await page.locator('.run-item[data-run-id="b"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy conversation ID", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["b"]);
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    assert.equal(calls.some(call => ["history", "snapshot", "load_run"].includes(call.command) && call.body?.runId === "b"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("failed or empty reads never copy cached titles, and clipboard failures are reported", { timeout: 30_000 }, async () => {
  let result = "failure";
  const { context, page, errors } = await openApp(async (route, command, body) => {
    if (command !== "history" || body.runId !== "a") return false;
    if (result === "failure") await route.fulfill({ status: 503, json: { error: "Offline" } });
    else if (result === "mismatch") await route.fulfill({ json: { result: snapshot("b", "Wrong Run") } });
    else await route.fulfill({ json: { result: snapshot("a", result === "empty" ? "" : "Fresh prompt") } });
    return true;
  });
  try {
    await copyPrompt(page, "a");
    await page.getByRole("alert").getByText("Could not load the conversation prompt. Please try again.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), []);
    await page.locator(".floating-error-close").click();
    await page.getByRole("alert").waitFor({ state: "detached" });

    result = "mismatch";
    await copyPrompt(page, "a");
    await page.getByRole("alert").getByText("Could not load the conversation prompt. Please try again.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), []);

    result = "empty";
    await copyPrompt(page, "a");
    await page.getByRole("alert").getByText("This conversation has no prompt to copy.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), []);

    result = "success";
    await page.evaluate(() => { window.rejectClipboard = true; });
    await copyPrompt(page, "a");
    await page.getByRole("alert").getByText("Could not copy the prompt. Please check clipboard permissions.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), []);
    await page.evaluate(() => { window.rejectClipboard = false; });
    await copyPrompt(page, "a");
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["Fresh prompt"]);
    await page.getByRole("alert").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a slow copy cannot overwrite a newer prompt selection", { timeout: 30_000 }, async () => {
  let releaseSlow, slow;
  const resetSlow = () => { slow = new Promise(resolve => { releaseSlow = resolve; }); };
  resetSlow();
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command !== "history" || body.runId !== "a") return false;
    await slow;
    await route.fulfill({ json: { result: snapshot("a", "Slow prompt") } });
    return true;
  });
  try {
    await copyPrompt(page, "a");
    while (!calls.some(call => call.command === "history" && call.body.runId === "a")) await page.waitForTimeout(10);
    assert.equal(await page.evaluate(() => window.clipboardWriteCalls), 1, "clipboard write starts before the backend responds");
    await copyPrompt(page, "b");
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    let response = page.waitForResponse(item => item.url().endsWith("/api/history") && item.request().postDataJSON().runId === "a");
    releaseSlow();
    await response;
    await page.waitForTimeout(50);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["Prompt b"]);

    resetSlow();
    await copyPrompt(page, "a");
    while (calls.filter(call => call.command === "history" && call.body.runId === "a").length < 2) await page.waitForTimeout(10);
    await page.locator('.run-item[data-run-id="b"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy conversation ID", exact: true }).click();
    response = page.waitForResponse(item => item.url().endsWith("/api/history") && item.request().postDataJSON().runId === "a");
    releaseSlow();
    await response;
    await page.waitForTimeout(50);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["Prompt b", "b"], "copying an ID cancels an older prompt copy");
    assert.deepEqual(errors, []);
  } finally { releaseSlow(); await context.close(); }
});

test("a rejected first message preserves home drafts edited in another window", async () => {
  let reject;
  const gate = new Promise(resolve => { reject = resolve; });
  const { context, page } = await openApp(async (route, command) => {
    if (command !== "start_direct") return false;
    await gate;
    await route.fulfill({ status: 400, json: { error: "First message rejected" } });
    return true;
  });
  const key = "pi_n_landing_goal_drafts";
  const drafts = () => page.evaluate(({ key, repository }) => ({
    [repository]: localStorage.getItem(`${key}:${repository}`), __unbound__: localStorage.getItem(`${key}:__unbound__`),
  }), { key, repository });
  const editElsewhere = text => page.evaluate(({ key, repository, text }) => {
    localStorage.setItem(`${key}:${repository}`, text);
    localStorage.setItem(`${key}:__unbound__`, "Another project");
  }, { key, repository, text });
  try {
    const composer = page.locator(".landing-screen textarea");
    await composer.fill("Old message");
    await editElsewhere("Newer draft");
    await composer.press("Enter");
    await page.locator('.run-item[data-run-id^="pending-"]').waitFor();
    assert.deepEqual(await drafts(), { [repository]: "Newer draft", __unbound__: "Another project" });
    await editElsewhere("Latest draft");
    reject();
    await page.getByText("First message rejected", { exact: false }).first().waitFor();
    assert.deepEqual(await drafts(), { [repository]: "Latest draft", __unbound__: "Another project" });
  } finally { reject(); await context.close(); }
});

test("a provisional conversation keeps its prompt when the durable ID arrives", { timeout: 30_000 }, async () => {
  let releasePlanning, requested = false;
  const gate = new Promise(resolve => { releasePlanning = resolve; });
  const prompt = "创建中的完整中文提示词";
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command !== "start_direct") return false;
    assert.equal(body.goal, prompt);
    requested = true;
    await gate;
    await route.fulfill({ json: { result: snapshot("new-run", prompt) } });
    return true;
  }, "zh-CN");
  try {
    await page.locator(".landing-screen textarea").fill(prompt);
    await page.locator(".landing-screen textarea").press("Enter");
    const pending = page.locator('.run-item[data-run-id^="pending-"]');
    await pending.waitFor();
    await pending.click({ button: "right" });
    assert.equal(await page.getByRole("menuitem", { name: "删除此条历史", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("menuitem", { name: "复制对话ID", exact: true }).isDisabled(), true);
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.getByRole("menuitem", { name: "复制提示词", exact: true }).evaluate(item => item === document.activeElement), true,
      "keyboard navigation skips actions that require a saved conversation");
    await page.getByRole("menuitem", { name: "复制提示词", exact: true }).click();
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [prompt]);
    assert.equal(calls.filter(call => call.command === "history").length, 0);

    await pending.click({ button: "right" });
    for (let i = 0; !requested && i < 500; i++) await page.waitForTimeout(10);
    assert.equal(requested, true, "Direct request should start before releasing");
    releasePlanning();
    await page.locator('.run-item[data-run-id="new-run"]').waitFor();
    await page.getByRole("menuitem", { name: "复制提示词", exact: true }).click();
    await page.waitForFunction(() => window.copiedTexts.length === 2);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [prompt, prompt]);
    assert.equal(calls.filter(call => call.command === "history").length, 0);
    assert.deepEqual(errors, []);
  } finally { releasePlanning(); await context.close(); }
});

test("/name renames sidebar conversation cards in main Graph and Serial dialogs, not node agent dialogs", { timeout: 30_000 }, async () => {
  const renamed = new Map();
  const buildSnapshot = (runId, goal) => ({
    ...empty,
    ...settledFixture(runId, 2),
    title: renamed.get(runId),
    config,
    ...(runId === "a" && { approved: true }),
    phase: "completed",
    planType: runId === "a" ? "graph" : "serial",
    originalGoal: goal,
    graph: {
      nodes: [{ id: runId === "a" ? "worker" : "task", task: "Do work" }],
      edges: [],
    },
    plan: { executionBatches: [[runId === "a" ? "worker" : "task"]], rootNodes: [runId === "a" ? "worker" : "task"], terminals: [runId === "a" ? "worker" : "task"], warnings: [] },
    nodes: { [runId === "a" ? "worker" : "task"]: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } },
  });
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    if (command === "load_run" || command === "history" || (command === "snapshot" && body.runId)) {
      await route.fulfill({ json: { result: buildSnapshot(body.runId, `Prompt ${body.runId}`) } });
      return true;
    }
    if (command === "composer_rename") {
      renamed.set(body.runId, body.title);
      await route.fulfill({ json: { result: buildSnapshot(body.runId, `Prompt ${body.runId}`) } });
      return true;
    }
    if ((command === "composer_command" || command === "extension_command") && body.operation === "catalog") {
      await route.fulfill({ json: { result: { instance: "i", commands: [] } } });
      return true;
    }
    if (command === "get_planning_output" || command === "get_execution_output") {
      await route.fulfill({ json: { result: { content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false } } });
      return true;
    }
    if (command === "get_file_changes") {
      await route.fulfill({ json: { result: fixtureFileChanges(body) } });
      return true;
    }
    return false;
  });
  try {
    // 1. Open Graph conversation "a" and rename it from the main Planner box.
    await page.locator('.run-item[data-run-id="a"]').click();
    await page.locator('.graph-canvas .react-flow__node[data-id="worker"]').waitFor();
    const mainInput = page.locator('.conversation-pane textarea').first();
    await mainInput.fill("/name Renamed Graph Card");
    await mainInput.press("Escape");
    await mainInput.press("Enter");
    await page.locator('.prompt-command-notice[role="status"]').filter({ hasText: "Renamed conversation: Renamed Graph Card" }).waitFor();
    assert.equal(await page.locator('.run-item[data-run-id="a"] .run-title-text').innerText(), "Renamed Graph Card");
    // Copy prompt must still copy the original goal, never the custom sidebar title.
    await copyPrompt(page, "a");
    await page.waitForFunction(() => window.copiedTexts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), ["Prompt a"]);

    // 2. Select Graph node "worker": its Node Agent dialog hides and forbids /name.
    await page.locator('.graph-canvas .react-flow__node[data-id="worker"]').click();
    const nodeInput = page.locator('.conversation-pane textarea').first();
    await nodeInput.fill("/");
    await page.locator(".prompt-session-suggestions").waitFor();
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("/name"));
    await nodeInput.press("Escape");
    await nodeInput.fill("/name Forbidden");
    await nodeInput.press("Escape");
    await nodeInput.press("Enter");
    await page.locator('.prompt-command-notice[role="alert"]').filter({ hasText: "Node agent dialogs cannot use /name" }).waitFor();
    assert.equal(calls.filter(call => call.command === "composer_rename").length, 1);
    assert.equal(await page.locator('.run-item[data-run-id="a"] .run-title-text').innerText(), "Renamed Graph Card");

    // 3. Open Serial conversation "b" and rename it from the Serial main dialog.
    await page.locator('.run-item[data-run-id="b"]').click();
    await page.locator(".chat-bubble-user").filter({ hasText: "Prompt b" }).waitFor();
    const serialInput = page.locator('.conversation-pane textarea').first();
    await serialInput.fill("/name Renamed Serial Card");
    await serialInput.press("Escape");
    await serialInput.press("Enter");
    await page.locator('.prompt-command-notice[role="status"]').filter({ hasText: "Renamed conversation: Renamed Serial Card" }).waitFor();
    assert.equal(await page.locator('.run-item[data-run-id="b"] .run-title-text').innerText(), "Renamed Serial Card");
    assert.equal(calls.filter(call => call.command === "composer_rename").length, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("adding workspace and conversation cards opens space smoothly without opacity flicker, scrollbar flash or layout jump", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "en-US", reducedMotion: "no-preference" });
  const errors = [];
  let pickCount = 0;
  let releasePlanning;
  const planningGate = new Promise(resolve => { releasePlanning = resolve; });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("pi_n_language_v1", "en");
      if (!localStorage.getItem("pi_n_projects")) localStorage.setItem("pi_n_projects", "[]");
    });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "pick_repository") {
        pickCount += 1;
        const path = `/mock/ws-${pickCount}`;
        await route.fulfill({ json: { result: { supported: true, cancelled: false, repository: { path, name: `Workspace ${pickCount}`, branch: "main", head: "", clean: true } } } });
        return;
      }
      if (command === "start_direct") {
        await planningGate;
        await route.fulfill({ json: { result: { ...snapshot("conv-3", body.goal), config: body.config } } });
        return;
      }
      const defaults = {
        // Bootstrap discovers workspace owners, so seed history only after both additions.
        bootstrap: { config: { ...config, repository: "" }, snapshot: empty, runs: [], conversations: pickCount < 2 ? [] : [
          { runId: "conv-1", repository: "/mock/ws-2", title: "Existing one", phase: "completed", planType: "serial" },
          { runId: "conv-2", repository: "/mock/ws-2", title: "Existing two", phase: "completed", planType: "serial" },
        ], dataPath: "/mock", repositoryInfo: null },
        repository_status: { repository: body.repository, valid: true, error: null, localChangeCount: null },
        detect_repository: { path: body.repository, name: "Workspace", branch: "main", head: "", clean: true },
        snapshot_if_changed: fixturePoll(body, body.runId ? snapshot(body.runId, `Prompt ${body.runId}`) : empty),
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
        provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
        pi_extensions: { globalDirectory: "mock", extensions: [] },
        composer_command: { instance: "i", commands: [] },
        get_planning_output: { content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
        get_execution_output: { content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
        get_file_changes: fixtureFileChanges(body),
        delete_workspace: [body.repository],
      };
      if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ json: { result: defaults[command] ?? null } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".projects-placeholder").waitFor();
    await page.locator(".projects-placeholder").evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));

    const startSampling = (selector) => page.evaluate((sel) => {
      window.__cardSamples = [];
      window.__sampling = true;
      const sample = () => {
        const list = document.querySelector(sel);
        // Date group toggles are buttons too, but they are not animated cards.
        const cards = list ? [...list.querySelectorAll(".project-workspace-item, .run-item")].map(el => ({
          label: el.textContent?.trim(),
          id: el.getAttribute("data-run-id") || el.querySelector("strong")?.textContent,
          top: el.getBoundingClientRect().top,
          height: el.getBoundingClientRect().height,
          opacity: Number(getComputedStyle(el).opacity),
          transitionProperty: getComputedStyle(el).transitionProperty,
        })) : [];
        window.__cardSamples.push({
          scrollable: list ? list.scrollHeight > list.clientHeight : false,
          clientHeight: list ? list.clientHeight : 0,
          scrollHeight: list ? list.scrollHeight : 0,
          cards,
        });
        if (window.__sampling) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, selector);

    const stopSampling = () => page.evaluate(() => {
      window.__sampling = false;
      return window.__cardSamples;
    });

    // 1. Adding the first workspace (0 -> 1) must not flash a scrollbar or declare a CSS opacity transition.
    await startSampling(".projects-list");
    await page.locator(".projects-label .sidebar-add-btn").click();
    await page.locator(".project-workspace-item", { hasText: "Workspace 1" }).waitFor();
    await page.waitForTimeout(320);
    const firstWsSamples = await stopSampling();
    assert.ok(firstWsSamples.some(frame => frame.cards.some(card => card.id === "Workspace 1")),
      "sample the workspace list after the first card mounts");
    assert.ok(firstWsSamples.every(frame => !frame.scrollable), `0->1 workspace flashed overflow: ${JSON.stringify(firstWsSamples)}`);
    const wsTransition = await page.locator(".project-workspace-item").first().evaluate(el => getComputedStyle(el).transitionProperty);
    assert.equal(wsTransition.split(",").map(s => s.trim()).includes("opacity"), false,
      `workspace card must not CSS-transition opacity alongside Motion/WAAPI: ${wsTransition}`);

    // 2. Adding a second workspace (1 -> 2) opens smoothly instead of jumping Workspace 1 down in one frame.
    const ws1BeforeTop = await page.locator(".project-workspace-item", { hasText: "Workspace 1" }).evaluate(el => el.getBoundingClientRect().top);
    await startSampling(".projects-list");
    await page.locator(".projects-label .sidebar-add-btn").click();
    await page.locator(".project-workspace-item", { hasText: "Workspace 2" }).waitFor();
    await page.waitForTimeout(320);
    const secondWsSamples = await stopSampling();
    const wsFramesWithBoth = secondWsSamples.filter(frame => frame.cards.length === 2);
    assert.ok(wsFramesWithBoth.length > 0);
    const ws1SettledTop = wsFramesWithBoth.at(-1).cards[1].top;
    assert.ok(wsFramesWithBoth.some(frame => frame.cards[1].top > ws1BeforeTop + 2 && frame.cards[1].top < ws1SettledTop - 2),
      `Workspace 1 should glide down through intermediate positions instead of snapping: ${JSON.stringify(wsFramesWithBoth.map(f => f.cards.map(c => ({ id: c.id, top: c.top, h: c.height, op: c.opacity }))))}`);
    assert.ok(wsFramesWithBoth.every(frame => !frame.scrollable));

    // 3. A long title opens smoothly and settles at the same height as short titles.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="conv-1"]').waitFor();
    const conv1BeforeTop = await page.locator('.run-item[data-run-id="conv-1"]').evaluate(el => el.getBoundingClientRect().top);
    await page.locator(".landing-screen textarea").fill("A long conversation title that exceeds the available sidebar width");
    await startSampling(".runs-list");
    await page.locator(".landing-screen textarea").press("Enter");
    await page.locator('.run-item[data-run-id^="pending-"]').waitFor();
    await page.waitForTimeout(320);
    const convSamples = await stopSampling();
    const convFramesWithThree = convSamples.filter(frame => frame.cards.length === 3);
    assert.ok(convFramesWithThree.length > 0, JSON.stringify({ lastFrame: convSamples.at(-1), errors }));
    const conv1SettledTop = convFramesWithThree.at(-1).cards[1].top;
    assert.ok(convFramesWithThree.some(frame => frame.cards[1].top > conv1BeforeTop + 2 && frame.cards[1].top < conv1SettledTop - 2),
      `Existing conversation card should glide down smoothly: ${JSON.stringify(convFramesWithThree.map(f => f.cards.map(c => ({ id: c.id, top: c.top, h: c.height, op: c.opacity }))))}`);
    const [longCard, shortCard] = convFramesWithThree.at(-1).cards;
    assert.equal(longCard.height, shortCard.height, "long titles must not make conversation cards taller");
    releasePlanning();
    await page.locator('.run-item[data-run-id="conv-3"]').waitFor();
    await page.waitForFunction(() => {
      const card = document.querySelector('.run-item[data-run-id="conv-3"]');
      return card && getComputedStyle(card).opacity === "1";
    });

    // 4. Removing a newly added workspace mid-entrance cleanly completes exit.
    await page.locator(".projects-label .sidebar-add-btn").click();
    await page.locator(".project-workspace-item", { hasText: "Workspace 3" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from workspace", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove workspace", exact: true }).click();
    await page.locator(".project-workspace-item", { hasText: "Workspace 3" }).waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally {
    releasePlanning();
    await context.close();
  }
});

for (const reducedMotion of ["no-preference"]) {
  test(`workspaces and conversations support archiving, unarchiving, toggle animation and reload persistence (${reducedMotion})`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "en-US", reducedMotion });
    const errors = [];
    const ws1 = "/mock/ws-alpha";
    const ws2 = "/mock/ws-beta";
    const wsConfig = { ...config, repository: ws1 };
    try {
      await context.addInitScript(({ ws1, ws2 }) => {
        if (localStorage.getItem("__archive_test_seeded")) return;
        localStorage.setItem("__archive_test_seeded", "1");
        localStorage.setItem("pi_n_language_v1", "en");
        localStorage.setItem("pi_n_projects", JSON.stringify([
          { id: ws1, path: ws1, name: "Alpha", branch: "main", clean: true, lastOpened: 200 },
          { id: ws2, path: ws2, name: "Beta", branch: "main", clean: true, lastOpened: 100 },
        ]));
      }, { ws1, ws2 });
      await routeFixtureApi(context, async route => {
        const command = new URL(route.request().url()).pathname.slice(5);
        const body = route.request().postDataJSON();
        const summaries = [
          { runId: "a1", repository: ws1, title: "Alpha conversation 1", phase: "completed", planType: "serial" },
          { runId: "a2", repository: ws1, title: "Alpha conversation 2", phase: "completed", planType: "serial" },
          { runId: "b1", repository: ws2, title: "Beta conversation 1", phase: "completed", planType: "serial" },
        ];
        const runRepo = id => (id && id.startsWith("b") ? ws2 : ws1);
        const runSnap = id => ({
          ...empty,
          ...settledFixture(id, 2),
          config: { ...wsConfig, repository: runRepo(id) },
          phase: "completed",
          planType: "serial",
          originalGoal: `Prompt ${id}`, graph: empty.graph,
        });
        const defaults = {
          bootstrap: { config: wsConfig, snapshot: empty, runs: ["a1", "a2", "b1"], conversations: summaries, dataPath: "/mock", repositoryInfo: null },
          save_config: { config: body?.config ?? wsConfig, snapshot: body.runId ? runSnap(body.runId) : empty, runs: ["a1", "a2", "b1"], dataPath: "/mock", repositoryInfo: null },
          snapshot: body.runId ? runSnap(body.runId) : empty,
          history: body.runId ? runSnap(body.runId) : empty,
          snapshot_if_changed: fixturePoll(body, body.runId ? runSnap(body.runId) : empty),
          repository_status: { repository: body.repository, valid: true, error: null, localChangeCount: null },
          detect_repository: { path: body.repository, name: body.repository === ws2 ? "Beta" : "Alpha", branch: "main", head: "", clean: true },
          list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
          provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
          pi_extensions: { globalDirectory: "mock", extensions: [] },
          composer_command: { instance: "i", commands: [] },
          get_planning_output: { content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
          get_execution_output: { content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
          get_file_changes: fixtureFileChanges(body),
        };
        if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
        await route.fulfill({ json: { result: defaults[command] ?? null } });
      });

      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      page.on("pageerror", error => errors.push(String(error)));
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.locator('.run-item[data-run-id="a1"]').waitFor();
      await page.locator('.run-item[data-run-id="a2"]').waitFor();

      // Archive buttons sit to the left of each section's + button.
      const wsHeader = page.locator(".projects-label");
      const runHeader = page.locator(".runs-label");
      const wsArchiveBtn = wsHeader.locator(".sidebar-archive-btn[aria-pressed]");
      const wsAddBtn = wsHeader.locator(".sidebar-add-btn");
      const runArchiveBtn = runHeader.locator(".sidebar-archive-btn[aria-pressed]");
      const runAddBtn = runHeader.locator(".sidebar-add-btn");
      const toggleArchive = async (header, button) => {
        await header.hover();
        await button.click();
      };
      const [wsArchBox, wsAddBox, runArchBox, runAddBox] = await Promise.all([
        wsArchiveBtn.boundingBox(), wsAddBtn.boundingBox(),
        runArchiveBtn.boundingBox(), runAddBtn.boundingBox(),
      ]);
      assert.ok(wsArchBox.x + wsArchBox.width <= wsAddBox.x, "workspace archive button sits left of +");
      assert.ok(runArchBox.x + runArchBox.width <= runAddBox.x, "conversation archive button sits left of +");
      assert.equal(await wsArchiveBtn.getAttribute("title"), null);
      assert.equal(await runArchiveBtn.getAttribute("title"), null);

      // Open conversation a1, then archive it via right-click: it leaves the active list and detaches to landing view.
      await page.locator('.run-item[data-run-id="a1"]').click();
      await page.locator('.run-item[data-run-id="a1"].chosen').waitFor();
      await page.locator('.run-item[data-run-id="a1"]').click({ button: "right" });
      await page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
      await page.locator('.run-item[data-run-id="a1"]').waitFor({ state: "detached" });
      assert.equal(await page.locator('.run-item[data-run-id="a2"]').count(), 1);
      await page.locator(".landing-screen").waitFor();

      // Toggle archived conversations view (reusing .runs-list), verify a1 is shown and animates smoothly without scrollbar flash.
      if (reducedMotion === "no-preference") {
        await page.evaluate(() => {
          window.__archiveAnimSamples = [];
          window.__archiveSampling = true;
          const sample = () => {
            const list = document.querySelector(".runs-list");
            const view = list?.querySelector(".runs-list-view");
            window.__archiveAnimSamples.push({
              scrollable: list ? list.scrollHeight > list.clientHeight : false,
              opacity: view ? Number(getComputedStyle(view).opacity) : null,
              transform: view ? getComputedStyle(view).transform : null,
            });
            if (window.__archiveSampling) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
      }
      await toggleArchive(runHeader, runArchiveBtn);
      assert.equal(await runArchiveBtn.getAttribute("aria-pressed"), "true");
      await page.locator('.run-item[data-run-id="a1"]').waitFor();
      assert.equal(await page.locator('.run-item[data-run-id="a2"]').count(), 0);
      if (reducedMotion === "no-preference") {
        await page.waitForTimeout(260);
        const animSamples = await page.evaluate(() => {
          window.__archiveSampling = false;
          return window.__archiveAnimSamples;
        });
        assert.ok(animSamples.every(frame => !frame.scrollable), `archive view switch flashed overflow: ${JSON.stringify(animSamples)}`);
        assert.ok(animSamples.some(frame => frame.opacity !== null && frame.opacity < 0.95),
          `archive view switch should animate opacity/transform: ${JSON.stringify(animSamples)}`);
      }

      // Right-click in archived view shows Unarchive conversation and moves a1 back to active list.
      await page.locator('.run-item[data-run-id="a1"]').click({ button: "right" });
      await page.getByRole("menuitem", { name: "Unarchive conversation", exact: true }).click();
      await page.locator('.run-item[data-run-id="a1"]').waitFor({ state: "detached" });
      await page.locator(".run-placeholder", { hasText: "No archived conversations" }).waitFor();

      // Toggle back to active conversations: a1 is restored alongside a2.
      await toggleArchive(runHeader, runArchiveBtn);
      assert.equal(await runArchiveBtn.getAttribute("aria-pressed"), "false");
      await page.locator('.run-item[data-run-id="a1"]').waitFor();
      await page.locator('.run-item[data-run-id="a2"]').waitFor();

      // Archive a2 and archive active workspace Alpha: Beta becomes active automatically.
      await page.locator('.run-item[data-run-id="a2"]').click({ button: "right" });
      await page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
      await page.locator('.run-item[data-run-id="a2"]').waitFor({ state: "detached" });

      await page.locator(".project-workspace-item", { hasText: "Alpha" }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Archive workspace", exact: true }).click();
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).waitFor({ state: "detached" });
      await page.locator(".project-workspace-item.active", { hasText: "Beta" }).waitFor();
      await page.locator('.run-item[data-run-id="b1"]').waitFor();

      // Reload persists both workspace and conversation archive states.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(".project-workspace-item.active", { hasText: "Beta" }).waitFor();
      assert.equal(await page.locator(".project-workspace-item", { hasText: "Alpha" }).count(), 0);

      // Toggle archived workspaces, inspect Alpha, and verify a2 is still archived inside Alpha.
      await toggleArchive(wsHeader, wsArchiveBtn);
      assert.equal(await wsArchiveBtn.getAttribute("aria-pressed"), "true");
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).waitFor();
      assert.equal(await page.locator(".project-workspace-item", { hasText: "Beta" }).count(), 0);
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).click();
      await page.locator('.run-item[data-run-id="a1"]').waitFor();
      assert.equal(await page.locator('.run-item[data-run-id="a2"]').count(), 0);
      await toggleArchive(runHeader, runArchiveBtn);
      await page.locator('.run-item[data-run-id="a2"]').waitFor();

      // Unarchive Alpha from archived workspaces view, then toggle back to active workspaces.
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Unarchive workspace", exact: true }).click();
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).waitFor({ state: "detached" });
      await page.locator(".projects-placeholder", { hasText: "No archived workspaces" }).waitFor();
      await toggleArchive(wsHeader, wsArchiveBtn);
      await page.locator(".project-workspace-item", { hasText: "Alpha" }).waitFor();
      await page.locator(".project-workspace-item", { hasText: "Beta" }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

test("dragging yesterday's conversations stays inside Yesterday and persists within-group order", async () => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const conversations = ["a", "b", "c"].map(runId => ({
    runId, repository, title: runId, phase: "completed", planType: "serial",
    updatedAt: runId === "a" ? Date.now() : yesterday.getTime(),
  }));
  const { context, page } = await openApp(async (route, command) => {
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: { config, snapshot: empty, runs: ["a", "b", "c"], conversations, dataPath: "/mock" } } });
    return true;
  });
  try {
    const rows = () => page.locator(".runs-list-view > *").evaluateAll(items => items.map(el => el.dataset.runId ?? el.textContent));
    assert.deepEqual(await rows(), ["Today", "a", "Yesterday", "b", "c"]);
    const bounds = id => page.locator(`[data-run-id="${id}"]`).boundingBox();
    const [a, b, c] = await Promise.all([bounds("a"), bounds("b"), bounds("c")]);
    await page.mouse.move(c.x + 25, c.y + c.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 25, a.y + a.height / 2, { steps: 8 });
    assert.ok(Math.abs((await bounds("c")).y - b.y) < 1, "card stops at the first Yesterday slot");
    await page.mouse.up();
    assert.deepEqual(await rows(), ["Today", "a", "Yesterday", "c", "b"]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-run-id="c"]').waitFor();
    assert.deepEqual(await rows(), ["Today", "a", "Yesterday", "c", "b"]);
  } finally { await context.close(); }
});

test("accepted serial and graph follow-ups move conversations to the top without resetting scroll", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "en-US", reducedMotion: "no-preference" });
  const errors = [];
  let releaseGraphFollowUp;
  const graphFollowUpGate = new Promise(resolve => { releaseGraphFollowUp = resolve; });
  const serialSnap = (runId, goal, events = []) => ({
    ...empty,
    ...runFixture(runId, 2),
    config,
    planType: "serial",
    phase: "completed",
    originalGoal: goal, graph: { nodes: [{ id: "task", task: goal }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    executions: [{
      id: `exec-${runId}`, node: "task", revision: 1, attempt: 1, sessionId: `sess-${runId}`,
      worktree: repository, before: "", after: "", status: "completed", output: "", outputBytes: 0,
      startedAt: 1, completedAt: 2,
    }],
    events,
  });
  const graphSnap = (runId, goal) => ({
    ...empty,
    ...runFixture(runId, 1, { approvalSequence: 1, turnOutcome: { status: "awaiting_approval", sequence: 1 } }),
    config,
    planType: "graph",
    planningId: `plan-${runId}`,
    phase: "awaiting_approval",
    approved: false,
    originalGoal: goal, graph: { nodes: [{ id: "a", task: "Task A" }], edges: [] },
    nodes: { a: { status: "waiting", revision: 1 } },
    events: [{ type: "created", sequence: 1, timestamp: 1 }],
  });
  const snapshots = {
    "conv-3": serialSnap("conv-3", "Newest conversation"),
    "conv-2": graphSnap("conv-2", "Middle graph conversation"),
    "conv-1": serialSnap("conv-1", "Oldest serial conversation", [
      { sequence: 2, type: "finished", timestamp: Date.now(), execution_id: "exec-conv-1" },
    ]),
  };
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const summaries = [
    { updatedAt: Date.now(), runId: "conv-3", repository, title: "Newest conversation", phase: "completed", planType: "serial" },
    { updatedAt: yesterday.getTime(), runId: "conv-2", repository, title: "Middle graph conversation", phase: "awaiting_approval", planType: "graph" },
    { updatedAt: yesterday.getTime(), runId: "conv-1", repository, title: "Oldest serial conversation", phase: "completed", planType: "serial" },
  ];
  try {
    await context.addInitScript(({ repository }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Repo", branch: "main", clean: true, lastOpened: 1 }]));
    }, { repository });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "plan_goal_stream") {
        const targetId = body.revisionRunId || "conv-2";
        await graphFollowUpGate;
        await route.fulfill({
          contentType: "text/event-stream",
          body: `event: run_started\ndata: ${JSON.stringify({ runId: targetId })}\n\nevent: complete\ndata: ${completeFrame(snapshots[targetId])}\n\n`,
        });
        return;
      }
      if (command === "control" && body.action === "intervene") {
        const current = snapshots[body.runId];
        assert.equal(body.branchSequence, current.eventCursor);
        const next = {
          ...current, ...runFixture(current.runId, 10),
          events: [...(current.events || []), { sequence: 10, timestamp: 10, type: "invalidated", target: body.node || "task", instruction: body.instruction, request_id: body.requestId }],
        };
        snapshots[body.runId] = next;
        await route.fulfill({ json: { result: next } });
        return;
      }
      const defaults = {
        bootstrap: { config, snapshot: empty, runs: ["conv-3", "conv-2", "conv-1"], conversations: summaries, dataPath: "/mock", repositoryInfo: null },
        save_config: { config: body?.config ?? config, snapshot: snapshots[body.runId] ?? empty, runs: ["conv-3", "conv-2", "conv-1"], dataPath: "/mock", repositoryInfo: null },
        snapshot: body?.runId ? snapshots[body.runId] ?? empty : empty,
        history: body?.runId ? snapshots[body.runId] ?? empty : empty,
        snapshot_if_changed: fixturePoll(body, snapshots[body.runId] ?? empty),
        repository_status: { repository: body?.repository ?? repository, valid: true, error: null },
        detect_repository: { path: repository, name: "Repo", branch: "main", head: "", clean: true },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
        provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
        pi_extensions: { globalDirectory: "mock", extensions: [] },
        composer_command: { instance: "i", commands: [] },
        get_planning_output: { runId: body?.runId ?? "", planningId: body?.planningId ?? "", role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
        get_execution_output: { runId: body?.runId ?? "", executionId: body?.executionId ?? "", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false, status: "completed" },
        get_file_changes: fixtureFileChanges(body),
      };
      if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ json: { result: defaults[command] ?? null } });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="conv-1"]').waitFor();
    const cardOrder = () => page.locator(".runs-list .run-item").evaluateAll(items => items.map(item => item.dataset.runId));
    assert.deepEqual(await cardOrder(), ["conv-3", "conv-2", "conv-1"]);

    // Passively opening an older conversation must not change sidebar order.
    await page.locator('.run-item[data-run-id="conv-1"]').click();
    await page.locator('.run-item[data-run-id="conv-1"].chosen').waitFor();
    await page.locator(".pane-bottom-chat textarea").waitFor();
    assert.deepEqual(await cardOrder(), ["conv-3", "conv-2", "conv-1"]);

    assert.deepEqual(await page.locator('.run-group-heading').allTextContents(), ['Today', 'Yesterday']);
    await page.addStyleTag({ content: '.sidebar .runs-list { max-height: 65px; }' });
    const runsList = page.locator('.runs-list');
    await runsList.evaluate(el => { el.scrollTop = 40; });
    assert.ok(await runsList.evaluate(el => el.scrollTop > 0));
    await page.locator(".pane-bottom-chat textarea").fill("Follow up in oldest serial conversation");
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith("/api/control") && res.status() === 200),
      page.locator(".pane-bottom-chat textarea").press("Enter"),
    ]);
    await page.waitForFunction(() => document.querySelector('.runs-list .run-item')?.dataset.runId === 'conv-1');
    assert.deepEqual(await cardOrder(), ["conv-1", "conv-3", "conv-2"]);
    assert.ok(await runsList.evaluate(el => el.scrollTop > 0), "promotion must not scroll to the top");

    // Opening the Planner view leaves it in Yesterday until the turn starts.
    await page.locator('.run-item[data-run-id="conv-2"]').click();
    await page.locator('.run-item[data-run-id="conv-2"].chosen').waitFor();
    await page.locator(".chat-bubble-user").filter({ hasText: "Graph conversation" }).waitFor();
    assert.deepEqual(await cardOrder(), ["conv-1", "conv-3", "conv-2"]);
    await page.locator(".pane-bottom-chat textarea").fill("Revise the graph plan");
    await Promise.all([
      page.waitForRequest(req => req.url().endsWith("/api/plan_goal_stream")),
      page.locator(".pane-bottom-chat textarea").press("Enter"),
    ]);
    assert.deepEqual(await cardOrder(), ["conv-1", "conv-3", "conv-2"], "wait for server acceptance");
    releaseGraphFollowUp();
    await page.getByRole('heading', { name: 'Yesterday' }).waitFor({ state: 'detached' });
    assert.deepEqual(await cardOrder(), ["conv-2", "conv-1", "conv-3"]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="conv-2"]').waitFor();
    assert.deepEqual(await cardOrder(), ["conv-2", "conv-1", "conv-3"]);
    assert.deepEqual(await page.locator('.run-group-heading').allTextContents(), ["Today"]);
    assert.deepEqual(errors, []);
  } finally {
    releaseGraphFollowUp();
    await context.close();
  }
});

test("pin menus name the neutral swatch according to the current theme", async () => {
  const { context, page, errors } = await openApp(async () => false, "zh-CN");
  try {
    const card = page.locator('.run-item[data-run-id="a"]');
    const neutral = page.locator('.context-menu-color-item[data-pin-color="black"]');
    const accent = page.locator('.context-menu-color-item[data-pin-color="accent"]');
    await card.click({ button: "right" });
    await page.getByRole("menuitem", { name: "置顶对话", exact: true }).hover();
    await expect(neutral).toHaveText("黑色");
    await expect(accent.locator(".context-menu-pin-swatch")).toHaveCSS("background-color", "rgb(43, 102, 229)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(neutral).toHaveText("浅灰色");
    await expect(accent.locator(".context-menu-pin-swatch")).toHaveCSS("background-color", "rgb(133, 178, 255)");
    await neutral.click();
    await expect(card).toHaveAttribute("data-pin-color", "black");

    await card.click({ button: "right" });
    await page.getByRole("menuitem", { name: "置顶颜色", exact: true }).hover();
    await expect(neutral).toHaveText("浅灰色");
    await expect(neutral).toHaveAttribute("aria-checked", "true");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("unknown pin colors are ignored and quick-pin uses the default", async () => {
  const { context, page, errors } = await openApp(async () => false);
  try {
    await page.evaluate(() => {
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_pinned_runs", JSON.stringify({ a: "royal-blue" }));
      localStorage.setItem("pi_n_last_pin_color_v1", "royal-blue");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const pin = id => page.locator(`.run-item[data-run-id="${id}"] .run-pin-dot`);
    await expect(pin("a")).toHaveCount(0);
    await page.locator('.run-item[data-run-id="b"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).click();
    await expect(pin("b")).toHaveAttribute("data-pin-color", "accent");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_last_pin_color_v1")), "accent");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("unpinning the last conversation glides both cards up when only the headings change", async () => {
  const { context, page, errors } = await openApp(async () => false, "en", "no-preference");
  try {
    const first = page.locator('.run-item[data-run-id="a"]');
    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).click();
    await expect(page.locator(".run-group-heading")).toHaveText(["Pinned", "Earlier"]);
    await page.locator(".runs-list").evaluate(list => Promise.allSettled(
      list.getAnimations({ subtree: true }).map(animation => animation.finished)));
    await first.click({ button: "right" });
    const frames = await page.getByRole("menuitem", { name: "Unpin conversation", exact: true }).evaluate(async option => {
      const cards = [...document.querySelectorAll(".runs-list .run-item")];
      const tops = () => cards.map(card => card.getBoundingClientRect().top);
      const samples = [tops()];
      option.click();
      const start = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        samples.push(tops());
      } while (performance.now() - start < 350);
      return samples;
    });
    for (const i of [0, 1]) {
      const tops = frames.map(frame => frame[i]);
      assert.ok(tops.some(top => top < tops[0] - 1 && top > tops.at(-1) + 1), `card ${i} jumped: ${tops}`);
      assert.ok(tops.every((top, j) => !j || top <= tops[j - 1] + 0.5), `card ${i} reversed: ${tops}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

function runningDirect(previous, cursor) {
  return { ...previous, ...runFixture(previous.runId, cursor, workerActivity), phase: "running",
    graph: { nodes: [{ id: "task", task: previous.originalGoal }], edges: [] },
    nodes: { task: { status: "running" } }, events: [],
    executions: [{ id: "active", node: "task", status: "running" }] };
}

test("pinning the top running conversation keeps its title steady and remembers the selected pin color", { timeout: 30_000 }, async () => {
  const running = runningDirect(snapshot("a", "Running conversation"), 1);
  const { context, page, errors } = await openApp(async (route, command, body) => {
    if (command === "snapshot_if_changed" && body.runId === running.runId) {
      await route.fulfill({ json: { result: fixturePoll(body, running) } });
      return true;
    }
    if (command !== "bootstrap") return false;
    await route.fulfill({ json: { result: {
      config, snapshot: empty, runs: ["a", "b"], dataPath: "/mock", repositoryInfo: null,
      conversations: [
        { ...fixtureSummary(running), updatedAt: Date.now() },
        { runId: "b", repository, title: "Another conversation", updatedAt: Date.now(), phase: "completed", planType: "serial" },
      ],
    } } });
    return true;
  }, "en", "no-preference");
  try {
    const first = page.locator('.run-item[data-run-id="a"]');
    const runningDot = first.locator(".running-pulse");
    const pulseStyle = el => {
      const style = getComputedStyle(el);
      return {
        width: style.width,
        animation: style.animationName,
        period: style.animationDuration,
        glow: style.boxShadow !== "none",
        frames: el.getAnimations().find(a => a.animationName === style.animationName)
          ?.effect.getKeyframes().map(frame => [frame.transform, Number(frame.opacity)]),
      };
    };
    // Measure the slot after its entrance, not halfway through the scale-up.
    await expect(first.locator(".run-dot-slot")).toHaveCSS("opacity", "1");
    const regularPulse = await runningDot.evaluate(pulseStyle);
    await expect(page.locator(".run-group-toggle").first()).toHaveCSS("font-weight", "500");
    await expect(page.locator(".run-group-toggle").first()).toHaveCSS("font-size", "12px");
    await expect(page.locator(".run-group-toggle").first()).toHaveCSS("color", "rgb(128, 128, 128)");
    assert.deepEqual(regularPulse, {
      width: "5px", animation: "pulse-glow", period: "1.8s", glow: true,
      frames: [["scale(1)", 0.55], ["scale(1.2)", 1], ["scale(1)", 0.55]],
    });
    const alignment = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const center = selector => { const box = rect(selector); return box.left + box.width / 2; };
      return {
        actionInsets: [...document.querySelectorAll('.sidebar-add-btn svg, .sidebar-theme-btn svg')]
          .map(el => rect('.sidebar').right - el.getBoundingClientRect().right),
        titles: [...document.querySelectorAll('.sidebar-brand-row svg, .sidebar-section-title, .proj-name-row strong, .run-group-toggle, .run-title-text, .sidebar-bottom-btn svg')]
          .map(el => el.getBoundingClientRect().left - rect('.sidebar').left),
        icons: ['.run-dot-slot', '.runs-label .sidebar-add-btn', '.projects-label .sidebar-add-btn'].map(center),
        insets: [...document.querySelectorAll('.run-item')].map(card => {
          const title = card.querySelector('.run-title-slot').getBoundingClientRect();
          const end = card.querySelector('.run-dot-slot')?.getBoundingClientRect() ?? title;
          const bounds = card.getBoundingClientRect();
          return [title.left - bounds.left, bounds.right - end.right];
        }),
      };
    });
    assert.deepEqual(alignment.actionInsets, [16, 16, 16]);
    assert.ok(alignment.titles.every(x => Math.abs(x - 16) < 0.5), JSON.stringify(alignment));
    for (const [left, right] of alignment.insets) {
      assert.ok(Math.abs(left - 8) < 0.5 && Math.abs(right - left) < 0.01, JSON.stringify(alignment.insets));
    }
    assert.ok(Math.max(...alignment.icons) - Math.min(...alignment.icons) < 1, JSON.stringify(alignment));
    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).hover();
    const blue = page.getByRole("menuitem", { name: "Blue", exact: true });
    await blue.hover();
    const swatchColor = await blue.locator(".context-menu-pin-swatch").evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(swatchColor, "rgb(77, 154, 191)");

    const titleDrift = await blue.evaluate(async option => {
      const title = document.querySelector('.run-item[data-run-id="a"] .run-title-slot');
      const { x, y } = title.getBoundingClientRect();
      option.click();
      let maxDrift = 0;
      for (let frame = 0; frame < 10; frame++) {
        await new Promise(requestAnimationFrame);
        const rect = title.getBoundingClientRect();
        maxDrift = Math.max(maxDrift, Math.abs(x - rect.x), Math.abs(y - rect.y));
      }
      return maxDrift;
    });
    assert.ok(titleDrift < 0.5, `pinning in place shifted the running title by ${titleDrift}px`);
    const blueDot = first.locator('.run-pin-dot[data-pin-color="blue"].running-pulse');
    await expect(blueDot).toHaveCSS("background-color", swatchColor);
    const pinPulse = await blueDot.evaluate(pulseStyle);
    assert.deepEqual(pinPulse, regularPulse, "pinning changes the color but not the working marker");
    const headingOffsets = await page.evaluate(() => {
      const [pinned, today] = document.querySelectorAll('.run-group-heading');
      const title = document.querySelector('.runs-label .sidebar-section-title');
      const card = document.querySelector('.run-item[data-pinned="true"]');
      return [pinned, today].map((heading, index) => {
        const text = document.createRange();
        text.selectNodeContents(heading);
        return {
          left: text.getBoundingClientRect().left - title.getBoundingClientRect().left,
          above: heading.getBoundingClientRect().top - (index === 0 ? title : card).getBoundingClientRect().bottom,
        };
      });
    });
    // Each group title starts 8px below the section title or the preceding card.
    assert.deepEqual(headingOffsets, [{ left: 0, above: 8 }, { left: 0, above: 8 }]);

    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unpin conversation", exact: true }).click();
    await page.evaluate(() => localStorage.setItem("pi_n_accent_color_v1", "black"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await first.locator(".running-pulse").waitFor();
    assert.equal(await page.locator("html").getAttribute("data-accent-color"), "black");
    const second = page.locator('.run-item[data-run-id="b"]');
    const titleWidth = () => second.locator('.run-title-slot').evaluate(el => el.getBoundingClientRect().width);
    const idleWidth = await titleWidth();
    await second.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).click();
    const rememberedPin = second.locator('.run-pin-dot[data-pin-color="blue"]');
    await expect(rememberedPin).toHaveCSS("color", swatchColor);
    assert.ok(await titleWidth() < idleWidth, "the visible pin takes space from the title");
    await second.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unpin conversation", exact: true }).click();
    await rememberedPin.waitFor({ state: "detached" });
    assert.ok(Math.abs(await titleWidth() - idleWidth) < 0.01, "the title reclaims the pin's space");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("pinned conversations keep their colors through working, unread and read states and stay above new conversations across reload", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "en-US", reducedMotion: "no-preference" });
  const errors = [];
  const ws = "/mock/pin-repo";
  const wsConfig = { ...config, repository: ws };
  const summaries = [
    { runId: "c3", repository: ws, title: "Newest conversation", phase: "completed", planType: "serial" },
    { runId: "c2", repository: ws, title: "Middle conversation", phase: "completed", planType: "serial" },
    { runId: "c1", repository: ws, title: "Oldest conversation", phase: "completed", planType: "serial" },
  ].map(summary => ({ ...summary, updatedAt: Date.now() }));
  const snapshots = Object.fromEntries(summaries.map(s => [s.runId, {
    ...empty,
    ...settledFixture(s.runId, 2),
    config: wsConfig,
    phase: "completed",
    planType: "serial",
    originalGoal: s.title, graph: { nodes: [{ id: "task", task: s.title }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: null, instruction: s.title, error: null } },
  }]));
  let newRunCounter = 0;
  try {
    await context.addInitScript(({ ws }) => {
      if (localStorage.getItem("__pin_test_seeded")) return;
      localStorage.setItem("__pin_test_seeded", "1");
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: ws, path: ws, name: "Pin Repo", branch: "main", clean: true, lastOpened: 10 },
      ]));
    }, { ws });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "start_direct") {
        newRunCounter += 1;
        const newId = `fresh-${newRunCounter}`;
        const snap = { ...empty, ...settledFixture(newId, 2), config: wsConfig, phase: "completed", planType: "serial",
          originalGoal: body.goal, graph: { nodes: [{ id: "task", task: body.goal }], edges: [] },
          nodes: { task: { status: "completed", revision: 1, head: null, instruction: body.goal, error: null } } };
        snapshots[newId] = snap;
        summaries.unshift({ runId: newId, repository: ws, title: body.goal, phase: "completed", planType: "serial" });
        await route.fulfill({ json: { result: snap } });
        return;
      }
      if (command === "control" && body.action === "intervene") {
        const current = snapshots[body.runId];
        assert.equal(body.branchSequence, current.eventCursor);
        const next = {
          ...current, ...runFixture(current.runId, 10),
          events: [...(current.events || []), { sequence: 10, timestamp: 10, type: "invalidated", target: body.node || "task", instruction: body.instruction, request_id: body.requestId }],
        };
        snapshots[body.runId] = next;
        await route.fulfill({ json: { result: next } });
        return;
      }
      const defaults = {
        bootstrap: { config: wsConfig, snapshot: empty, runs: summaries.map(s => s.runId), conversations: summaries, dataPath: "/mock", repositoryInfo: null },
        save_config: { config: body?.config ?? wsConfig, snapshot: snapshots[body.runId] ?? empty, runs: summaries.map(s => s.runId), dataPath: "/mock", repositoryInfo: null },
        snapshot: body?.runId ? snapshots[body.runId] ?? empty : empty,
        history: body?.runId ? snapshots[body.runId] ?? empty : empty,
        snapshot_if_changed: fixturePoll(body, snapshots[body.runId] ?? empty, String(snapshots[body.runId]?.eventCursor)),
        repository_status: { repository: body?.repository ?? ws, valid: true, error: null },
        detect_repository: { path: ws, name: "Pin Repo", branch: "main", head: "", clean: true },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
        provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
        pi_extensions: { globalDirectory: "mock", extensions: [] },
        composer_command: { instance: "i", commands: [] },
        get_planning_output: { runId: body?.runId ?? "", planningId: body?.planningId ?? "", role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false },
        get_execution_output: { runId: body?.runId ?? "", executionId: body?.executionId ?? "", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false, status: "completed" },
        get_file_changes: fixtureFileChanges(body),
      };
      if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ json: { result: defaults[command] ?? null } });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="c1"]').waitFor();
    const cardOrder = () => page.locator(".runs-list .run-item").evaluateAll(items => items.map(item => item.dataset.runId));
    assert.deepEqual(await cardOrder(), ["c3", "c2", "c1"]);

    // 1. Direct click on "Pin conversation" pins with default accent pin (animated entrance, no infinite breathing) and moves card to top.
    await page.locator('.run-item[data-run-id="c1"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll(".runs-list .run-item")].map(el => el.dataset.runId).join(",") === "c1,c3,c2");
    const c1Pin = page.locator('.run-item[data-run-id="c1"] .run-pin-dot');
    await c1Pin.waitFor();
    assert.equal(await c1Pin.getAttribute("data-pin-color"), "accent");
    await page.waitForTimeout(260);
    await expect(c1Pin).toHaveCSS("animation-name", "none");
    await expect(c1Pin).toHaveCSS("color", "rgb(43, 102, 229)");
    await expect(c1Pin).toHaveCSS("box-shadow", "none");
    await expect(c1Pin.locator("circle")).toHaveCSS("fill", "rgb(43, 102, 229)");
    await expect(c1Pin).toHaveCSS("width", "8px");
    const axes = await page.locator(".sidebar-add-btn svg, .sidebar-theme-btn svg, .run-pin-dot svg")
      .evaluateAll(icons => icons.map(icon => {
        const rect = icon.getBoundingClientRect();
        return [rect.left, rect.width];
      }));
    assert.equal(axes.length, 4);
    for (const axis of axes) assert.deepEqual(axis, axes[0], "the pin and Add icons share the same SVG bounds");
    assert.equal(await c1Pin.locator("circle").evaluate(el => el.getBoundingClientRect().width), 8);

    // 2. Hovering "Pin conversation" reveals the color submenu; selecting Coral pins c2 at index 0 with a coral pin.
    await page.locator('.run-item[data-run-id="c2"]').click({ button: "right" });
    const pinTrigger = page.getByRole("menuitem", { name: "Pin conversation", exact: true });
    await pinTrigger.hover();
    const submenu = page.getByRole("menu", { name: "Pin color", exact: true });
    await submenu.waitFor();
    const colorLabels = await submenu.getByRole("menuitem").allTextContents();
    assert.deepEqual(colorLabels, ["Royal blue", "Black", "Coral", "Blue", "Yellow"]);
    await submenu.getByRole("menuitem", { name: "Coral", exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll(".runs-list .run-item")].map(el => el.dataset.runId).join(",") === "c2,c1,c3");
    const c2 = page.locator('.run-item[data-run-id="c2"]');
    const c2Pin = c2.locator(".run-pin-dot");
    await expect(c2Pin).toHaveAttribute("data-pin-color", "coral");

    // 3. Changing color of an already-pinned card via "Pin color" submenu (including keyboard navigation) updates color in place.
    await page.locator('.run-item[data-run-id="c1"]').click({ button: "right" });
    const colorTrigger = page.getByRole("menuitem", { name: "Pin color", exact: true });
    await colorTrigger.focus();
    await page.keyboard.press("ArrowRight");
    const colorMenu = page.getByRole("menu", { name: "Pin color", exact: true });
    await colorMenu.waitFor();
    await page.keyboard.press("ArrowLeft");
    await colorMenu.waitFor({ state: "detached" });
    assert.equal(await colorTrigger.evaluate(el => el === document.activeElement), true);
    await colorTrigger.hover();
    await colorMenu.waitFor();
    assert.deepEqual(await colorMenu.getByRole("menuitem").allTextContents(), colorLabels);
    await colorMenu.getByRole("menuitem", { name: "Blue", exact: true }).click();
    assert.equal(await c1Pin.getAttribute("data-pin-color"), "blue");
    await expect(c1Pin).toHaveCSS("color", "rgb(77, 154, 191)");
    assert.deepEqual(await cardOrder(), ["c2", "c1", "c3"], "changing color must not reorder pinned cards");

    // 3b. A running pin breathes in its own color without a second marker.
    const c2Summary = summaries.find(s => s.runId === "c2");
    // The first poll must agree with the sidebar index, not immediately settle the Run.
    const completedC2 = snapshots.c2;
    snapshots.c2 = runningDirect(completedC2, 2);
    Object.assign(c2Summary, fixtureSummary(snapshots.c2));
    await page.reload({ waitUntil: "domcontentloaded" });
    await c2.locator(".run-pin-dot.running-pulse").waitFor();
    await expect(c2.locator(".run-dot")).toHaveCount(1);
    await expect(c2Pin).toHaveCSS("animation-name", "pulse-glow");
    snapshots.c2 = { ...completedC2, ...settledFixture("c2", 3) };
    Object.assign(c2Summary, fixtureSummary(snapshots.c2));
    const unread = c2.locator(".run-pin-dot.is-unread");
    await expect(unread).toHaveAttribute("data-pin-color", "coral");
    await expect(unread).toHaveCSS("animation-name", "none");
    await expect(unread).toHaveCSS("box-shadow", "none");
    await expect(unread.locator("circle")).toHaveCSS("fill", "rgb(240, 144, 130)");
    await expect(unread).toHaveCSS("width", "8px");
    assert.equal(await unread.evaluate(el => getComputedStyle(el, "::before").content), "none");
    await expect(c2.locator(".run-dot")).toHaveCount(1);
    await unread.click();
    await expect(unread).toHaveCount(0);
    await expect(c2Pin).toHaveAttribute("data-pin-color", "coral");
    await expect(c2Pin).toHaveCSS("box-shadow", "none");
    await expect(c2Pin.locator("circle")).toHaveCSS("fill", "rgb(240, 144, 130)");
    await expect(c2Pin).toHaveCSS("width", "8px");
    await expect(c2Pin).toHaveCSS("animation-name", "none");
    await page.reload({ waitUntil: "domcontentloaded" });

    // 4. Leave the restored conversation and start a new one below the pinned cards.
    await page.locator('.run-item[data-run-id="c2"].chosen:not(.is-loading)').waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").fill("Brand new conversation");
    await page.locator(".landing-screen textarea").press("Enter");
    await page.locator('.run-item[data-run-id="fresh-1"]').waitFor();
    assert.deepEqual(await cardOrder(), ["c2", "c1", "fresh-1", "c3"]);

    // 5. A follow-up promotes an unpinned conversation, without disturbing the pins.
    await page.locator('.run-item[data-run-id="c3"]').click();
    await page.locator('.run-item[data-run-id="c3"].chosen').waitFor();
    await page.locator(".chat-bubble-user").filter({ hasText: "Newest conversation" }).waitFor();
    await page.locator(".pane-bottom-chat textarea").fill("Follow up in c3");
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith("/api/control") && res.status() === 200),
      page.locator(".pane-bottom-chat textarea").press("Enter"),
    ]);
    await page.waitForFunction(() => [...document.querySelectorAll('.runs-list .run-item')].map(el => el.dataset.runId).join(',') === 'c2,c1,c3,fresh-1');
    await page.locator('.run-item[data-run-id="c1"]').click();
    await page.locator('.run-item[data-run-id="c1"].chosen').waitFor();
    await page.locator(".chat-bubble-user").filter({ hasText: "Oldest conversation" }).waitFor();
    await page.locator(".pane-bottom-chat textarea").fill("Follow up in pinned c1");
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith("/api/control") && res.status() === 200),
      page.locator(".pane-bottom-chat textarea").press("Enter"),
    ]);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('pi-n-format-v1:/mock:pi_n_run_last_sent_at'))?.c1 > 0);
    assert.deepEqual(await cardOrder(), ["c2", "c1", "c3", "fresh-1"]);

    // 6. Reload preserves pinned cards, dot colors, and the promoted order.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="c2"]').waitFor();
    assert.deepEqual(await cardOrder(), ["c2", "c1", "c3", "fresh-1"]);
    await expect(c2Pin).toHaveAttribute("data-pin-color", "coral");
    assert.equal(await c1Pin.getAttribute("data-pin-color"), "blue");

    // 7. Unpinning c2 animates its icon away and places it below remaining pinned card c1.
    await page.locator('.run-item[data-run-id="c2"]').click({ button: "right" });
    const overlap = await page.getByRole("menuitem", { name: "Unpin conversation", exact: true }).evaluate(async option => {
      option.click();
      await new Promise(requestAnimationFrame);
      const title = document.querySelector('.run-item[data-run-id="c1"] .run-title-text').getBoundingClientRect();
      return [...document.querySelectorAll(".run-group-heading")].some(heading => {
        const box = heading.getBoundingClientRect();
        return box.top < title.bottom && box.bottom > title.top && Number(getComputedStyle(heading).opacity) > 0;
      });
    });
    assert.equal(overlap, false, "a moved heading must not flash over the remaining pinned title");
    await page.waitForFunction(() => [...document.querySelectorAll(".runs-list .run-item")].map(el => el.dataset.runId).join(",") === "c1,c2,c3,fresh-1");
    await c2Pin.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("workspace and conversation cards can be reordered by dragging without accidental clicks and respect pin boundaries across reload", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "en-US", reducedMotion: "no-preference" });
  const errors = [];
  const ws1 = "/mock/drag-alpha";
  const ws2 = "/mock/drag-beta";
  const ws3 = "/mock/drag-gamma";
  const wsConfig = { ...config, repository: ws1 };
  const summaries = [
    { runId: "p1", repository: ws1, title: "Pinned One", phase: "completed", planType: "serial" },
    { runId: "p2", repository: ws1, title: "Pinned Two", phase: "completed", planType: "serial" },
    { runId: "u1", repository: ws1, title: "Unpinned One", phase: "completed", planType: "serial" },
    { runId: "u2", repository: ws1, title: "Unpinned Two", phase: "completed", planType: "serial" },
  ];
  const dragCard = async (page, sourceLocator, targetLocator, extraY = 0) => {
    const beforeCard = await sourceLocator.evaluate((el) => {
      const cardRect = el.getBoundingClientRect();
      const sidebarRect = el.closest(".sidebar").getBoundingClientRect();
      return {
        x: cardRect.left,
        y: cardRect.top,
        width: cardRect.width,
        height: cardRect.height,
        offsetX: cardRect.left - sidebarRect.left,
        rightInset: sidebarRect.right - cardRect.right,
      };
    });
    const dst = await targetLocator.boundingBox();
    const runsLabelTop = () => page.locator(".runs-label").evaluate((el) => el.offsetTop);
    const runsLabelBefore = await runsLabelTop();
    assert.ok(dst, "target card must have a bounding box");
    await page.mouse.move(beforeCard.x + beforeCard.width / 2, beforeCard.y + beforeCard.height / 2);
    await page.mouse.down();
    await page.mouse.move(dst.x + dst.width / 2, dst.y + dst.height / 2 + extraY);
    const activeSource = sourceLocator.and(page.locator(".is-drag-source"));
    assert.equal(await activeSource.count(), 1, "moving the card starts a drag without a hold");
    const dragMetrics = await activeSource.evaluate((el) => {
      const list = el.closest(".projects-list, .runs-list");
      const sidebar = el.closest(".sidebar");
      const cardRect = el.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const sidebarRect = sidebar.getBoundingClientRect();
      const scrollportRight = listRect.left + list.clientWidth;
      const sidebarInnerLeft = sidebarRect.left + sidebar.clientLeft;
      const sidebarInnerRight = sidebarRect.right - sidebar.clientLeft;
      return {
        topHeadroom: cardRect.top - listRect.top,
        bottomHeadroom: listRect.bottom - cardRect.bottom,
        leftHeadroom: cardRect.left - Math.max(listRect.left, sidebarInnerLeft),
        rightHeadroom: Math.min(scrollportRight, sidebarInnerRight) - cardRect.right,
        scrollportRightHeadroom: scrollportRight - cardRect.right,
        cardOffsetX: cardRect.left - sidebarRect.left,
        cardWidth: cardRect.width,
        scrollbarWidth: list.offsetWidth - list.clientWidth,
      };
    });
    assert.ok(
      dragMetrics.topHeadroom >= 10
      && dragMetrics.bottomHeadroom >= 10
      && Math.abs(dragMetrics.leftHeadroom - beforeCard.offsetX) < 0.5
      && Math.abs(dragMetrics.rightHeadroom - beforeCard.rightInset) < 0.5,
      `dragged card keeps both original gutters: ${JSON.stringify(dragMetrics)}`,
    );
    assert.ok(
      Math.abs(dragMetrics.cardOffsetX - beforeCard.offsetX) < 1 && Math.abs(dragMetrics.cardWidth - beforeCard.width) < 1,
      `dragged card keeps horizontal geometry: before=${JSON.stringify({ offsetX: beforeCard.offsetX, width: beforeCard.width })}, during=${JSON.stringify({ offsetX: dragMetrics.cardOffsetX, width: dragMetrics.cardWidth })}`,
    );
    const runsLabelDuring = await runsLabelTop();
    assert.ok(
      Math.abs(runsLabelDuring - runsLabelBefore) < 1,
      `drag shadow bleed does not shift sibling sections: before=${runsLabelBefore}, during=${runsLabelDuring}`,
    );
    await page.mouse.up();
    const runsLabelAfter = await runsLabelTop();
    assert.ok(
      Math.abs(runsLabelAfter - runsLabelBefore) < 1,
      `releasing drag does not shift sibling sections: before=${runsLabelBefore}, after=${runsLabelAfter}`,
    );
  };
  try {
    await context.addInitScript(({ ws1, ws2, ws3 }) => {
      if (localStorage.getItem("__drag_test_seeded")) return;
      localStorage.setItem("__drag_test_seeded", "1");
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: ws1, path: ws1, name: "Alpha", branch: "main", clean: true, lastOpened: 300 },
        { id: ws2, path: ws2, name: "Beta", branch: "main", clean: true, lastOpened: 200 },
        { id: ws3, path: ws3, name: "Gamma", branch: "main", clean: true, lastOpened: 100 },
      ]));
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_pinned_runs", JSON.stringify({ p1: "blue", p2: "yellow" }));
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_workspace_run_order", JSON.stringify({ [ws1]: ["p1", "p2", "u1", "u2"] }));
    }, { ws1, ws2, ws3 });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      const defaults = {
        bootstrap: { config: wsConfig, snapshot: empty, runs: summaries.map(s => s.runId), conversations: summaries, dataPath: "/mock", repositoryInfo: null },
        save_config: { config: body?.config ?? wsConfig, snapshot: empty, runs: summaries.map(s => s.runId), dataPath: "/mock", repositoryInfo: null },
        snapshot: empty, history: empty, snapshot_if_changed: fixturePoll(body, empty),
        repository_status: { repository: body?.repository ?? ws1, valid: true, error: null },
        detect_repository: { path: body?.repository ?? ws1, name: "Alpha", branch: "main", head: "", clean: true },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
        provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
        pi_extensions: { globalDirectory: "mock", extensions: [] },
        get_file_changes: fixtureFileChanges(body),
      };
      if (!Object.hasOwn(defaults, command)) errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ json: { result: defaults[command] ?? null } });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator('.run-item[data-run-id="u2"]').waitFor();
    const wsOrder = () => page.locator(".projects-list .project-workspace-item strong").allTextContents();
    const runOrder = () => page.locator(".runs-list .run-item").evaluateAll(items => items.map(item => item.dataset.runId));

    assert.deepEqual(await wsOrder(), ["Alpha", "Beta", "Gamma"]);
    assert.deepEqual(await runOrder(), ["p1", "p2", "u1", "u2"]);

    // 1. Drag Gamma workspace card above Alpha; active workspace remains Alpha (no accidental click).
    await dragCard(
      page,
      page.locator(".project-workspace-item", { hasText: "Gamma" }),
      page.locator(".project-workspace-item", { hasText: "Alpha" }),
      -10,
    );
    assert.deepEqual(await wsOrder(), ["Gamma", "Alpha", "Beta"]);
    assert.equal(await page.locator(".project-workspace-item.active strong").innerText(), "Alpha");

    // 2. Drag pinned card p2 above p1 -> reorders within pinned group without opening a conversation.
    await dragCard(page, page.locator('.run-item[data-run-id="p2"]'), page.locator('.run-item[data-run-id="p1"]'), -8);
    assert.deepEqual(await runOrder(), ["p2", "p1", "u1", "u2"]);
    assert.equal(await page.locator(".run-item.chosen").count(), 0);

    // 3. Drag unpinned card u2 all the way up past p2 -> clamped strictly below pinned group (moves above u1 only).
    await dragCard(page, page.locator('.run-item[data-run-id="u2"]'), page.locator('.run-item[data-run-id="p2"]'), -12);
    assert.deepEqual(await runOrder(), ["p2", "p1", "u2", "u1"]);
    assert.equal(await page.locator(".run-item.chosen").count(), 0);

    // 4. Escape mid-drag cancels cleanly without committing.
    const u1Box = await page.locator('.run-item[data-run-id="u1"]').boundingBox();
    const u2Box = await page.locator('.run-item[data-run-id="u2"]').boundingBox();
    await page.mouse.move(u1Box.x + u1Box.width / 2, u1Box.y + u1Box.height / 2);
    await page.mouse.down();
    await page.mouse.move(u2Box.x + u2Box.width / 2, u2Box.y + u2Box.height / 2 - 8, { steps: 6 });
    assert.equal(await page.locator('.run-item[data-run-id="u1"].is-drag-source').count(), 1);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.deepEqual(await runOrder(), ["p2", "p1", "u2", "u1"]);

    // 5. Reload persists both dragged workspace order and dragged conversation order.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="u1"]').waitFor();
    assert.deepEqual(await wsOrder(), ["Gamma", "Alpha", "Beta"]);
    assert.deepEqual(await runOrder(), ["p2", "p1", "u2", "u1"]);

    // 6. When a list overflows (with or without classic scrollbars), right shadow headroom stays symmetric.
    await page.setViewportSize({ width: 1280, height: 390 });
    await page.waitForFunction(() => {
      const list = document.querySelector(".projects-list");
      return list && list.scrollHeight > list.clientHeight && list.getAnimations().length === 0;
    });
    await dragCard(
      page,
      page.locator(".project-workspace-item", { hasText: "Alpha" }),
      page.locator(".project-workspace-item", { hasText: "Gamma" }),
      -8,
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("ambienthook runs appear below pinned conversations exactly once", async () => {
  const { page, context } = await openApp(async (route, command) => {
    if (command === "bootstrap") {
      const conversations = ["a", "b"].map(runId => ({ runId, repository, title: runId, phase: "completed", planType: "serial" }));
      await route.fulfill({ json: { result: { config, snapshot: empty, runs: ["a", "b"], conversations,
        dataPath: "/mock", repositoryInfo: null, supportsAmbientHooks: true } } });
      return true;
    }
    if (command === "ambient_hook_runs") {
      await route.fulfill({ json: { result: { hasHooks: true, runs: [
        { runId: "a", name: "Build", lastWakeAt: Date.now() }, { runId: "new-hook", name: "Ambient Hook" },
      ] } } });
      return true;
    }
    return false;
  });
  try {
    await page.getByRole("heading", { name: "Ambient Hook", exact: true }).waitFor();
    await page.locator('.run-item[data-run-id="a"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin conversation", exact: true }).click();
    await page.getByRole("heading", { name: "Pinned", exact: true }).waitFor();
    const status = page.locator('[data-run-id="a"] .run-hook-status');
    await expect(status).toHaveCSS("transition-duration", "0s");
    const pin = await status.locator(".run-pin-dot").boundingBox();
    const clock = await status.getByRole("img", { name: "Triggered by Ambient Hook" }).boundingBox();
    assert.ok(clock.x + clock.width < pin.x, "the clock leaves room for the pin even with reduced motion");
    assert.deepEqual((await page.locator(".run-group-heading").allTextContents()).slice(0, 2), ["Pinned", "Ambient Hook"]);
    assert.deepEqual(await page.locator(".runs-list .run-item").evaluateAll(items => items.map(item => item.dataset.runId)), ["a", "new-hook", "b"]);
  } finally { await context.close(); }
});

test("ambienthook wakes join Today and the clock slides aside for the running pulse", async () => {
  const start = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const lastWakeAt = Date.now();
  const { page, context, errors } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { hasHooks: true, runs: [
      { runId: "a", name: "Ambient Hook", lastWakeAt },
      { runId: "b", name: "Ambient Hook" },
      { runId: "fresh", name: "Long review title ".repeat(8), lastWakeAt },
    ] };
    else if (command === "snapshot_if_changed" && body.runId === "fresh") {
      await start.promise;
      if (body.version) await finish.promise;
      const phase = body.version ? "completed" : "running";
      result = { version: phase, snapshot: { ...snapshot("fresh", "Long review title ".repeat(8)), ...(body.version ? settledFixture("fresh", 2) : runFixture("fresh", 1, { live: true, active: true })), phase } };
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  }, "en", "no-preference");
  try {
    const card = page.locator('[data-run-id="fresh"]');
    const clock = card.getByRole("img", { name: "Triggered by Ambient Hook" });
    await expect(clock).toBeVisible();
    await expect(page.locator('[data-run-id="a"] .run-hook-status')).toHaveCount(1);
    await expect(page.locator('[data-run-id="b"] .run-hook-status')).toHaveCount(0);
    assert.deepEqual(await page.locator(".runs-list .run-group-heading, .runs-list .run-item")
      .evaluateAll(items => items.map(item => item.dataset.runId ?? item.textContent)), ["Ambient Hook", "b", "Today", "fresh", "a"]);
    const center = locator => locator.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left + rect.width / 2;
    });
    const idle = await center(clock);
    assert.ok(Math.abs(idle - await center(page.locator(".runs-label .sidebar-add-btn"))) < 1);
    await clock.evaluate(el => {
      window.clockFrames = [];
      function sample() {
        const rect = el.getBoundingClientRect();
        window.clockFrames.push(rect.left + rect.width / 2);
        window.clockFrame = requestAnimationFrame(sample);
      }
      sample();
    });
    start.resolve();
    const pulse = card.locator(".running-pulse");
    await expect(pulse).toBeVisible();
    await expect.poll(() => center(clock)).toBeCloseTo(idle - 18, 1);
    assert.ok(Math.abs(await center(pulse) - idle) < 0.5);
    const frames = await page.evaluate(() => {
      cancelAnimationFrame(window.clockFrame);
      return window.clockFrames;
    });
    assert.ok(frames.some(x => x > idle - 17 && x < idle - 1), `clock jumped: ${frames}`);
    finish.resolve();
    await expect(pulse).toHaveCount(0);
    const unread = card.locator(".run-dot.is-unread");
    await expect(unread).toBeVisible();
    await expect.poll(() => center(clock)).toBeCloseTo(idle - 18, 1);
    await expect.poll(async () => (await unread.boundingBox())?.width).toBeCloseTo(8, 1);
    await unread.evaluate(dot => {
      const slot = dot.closest(".run-dot-slot");
      window.unreadFrames = [];
      function sample() {
        if (!dot.isConnected) return;
        window.unreadFrames.push([Number(getComputedStyle(slot).opacity), dot.getBoundingClientRect().width]);
        requestAnimationFrame(sample);
      }
      sample();
    });
    await card.click();
    await expect(unread).toHaveCount(0);
    const unreadFrames = await page.evaluate(() => window.unreadFrames);
    assert.ok(unreadFrames.some(([opacity, width]) => opacity > 0 && opacity < 1 && width > 0 && width < unreadFrames[0][1]),
      `unread dot should shrink and fade before removal: ${JSON.stringify(unreadFrames)}`);
    await expect.poll(() => center(clock)).toBeCloseTo(idle, 1);
    assert.deepEqual(errors, []);
  } finally {
    start.resolve();
    finish.resolve();
    await context.close();
  }
});

function hookDraft(currentMode, root = "/data") {
  const separator = root.includes("\\") ? "\\" : "/";
  const dir = [root, "ambient-hooks", "owner", "hook-123"].join(separator);
  const path = name => dir + separator + name;
  return {
    dataRoot: root, definitionPath: path("hook.json"), checkCommand: "pi-n --check-hook 1421 hook-123",
    scriptsDirectory: path("scripts"), localData: path("localData"), referenceDirectory: path("reference"),
    currentRunId: currentMode ? "b" : undefined, currentMode,
  };
}

const hookBootstrap = { config, snapshot: empty, dataPath: "/data", supportsAmbientHooks: true,
  runs: ["a", "b"], conversations: ["a", "b"].map(runId => ({ runId, repository, title: runId, phase: "completed", planType: "serial" })) };

async function expectHookActionAligned(page, manage) {
  const more = await manage.locator("svg").boundingBox();
  const add = await page.locator(".runs-label .sidebar-add-btn").boundingBox();
  assert.ok(Math.abs(more.x + more.width / 2 - (add.x + add.width / 2)) < 1);
}

test("ambienthook manager aligns with Add, filters by Hook and preserves the group", async () => {
  const hooks = [
    { id: "review", name: "Review PR", status: "active", authorRunId: "b", activity: [
      { event: "review.requested", at: 1705000000, status: "submitted", runId: "a" },
    ] },
    { id: "watch", name: "Watch CI", status: "invalid", error: "Missing script", authorRunId: "b" },
    { id: "done", name: "One time", status: "finished", authorRunId: null },
  ];
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: [{ runId: "b", name: "Ambient Hook" }], hasHooks: true };
    else if (command === "ambient_hook_list") result = hooks;
    else if (command === "ambient_hook_artifacts") result = [{ ...hooks[0], directory: "/data/review",
      files: ["/data/review/hook.json"], truncated: false }];
    else if (command === "ambient_hook_pause") {
      hooks[0].status = body.paused ? "paused" : "active";
      result = { paused: body.paused };
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const heading = page.getByRole("heading", { name: "Ambient Hook", exact: true });
    const toggle = heading.getByRole("button", { name: "Ambient Hook", exact: true });
    const manage = heading.getByRole("button", { name: "Manage Ambient Hooks" });
    await expect(manage).toHaveCSS("opacity", "0");
    await toggle.hover();
    await expect(manage).toHaveCSS("opacity", "1");
    await expectHookActionAligned(page, manage);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    assert.ok(!calls.some(call => call.command === "ambient_hook_list"));
    await manage.click();
    const dialog = page.getByRole("dialog", { name: "Manage Ambient Hooks" });
    const review = dialog.getByRole("region", { name: "Review PR" });
    await expect(dialog.getByRole("region")).toHaveCount(3);
    assert.equal(calls.find(call => call.command === "ambient_hook_list").body.repository, repository);
    await expect(dialog.getByRole("region", { name: "One time" }).getByRole("button", { name: "Resume" })).toHaveCount(0);
    await dialog.getByRole("button", { name: /^Needs attention/ }).click();
    await expect(dialog.getByRole("region")).toHaveCount(1);
    await expect(dialog).toContainText("Missing script");
    await dialog.getByRole("button", { name: /^All/ }).click();
    const search = dialog.getByRole("searchbox");
    await search.fill("REVIEW");
    await expect(dialog.getByRole("region")).toHaveCount(1);
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await review.getByRole("button", { name: "Pause" }).click();
    await expect(review.getByRole("status")).toHaveText("Paused");
    await review.getByRole("button", { name: "Resume" }).click();
    await expect(review.getByRole("status")).toHaveText("Enabled");
    assert.deepEqual(calls.filter(c => c.command === "ambient_hook_pause").map(c => [c.body.hookId, c.body.paused]),
      [["review", true], ["review", false]]);
    await review.getByRole("button", { name: "Review PR", exact: true }).click();
    await expect(review).toContainText("review.requested");
    await expect(review.getByRole("button", { name: "Sent to conversation" })).toBeVisible();
    assert.ok(!calls.some(c => c.command === "ambient_hook_artifacts"));
    await review.getByRole("button", { name: "View files" }).click();
    await expect(review).toContainText("hook.json");
    assert.deepEqual(calls.find(c => c.command === "ambient_hook_artifacts").body.hookIds, ["review"]);
    await dialog.getByRole("button", { name: "New Hook", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "New Ambient Hook" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog.getByRole("button", { name: "New Hook", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(manage).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await manage.press("Enter");
    await review.getByRole("button", { name: "Review PR", exact: true }).click();
    await review.getByRole("button", { name: "Open authoring conversation" }).click();
    await expect(dialog).toHaveCount(0);
    await page.locator(".app-shell:not(.landing-active)").waitFor();
    await toggle.click();
    await expect(page.locator('.run-item[data-run-id="b"]')).toHaveAttribute("aria-current", "true");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("ambienthook manager refreshes empty projects, reports stale state and opens the delivered conversation", async () => {
  const hook = { id: "check", name: "检查发布", status: "active", authorRunId: "b", activity: [
    { event: "release", status: "submitted", runId: "a", at: 1712419200 },
  ] };
  let result = [];
  const { context, page, calls, errors } = await openApp(async (route, command) => {
    if (command === "bootstrap") await route.fulfill({ json: { result: hookBootstrap } });
    else if (command === "ambient_hook_runs") await route.fulfill({ json: { result: { runs: [{ runId: "b", name: "Ambient Hook" }], hasHooks: true } } });
    else if (command === "ambient_hook_list") {
      if (result) await route.fulfill({ json: { result } });
      else await route.fulfill({ status: 400, json: { error: "Unavailable" } });
    } else return false;
    return true;
  }, "zh-CN");
  try {
    await page.getByRole("heading", { name: "Ambient Hook" }).hover();
    await page.getByRole("button", { name: "管理 Ambient Hook" }).click();
    const dialog = page.getByRole("dialog", { name: "管理 Ambient Hook" });
    await expect(dialog).toContainText("此项目暂无 Hook");
    await expect(dialog.locator(".hook-manager-empty svg")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "刷新" })).toHaveCount(0);
    result = [hook];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const disclosure = dialog.getByRole("button", { name: "检查发布", exact: true });
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const original = await disclosure.elementHandle();
    for (const name of [/^已启用/, /^全部/]) {
      const filter = dialog.getByRole("button", { name });
      await filter.click();
      await expect(filter).toHaveAttribute("aria-pressed", "true");
      assert.ok(await original.evaluate(button => button.isConnected), "Identical results should not remount the Hook");
    }
    const pause = dialog.getByRole("button", { name: "暂停", exact: true });
    await expect(pause).toBeEnabled();
    result = null;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(dialog.getByRole("alert")).toContainText("无法加载 Hook");
    await expect(dialog).toContainText("状态未知");
    await expect(pause).toBeDisabled();
    result = [hook];
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(pause).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 650 });
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await dialog.getByRole("button", { name: "已发送至对话" }).click();
    await expect(dialog).toHaveCount(0);
    await page.setViewportSize({ width: 1250, height: 720 });
    await expect(page.locator('.run-item[data-run-id="a"]')).toHaveAttribute("aria-current", "true");
    assert.ok(!calls.some(call => call.command === "ambient_hook_pause"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("ambienthook manager keeps orphaned Hooks reachable, slides between filters and confirms scoped deletion", async () => {
  const hooks = [
    { id: "orphan", name: "Review", status: "paused", authorRunId: null },
    { id: "other", name: "One time", status: "finished", authorRunId: null },
  ];
  let failure = "busy";
  const { context, page, calls, errors } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: [], hasHooks: hooks.length > 0 };
    else if (command === "ambient_hook_list") result = hooks;
    else if (command === "ambient_hook_delete") {
      if (failure) {
        if (failure === "busy") await route.fulfill({ json: { result: { deleted: false, busy: true } } });
        else await route.fulfill({ status: 400, json: { error: "Unavailable" } });
        return true;
      }
      hooks.splice(hooks.findIndex(hook => hook.id === body.hookId), 1);
      result = { deleted: true };
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  }, "en", "no-preference");
  try {
    const manage = page.getByRole("button", { name: "Manage Ambient Hooks" });
    await expectHookActionAligned(page, manage);
    await manage.click();
    const dialog = page.getByRole("dialog", { name: "Manage Ambient Hooks" });
    const orphan = dialog.getByRole("region", { name: "Review" });
    await expect(orphan).toBeVisible();
    const paused = dialog.getByRole("button", { name: /^Paused/ });
    const positions = await paused.evaluate(async button => {
      const x = () => Math.round(button.parentElement.querySelector("i").getBoundingClientRect().left);
      const samples = new Set([x()]);
      button.click();
      const start = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        samples.add(x());
      } while (performance.now() - start < 380);
      return [...samples];
    });
    assert.ok(positions.length > 3, `Expected intermediate underline positions, got ${positions}`);
    await orphan.getByRole("button", { name: "Review", exact: true }).click();
    await expect(orphan).toContainText("Authoring conversation deleted or unavailable");
    await expect(orphan.getByRole("button", { name: "Open authoring conversation" })).toHaveCount(0);
    const trash = orphan.getByRole("button", { name: /Delete Hook/ });
    const confirm = page.getByRole("alertdialog", { name: "Delete Hook" });
    await trash.click();
    await expect(confirm).toContainText("Review");
    await expect(confirm).toContainText("entire directory, including configuration, scripts, outputs and local data");
    await expect(confirm).toContainText("Conversations and files outside that directory are not affected");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trash).toBeFocused();
    assert.ok(!calls.some(c => c.command === "ambient_hook_delete"));
    await trash.click();
    await confirm.getByRole("button", { name: "Delete Hook" }).click();
    await expect(orphan.getByRole("alert")).toContainText("processing an event");
    failure = "locked";
    await trash.click();
    await confirm.getByRole("button", { name: "Delete Hook" }).click();
    await expect(orphan.getByRole("alert")).toContainText("Could not delete");
    failure = null;
    await trash.click();
    await confirm.getByRole("button", { name: "Delete Hook" }).click();
    await expect(orphan).toHaveCount(0);
    assert.deepEqual(calls.filter(c => c.command === "ambient_hook_delete").map(c => [c.body.repository, c.body.hookId]),
      [[repository, "orphan"], [repository, "orphan"], [repository, "orphan"]]);
    await dialog.getByRole("button", { name: /^All/ }).click();
    await dialog.getByRole("button", { name: /Delete Hook.*One time/ }).click();
    await confirm.getByRole("button", { name: "Delete Hook" }).click();
    await expect(dialog).toContainText("No Hooks in this project yet");
    await expect(dialog.locator(".hook-manager-empty svg")).toHaveCount(0);
    await expect(manage).toHaveCount(0);
    assert.ok(!calls.some(c => c.command === "delete_run"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("ambienthook tools menu starts Direct and lists only generated artifacts", async () => {
  const directory = "/data/ambient-hooks/owner/hook-123";
  const files = [`${directory}/hook.json`];
  let author;
  let finishTurn;
  const writing = new Promise(resolve => { finishTurn = resolve; });
  const finalPage = Promise.withResolvers();
  const content = JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Hook saved." } }) + "\n";
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = {runs: author ? [{ runId: "author", name: "Ambient Hook" }] : [], hasHooks: !!author};
    else if (command === "history" && body.runId === "author") result = body.view === "sidebar"
      ? { firstPrompt: author.originalGoal.slice(0, 512).trimEnd() + "…", updatedAt: Date.now() } : author;
    else if (command === "ambient_hook_draft") result = hookDraft();
    else if (command === "ambient_hook_artifacts") result = [{ id: "hook-123",status:"active", directory, files, truncated: false }];
    else if (command === "get_execution_output") {
      await finalPage.promise;
      result = { runId: "author", executionId: "create-hook", content, startOffset: 0, nextOffset: content.length,
        totalBytes: content.length, complete: true, status: "completed" };
    } else if (command === "start_direct") {
      await writing;
      author = { ...snapshot("author", body.goal),
        originalGoal: body.goal, graph: { nodes: [{ id: "task", task: body.goal }], edges: [] },
        nodes: { task: { status: "completed", revision: 1 } },
        executions: [{ id: "create-hook", node: "task", startedAt: 1, completedAt: 2, status: "completed", outputBytes: content.length }] };
      await route.fulfill({ json: { result: author } });
      return true;
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const input = page.locator(".landing-screen textarea");
    await input.fill("Keep my unrelated draft");
    const button = name => page.getByRole("button", { name, exact: true });
    const tools = page.getByTestId("composer-tools");
    await tools.click();
    const hook = page.getByRole("menuitem", { name: "New Ambient Hook" });
    await hook.hover();
    await expect(hook.locator(".composer-tool-tip")).toHaveCSS("opacity", "1");
    await page.keyboard.press("End");
    await expect(hook.locator(".composer-tool-tip")).toHaveCSS("opacity", "1");
    await hook.click();
    const idea = page.getByRole("textbox", { name: "When should Pi act, and what should it do?" });
    await expect(page.getByRole("dialog").getByRole("textbox")).toHaveCount(1);
    await expect(page.getByRole("dialog").locator("form")).toBeFocused();
    await expect(idea).not.toBeFocused();
    await expect(hook).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(tools).toBeFocused();
    assert.ok(!calls.some(c => c.command === "ambient_hook_draft"));
    await tools.click();
    await hook.click();
    await expect(button("Use an example")).toHaveCount(0);
    const create = button("Create Hook");
    await expect(create).toBeDisabled();
    const restingBorder = await idea.evaluate(el => getComputedStyle(el).borderColor);
    await idea.click();
    await expect(idea).toBeFocused();
    await expect(idea).toHaveCSS("border-color", restingBorder);
    await expect(idea).toHaveCSS("outline-style", "none");
    await expect(idea).toHaveCSS("box-shadow", "none");
    await idea.fill("Temporary draft");
    await idea.press("Escape");
    const discard = page.getByRole("alertdialog", { name: "Discard this Hook draft?" });
    await discard.getByRole("button", { name: "Cancel" }).click();
    await expect(idea).toBeFocused();
    await expect(idea).toHaveValue("Temporary draft");
    await page.locator(".ambient-hook-backdrop").click({ position: { x: 10, y: 10 } });
    await discard.getByRole("button", { name: "Discard draft" }).click();
    await expect(tools).toBeFocused();
    await tools.click();
    await hook.click();
    await expect(idea).toHaveValue("");
    await idea.fill("  \n ");
    await expect(create).toBeDisabled();
    const description = "When a test fails:\nAppend @@TARGET@@ and $1 to a file";
    await idea.fill(description);
    const target = page.getByRole("combobox", { name: "When triggered" });
    await expect(target).toHaveText("Follow description");
    await expect(page.getByRole("dialog").locator("select")).toHaveCount(0);
    await target.click();
    const list = page.getByRole("listbox", { name: "When triggered" });
    await expect(list.getByRole("option", { selected: true })).toHaveText("Follow description");
    await expect(list.getByRole("option", { name: /Continue this/ })).toHaveCount(0);
    await expect(list.getByRole("option", { name: "Custom" })).toHaveCount(0);
    await expect(target).toHaveCSS("outline-style", "none");
    const menuBox = await list.boundingBox();
    assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= page.viewportSize().height);
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(target).toBeFocused();
    await target.click();
    await list.getByRole("option", { name: "Choose a conversation" }).click();
    await expect(target).toHaveCSS("outline-style", "none");
    await expect(create).toBeDisabled();
    const search = page.getByRole("searchbox");
    await search.fill("not found");
    await expect(search).toHaveCSS("outline-style", "none");
    await expect(page.locator(".ambient-hook-picker")).toHaveCSS("box-shadow", "none");
    await expect(page.getByText("No other conversations found.")).toBeVisible();
    await search.fill("a");
    await search.press("Enter");
    await expect(create).toBeEnabled();
    await expect(page.getByRole("button", { name: "Change conversation: a" })).toBeVisible();
    await target.click();
    await idea.click();
    await expect(list).toHaveCount(0);
    await target.press("Home");
    await page.keyboard.press("Enter");
    await expect(target).toHaveText("Follow description");
    await expect(create).toBeEnabled();
    await target.press("Space");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(target).toHaveText("Script only");
    assert.ok(!calls.some(c => ["ambient_hook_draft", "start_direct", "plan_goal_stream", "ambient_hook_artifacts"].includes(c.command)));
    await create.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const card = page.getByRole("region", { name: "Ambient Hook artifacts" });
    await expect(page.locator(".serial-turns-container .workspace-details[data-working]")).toBeVisible();
    await expect(card).toHaveCount(0);
    assert.ok(!calls.some(c => c.command === "ambient_hook_artifacts"));
    finishTurn();
    // A completed snapshot may beat the writer's final output, even on the opening turn.
    await expect(page.locator('[data-execution-id="create-hook"][aria-busy="true"]')).toHaveCount(1);
    await expect(card).toHaveCount(0);
    assert.ok(!calls.some(c => c.command === "ambient_hook_artifacts"));
    finalPage.resolve();
    await expect(card).toContainText("1 file");
    await expect(page.locator(".workspace-details:not([data-working]) + .ambient-artifacts")).toBeVisible();
    await expect(card.locator("[title]")).toHaveCount(0);
    const column = await page.locator(".chat-messages-stream").boundingBox();
    const artifacts = await card.boundingBox();
    assert.ok(artifacts.width < column.width);
    const center = box => box.x + box.width / 2;
    assert.ok(Math.abs(center(artifacts) - center(column)) < 1, "the narrower card stays centered in the transcript");
    assert.equal(calls.filter(c => c.command === "ambient_hook_draft").length, 1);
    const plans = calls.filter(c => c.command === "start_direct");
    assert.equal(plans.length, 1);
    assert.equal(plans[0].body.mode, undefined);
    assert.ok(!calls.some(c => c.command === "plan_goal_stream"));
    assert.ok(plans[0].body.goal.startsWith(`Ambient Hook · ${description}\nTarget conversation: Run the script only. Do not wake an agent.`));
    assert.doesNotMatch(plans[0].body.goal, /that source conversation/);
    const bubble = page.locator(".chat-bubble-user").first();
    await expect(bubble).toContainText("Append @@TARGET@@ and $1 to a file");
    await expect(bubble).not.toContainText("Ambient Hook ·");
    assert.ok(!(await bubble.innerText()).includes(directory));
    await expect(bubble.getByRole("button", { name: "View full prompt" })).toHaveCount(0);
    await expect(bubble).not.toContainText("PI_N_LOCAL_DATA");
    assert.ok(plans[0].body.goal.includes(`${directory}/hook.json`));
    assert.deepEqual(calls.find(c => c.command === "ambient_hook_artifacts").body.hookIds, ["hook-123"]);
    assert.doesNotMatch(await card.innerText(), /scripts|connection\.json|hook-status|reference/);
    files.push(`${directory}/scripts/tools/collect stats.py`);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(card).toContainText("2 files");
    await expect(card.getByRole("button", { name: "Refresh" })).toHaveCount(0);
    await card.getByRole("button", { name: "2 files" }).click();
    await button("Copy path: scripts/tools/collect stats.py").click();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [files[1]]);
    await expect(page.getByRole("heading", { name: "Ambient Hook", exact: true })).toBeVisible();
    const writer = page.locator('.run-item[data-run-id="author"]');
    await expect(writer).toHaveCount(1);
    await expect(writer).not.toContainText("hook.json");
    await expect(writer).not.toContainText("Ambient Hook ·");
    await writer.hover();
    await expect(page.getByRole('tooltip')).toContainText('Append @@TARGET@@ and $1');
    await expect(page.getByRole('tooltip')).not.toContainText('hook.json');
    await expect(page.getByRole('tooltip')).not.toContainText('Ambient Hook ·');
    await writer.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
    await page.waitForFunction(() => window.copiedTexts.length === 2);
    assert.equal(await page.evaluate(() => window.copiedTexts[1]),
      `${description}\nTarget conversation: Run the script only. Do not wake an agent.`);
    await page.locator('.run-item[data-run-id="a"]').click();
    await expect(card).toHaveCount(0);
    await button("New conversation").click();
    await expect(input).toHaveValue("Keep my unrelated draft");
  } finally { finishTurn(); finalPage.resolve(); await context.close(); }
});

test("ambienthook requires an explicit choice for matching conversation titles", async () => {
  const ids = ["feedcafe-a123-4000-a000-000000000001", "feedcafe-b123-4000-a000-000000000002"];
  const title = "Same title";
  const extra = [...ids, "outside"].map(runId => ({ ...hookBootstrap.conversations[0], runId,
    repository: runId === "outside" ? "/other" : repository, title }));
  const { context, page, calls } = await openApp(async (route, command, body) => {
    if (command === "start_direct") {
      await route.fulfill({ json: { result: snapshot("author", body.goal) } });
      return true;
    }
    const results = {
      bootstrap: { ...hookBootstrap, runs: [...hookBootstrap.runs, ...extra.map(row => row.runId)],
        conversations: [...hookBootstrap.conversations, ...extra] },
      ambient_hook_runs: { runs: [], hasHooks: false }, ambient_hook_draft: hookDraft(), ambient_hook_artifacts: [],
    };
    if (!Object.hasOwn(results, command)) return false;
    await route.fulfill({ json: { result: results[command] } });
    return true;
  });
  try {
    await page.getByTestId("composer-tools").click();
    await page.getByRole("menuitem", { name: "New Ambient Hook" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("Notify on changes.");
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "Choose a conversation" }).click();
    const search = dialog.getByRole("searchbox");
    const create = dialog.getByRole("button", { name: "Create Hook" });
    await search.fill(title);
    const options = dialog.getByRole("button", { name: /^Same title · ID / });
    await expect(options).toHaveCount(2);
    await expect(options.first()).toContainText("ID feedcafe-");
    await expect(dialog).not.toContainText("outside");
    await expect(dialog).not.toContainText(ids[1]);
    await search.press("Enter");
    await expect(options.first()).toBeFocused();
    await expect(create).toBeDisabled();
    assert.ok(!calls.some(c => c.command === "ambient_hook_draft"));
    await dialog.getByRole("button", { name: "Same title · ID feedcafe-b", exact: true }).click();
    const selected = dialog.getByRole("button", { name: "Change conversation: Same title · ID feedcafe-b", exact: true });
    await expect(selected).toContainText("ID feedcafe-b");
    await selected.click();
    await search.fill(ids[1]);
    await search.press("Enter");
    await expect(selected).toBeVisible();
    const request = page.waitForRequest("**/api/start_direct");
    await create.click();
    const { goal } = (await request).postDataJSON();
    assert.ok(goal.includes(`Continue an existing conversation (ID: ${ids[1]})`));
    assert.ok(!goal.includes(ids[0]));
  } finally { await context.close(); }
});

test("ambienthook status, activity and edits stay with the selected Hook", async () => {
  const directory = "/data/ambient-hooks/owner/hook-123";
  const definition = `${directory}/hook.json`;
  const goal = `Ambient Hook · Check CI\n\n---\n\nhook.json: ${definition}\nPI_N_LOCAL_DATA`;
  const writer = { ...snapshot("b", goal),
    originalGoal: goal, graph: { nodes: [{ id: "task", task: goal }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } } };
  let acknowledge;
  const pending = new Promise(resolve => { acknowledge = resolve; });
  const checkCommand = "'/Pi n/pi-n' --check-hook 12345 hook-123";
  const group = { id: "hook-123", name: "CI review", directory, files: [definition], checkCommand, status: "active", activity: [
    { event: "ci.failed", at: 1705000000, status: "submitted", runId: "a" },
    { event: "ci.changed", at: 1704000000, status: "ignored" },
    { event: "ci.done", at: 1703000000, status: "failed", error: "Script timed out" },
  ], listenerRuntime: [
    { index: 0, state: "restarting", restarts: 1 },
    { index: 1, state: "running", issue: "invalid-line", invalidLines: 1, restarts: 0 },
  ] };
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: [{ runId: "b", name: "Ambient Hook" }], hasHooks: true };
    else if (command === "ambient_hook_artifacts") result = [group];
    else if (command === "ambient_hook_pause") {
      assert.equal(body.repository, repository);
      assert.equal(body.hookId, group.id);
      group.status = body.paused ? "paused" : "active";
      if (!body.paused) group.listenerRuntime = [];
      result = { paused: body.paused };
    } else if (["history", "snapshot", "load_run", "control"].includes(command) && body.runId === "b") {
      if (body.instruction === "Keep my message") await pending;
      if (body.action === "intervene") {
        const sequence = writer.eventCursor + 2;
        Object.assign(writer, runFixture(writer.runId, sequence));
        writer.events = [...writer.events, { type: "invalidated", human: true, sequence, timestamp: sequence,
          target: "task", request_id: body.requestId, instruction: body.instruction }];
      }
      result = writer;
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  }, "en", "no-preference");
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    const card = page.getByRole("region", { name: "Ambient Hook artifacts" });
    const action = name => card.getByRole("button", { name, exact: true });
    await expect(card).toContainText("CI review");
    await expect(card).toContainText("Enabled");
    await expect(card).toContainText("Listener 1: Process exited. Restarting.");
    await expect(card).toContainText("Listener 2: Invalid output");
    await expect(card).not.toContainText(directory);
    await expect(action("Sent to conversation")).toBeVisible();
    await page.setViewportSize({ width: 1080, height: 472 });
    const toggleAnimated = async name => {
      await expect(action(name)).toBeEnabled();
      const heights = await action(name).evaluate(async button => {
        const card = button.closest(".ambient-artifacts");
        const sizes = new Set([card.offsetHeight]);
        button.click();
        const start = performance.now();
        do {
          await new Promise(requestAnimationFrame);
          sizes.add(card.offsetHeight);
        } while (performance.now() - start < 450);
        return [...sizes];
      });
      assert.ok(heights.length > 2, `${name} should animate through intermediate heights: ${heights}`);
    };
    const composer = page.locator(".pane-bottom-chat");
    const waitAboveComposer = async locator => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const box = await locator.boundingBox();
        const composerBox = await composer.boundingBox();
        if (box && composerBox && box.y + box.height <= composerBox.y + 1) return;
        await page.waitForTimeout(25);
      }
    };
    await toggleAnimated("Recent activity");
    await expect(card).toContainText("Skipped without waking an agent");
    await expect(card).toContainText("Script timed out");
    await expect(card.locator("[title]")).toHaveCount(0);
    await waitAboveComposer(card);
    const expanded = await card.boundingBox();
    assert.ok(expanded.y + expanded.height <= (await composer.boundingBox()).y + 1);
    await toggleAnimated("Recent activity");
    await toggleAnimated("1 file");
    await expect(card).toContainText(definition.split("/").at(-1));
    await toggleAnimated("1 file");
    await action("Pause").click();
    await expect(card).toContainText("Paused");
    await expect(card).not.toContainText("Listener 2");
    await toggleAnimated("Edit rule");
    const editorField = card.getByRole("textbox");
    await waitAboveComposer(editorField);
    const editor = await editorField.boundingBox();
    assert.ok(editor.y + editor.height <= (await composer.boundingBox()).y + 1);
    await page.setViewportSize({ width: 1280, height: 720 });
    await card.getByRole("textbox").fill("Keep it paused");
    await card.getByRole("textbox").press("Control+Enter");
    await expect.poll(() => writer.events.length).toBe(1);
    await expect(card.getByRole("textbox")).toHaveCount(0);
    assert.ok(writer.events[0].instruction.includes("Keep the Hook paused"));
    assert.ok(writer.events[0].instruction.includes("validation and hint"));
    await expect(card).toContainText("Paused");
    assert.equal(calls.filter(c => c.command === "ambient_hook_pause").length, 1);
    await action("Resume").click();
    await expect(card).toContainText("Enabled");
    await expect(card).not.toContainText("Listener 1");
    const draft = page.locator(".pane-bottom-chat textarea").first();
    await draft.fill("Keep my message");
    await action("Edit rule").click();
    const edit = card.getByRole("textbox");
    await expect(edit).toBeFocused();
    await expect(edit).toHaveCSS("outline-style", "none");
    await expect(edit).toHaveCSS("box-shadow", "none");
    await edit.fill("Weekdays only");
    await edit.press("Control+Enter");
    await expect.poll(() => writer.events.length).toBe(2);
    await expect(edit).toHaveCount(0);
    assert.ok(writer.events[1].instruction.includes(`hook.json: ${definition}`));
    assert.match(writer.events[1].instruction, /path and hint.*listener transports/);
    assert.ok(!writer.events[1].instruction.includes("Keep the Hook paused"));
    assert.ok(writer.events[1].instruction.endsWith(`\n${checkCommand}`));
    await expect(page.locator(".chat-bubble-user").last()).not.toContainText("--check-hook");
    await expect(page.locator(".chat-bubble-user").last()).toContainText("Edit rule: Weekdays only");
    await expect(page.locator(".chat-bubble-user").last()).not.toContainText(directory);
    await expect(draft).toHaveValue("Keep my message");
    assert.ok(!calls.some(c => c.command === "ambient_hook_draft"));
    // A Hook can finish while an edit form is open. The terminal state must
    // supersede stale errors and controls while retaining files and receipts.
    await action("Edit rule").click();
    await edit.fill("Unsent change");
    group.status = "finished";
    group.listenerRuntime = [{ index: 0, state: "restarting", restarts: 1 }];
    group.error = "Outdated warning";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(card.getByRole("status")).toHaveText("Completed");
    await expect(card).toContainText("This Hook no longer accepts events. Create a new Hook to run it again.");
    await expect(card).not.toContainText("Outdated warning");
    await expect(card).not.toContainText("Listener 1");
    await expect(edit).toHaveCount(0);
    for (const name of ["Edit rule", "Pause", "Resume"]) await expect(action(name)).toHaveCount(0);
    assert.equal(writer.events.length, 2);
    assert.equal(calls.filter(c => c.command === "ambient_hook_pause").length, 2);

    // The previous card must disappear before the next turn is acknowledged.
    const sent = page.waitForRequest("**/api/control");
    await draft.press("Enter");
    await sent;
    try {
      await expect(card).toHaveCount(0);
    } finally { acknowledge(); }
    await expect(card).toContainText("CI review");
    assert.equal(writer.events.at(-1).instruction, "Keep my message");
    await action("1 file").click();
    await expect(card).toContainText("hook.json");
    await action("Recent activity").click();
    await expect(card).toContainText("ci.failed");
    await action("Sent to conversation").click();
    await expect(card).toHaveCount(0);
  } finally { await context.close(); }
});

test("ambienthook concurrent confirmations stay with their own cards", async () => {
  const groups = ["first", "second"].map(id => {
    const directory = `/data/ambient-hooks/owner/${id}`;
    return { id, name: id, directory, status: "active", files: [`${directory}/hook.json`] };
  });
  const prompt = group => `Ambient Hook · ${group.name}\n\n---\n\nhook.json: ${group.files[0]}`;
  const goal = prompt(groups[0]);
  const writer = { ...snapshot("b", goal),
    ...runFixture("b", 3), originalGoal: goal, graph: { nodes: [{ id: "task", task: goal }], edges: [] },
    nodes: { task: { status: "completed", revision: 1 } },
    events: [{ type: "invalidated", human: true, sequence: 3, timestamp: 3, target: "task", instruction: prompt(groups[1]) }] };
  const refresh = Promise.withResolvers();
  const { page, context } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: [{ runId: "b", name: "Ambient Hook" }], hasHooks: true };
    else if (command === "ambient_hook_artifacts") {
      if (groups.some(group => group.status === "paused")) await refresh.promise;
      result = groups;
    } else if (command === "ambient_hook_pause") {
      groups.find(group => group.id === body.hookId).status = "paused";
      result = { paused: true };
    } else if (["history", "snapshot", "load_run"].includes(command) && body.runId === "b") result = writer;
    else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    const card = id => page.getByRole("region", { name: `Ambient Hook artifacts · ${id}` });
    const button = (id, name) => card(id).getByRole("button", { name, exact: true });
    await button("first", "Pause").click();
    await expect(button("first", "Resume")).toBeDisabled();
    await expect(button("second", "Pause")).toBeEnabled();
    await button("second", "Pause").click();
    await expect(button("second", "Resume")).toBeDisabled();
    await expect(button("first", "Resume")).toBeDisabled();
    refresh.resolve();
    for (const group of groups) await expect(button(group.id, "Resume")).toBeEnabled();
  } finally { refresh.resolve(); await context.close(); }
});

test("ambienthook keeps rule drafts across unrelated requests and rejected sends, and waits for pause readback", async () => {
  const directory = "/data/ambient-hooks/owner/hook-123";
  const definition = `${directory}/hook.json`;
  const goal = `Ambient Hook · Watch CI\nRun tests.\nCheck coverage.\nReport failures.\n\n---\n\nhook.json: ${definition}`;
  const writer = { ...snapshot("b", goal),
    originalGoal: goal, graph: { nodes: [{ id: "task", task: goal }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } } };
  const deletion = Promise.withResolvers(), submission = Promise.withResolvers();
  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  const group = { id: "hook-123", name: "Watch CI", directory, files: [definition], status: "active" };
  let writes = 0;
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: [{ runId: "b", name: "Ambient Hook" }], hasHooks: true };
    else if (command === "ambient_hook_artifacts") {
      if (writes) await reads[writes - 1].promise;
      result = [group];
    } else if (command === "ambient_hook_pause") {
      writes++;
      group.status = body.paused ? "paused" : "active";
      result = { paused: body.paused };
    } else if (command === "delete_run") {
      await deletion.promise;
      result = null;
    } else if (command === "control" && body.action === "intervene") {
      await submission.promise;
      await route.fulfill({ status: 400, json: { error: "Rejected" } });
      return true;
    } else if (["history", "snapshot", "load_run"].includes(command) && body.runId === "b") result = writer;
    else return false;
    await route.fulfill({ json: { result } });
    return true;
  }, "en", "no-preference");
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    const card = page.locator("section.ambient-artifacts");
    const action = name => card.getByRole("button", { name, exact: true });
    await action("Edit rule").click();
    const edit = card.getByRole("textbox");
    await edit.fill("Notify only on release branches");
    const before = calls.filter(c => c.command === "ambient_hook_artifacts").length;
    await deleteHistory(page, "a");
    await expect(action("Pause")).toBeDisabled();
    await expect(edit).toHaveValue("Notify only on release branches");
    deletion.resolve();
    await expect(action("Pause")).toBeEnabled();
    assert.equal(calls.filter(c => c.command === "ambient_hook_artifacts").length, before);

    // Measure the card itself, including its inert exit frames.
    await page.evaluate(() => {
      window.hookFrames = [];
      const sample = () => {
        const card = document.querySelector("section.ambient-artifacts");
        window.hookFrames.push(card?.offsetHeight ?? 0);
        window.hookFrame = requestAnimationFrame(sample);
      };
      sample();
    });
    await edit.press("Control+Enter");
    await expect(card).toHaveCount(0);
    await page.waitForFunction(() => window.hookFrames.includes(0));
    submission.resolve();
    await expect(edit).toHaveValue("Notify only on release branches");
    await expect(card.getByRole("alert")).toContainText("Could not send");
    await expect(action("Pause")).toBeEnabled();
    await page.waitForFunction(() => {
      const zero = window.hookFrames.indexOf(0);
      return zero > 0 && new Set(window.hookFrames.slice(zero)).size > 3;
    });
    const heights = await page.evaluate(() => { cancelAnimationFrame(window.hookFrame); return window.hookFrames; });
    assert.ok(new Set(heights.slice(0, heights.indexOf(0))).size > 2, "exit should shrink the card");

    for (const [index, name] of ["Pause", "Resume"].entries()) {
      const read = page.waitForRequest("**/api/ambient_hook_artifacts");
      await action(name).click();
      await read;
      const next = action(index ? "Pause" : "Resume");
      await expect(card.getByRole("status")).toHaveText(index ? "Pending activation" : "Paused");
      await expect(next).toBeDisabled();
      await expect(next).toHaveAttribute("aria-busy", "true");
      await next.evaluate(button => button.click());
      reads[index].resolve();
      await expect(next).toBeEnabled();
      assert.equal(writes, index + 1);
    }
    await expect(edit).toHaveValue("Notify only on release branches");

    // Scrolling up during a reveal must take ownership from the bottom pin.
    await page.setViewportSize({ width: 1080, height: 340 });
    await action("Edit rule").click();
    await expect(card.locator("textarea")).toHaveCount(0);
    const scrollTrace = await action("1 file").evaluate(async button => {
      const scroll = button.closest(".initial-query-scroll");
      const frames = [];
      const sample = () => frames.push([scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight, scroll.dataset.transcriptFollowing]);
      // A reader may already be slightly above the latest message before opening the panel.
      scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -12 }));
      scroll.scrollTop -= 12;
      sample();
      button.click();
      const start = performance.now();
      let moved = false;
      do {
        await new Promise(requestAnimationFrame);
        sample();
        if (!moved && scroll.scrollTop > 20) {
          scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
          scroll.scrollTop = 0;
          moved = true;
        }
      } while (performance.now() - start < 450);
      return { moved, frames, distance: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop };
    });
    assert.ok(scrollTrace.moved && scrollTrace.distance > 20, `the card must not pull a reader back to the bottom: ${JSON.stringify(scrollTrace)}`);
  } finally {
    deletion.resolve();
    submission.resolve();
    for (const read of reads) read.resolve();
    await context.close();
  }
});

test("ambienthook Chinese Direct slash command retries and restores Windows artifacts from a follow-up", async () => {
  const directory = String.raw`D:\用户 数据\ambient-hooks\owner\hook-123`;
  const definitionPath = `${directory}\\hook.json`;
  const existing = { ...snapshot("b", "Existing Direct"),
    originalGoal: "Existing Direct", graph: { nodes: [{ id: "task", task: "Existing Direct" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } } };
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = { runs: existing.events.length ? [{ runId: "b", name: "Ambient Hook" }] : [], hasHooks: !!existing.events.length };
    else if (command === "ambient_hook_draft") result = hookDraft("direct", String.raw`D:\用户 数据`);
    else if (command === "ambient_hook_artifacts") result = [{ id: "hook-123", status:"active", directory, files: [definitionPath, `${directory}\\scripts\\检查.py`] }];
    else if (["history", "load_run", "snapshot", "control"].includes(command) && body.runId === "b") {
      if (body.action === "intervene") {
        // The completed follow-up must have a writer that claimed its message.
        const attempt = n => ({ id: "hook-" + n, node: "task", sessionId: "hook-session", attempt: n, revision: n,
          status: "completed", worktree: repository, before: "", after: "", startedAt: n * 2, completedAt: n * 2 + 1, output: "" });
        const execution = attempt(2);
        existing.executions = [attempt(1), execution];
        existing.nodes.task.revision = 2;
        existing.events = [{ type: "invalidated", human: true, sequence: 3, timestamp: 3,
          target: "task", request_id: body.requestId, instruction: body.instruction },
          { type: "started", sequence: 4, timestamp: 4, execution, message_sequences: [3] }];
        Object.assign(existing, runFixture(existing.runId, 4));
      }
      result = existing;
    } else if (command === "get_execution_output" && body.runId === "b") {
      result = fixtureExecutionPage(body, [existing]);
    } else return false;
    await route.fulfill({ json: { result } });
    return true;
  }, "zh-CN");
  try {
    const openWriter = () => page.locator('.run-item[data-run-id="b"]').click();
    await openWriter();
    const input = page.locator(".pane-bottom-chat textarea").first();
    const description = "收到 CI 结果时，新建 Direct，只总结失败的测试。";
    const command = `/ambienthook ${description}`;
    await input.fill(command);
    await page.route("**/api/control", route => route.fulfill({ status: 400, json: { error: "Rejected" } }), { times: 1 });
    await input.press("Enter");
    await expect(page.locator(".prompt-command-notice.is-error")).toBeVisible();
    await expect(input).toHaveValue(command);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.deepEqual(calls.filter(c => c.command === "ambient_hook_draft").map(c => c.body.sourceRunId), ["b"]);
    assert.ok(existing.events[0].instruction.startsWith(`Ambient Hook · ${description}\n\n---`));
    assert.doesNotMatch(existing.events[0].instruction, /该来源对话/);
    assert.ok(!calls.some(c => ["start_direct", "plan_goal_stream"].includes(c.command)));
    await expect(page.getByRole("heading", { name: "Ambient Hook", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Ambient Hook", exact: true })).toBeVisible();
    await openWriter();
    const card = page.getByRole("region", { name: "Ambient Hook 产物" });
    await card.getByRole("button", { name: "2 个文件" }).click();
    await expect(card).toContainText(directory);
    await expect(card).toContainText("scripts\\检查.py");
    await card.getByRole("button", { name: "复制路径：hook.json" }).click();
    assert.deepEqual(await page.evaluate(() => window.copiedTexts), [definitionPath]);
    const message = page.locator('.chat-user-message-card-wrapper').filter({ hasText: description });
    await message.hover();
    await message.getByRole('button', { name: '复制消息' }).click();
    await page.waitForFunction(() => window.copiedTexts.length === 2);
    assert.equal(await page.evaluate(() => window.copiedTexts[1]), description);
    await message.getByRole('button', { name: '修改消息并回退重试' }).click();
    await expect(page.locator('.chat-bubble-user textarea')).toHaveValue(description);
  } finally { await context.close(); }
});

for (const [source, entry] of [["Compile", "slash"], ["Compile", "toolbar"], ["Direct", "toolbar"], ["Direct", "toolbar override"]]) {
  test(`ambienthook from ${source} via ${entry} keeps its binding while a new Direct writes the Hook`,
    () => verifyHookHandoff(source, entry));
}

async function verifyHookHandoff(source, entry) {
  const toolbar = entry !== "slash";
  const override = entry === "toolbar override";
  const existing = source === "Direct" ? { ...snapshot("b", "Existing Direct"),
    originalGoal: "Existing Direct", graph: { nodes: [{ id: "task", task: "Existing Direct" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } } }
    : { ...snapshot("b", "Existing Compile"), planType: "graph", phase: "awaiting_approval",
    originalGoal: "Existing Compile", graph: { nodes: [{ id: "a", task: "Task A" }], edges: [] },
    nodes: { a: { status: "waiting", revision: 1 } } };
  const { context, page, calls } = await openApp(async (route, command, body) => {
    if (command === "start_direct") {
      await route.fulfill({ json: { result: snapshot("author", body.goal) } });
    } else if (command === "bootstrap") {
      await route.fulfill({ json: { result: hookBootstrap } });
    } else if (command === "ambient_hook_runs") {
      await route.fulfill({ json: { result: {runs:[],hasHooks:false} } });
    } else if (command === "ambient_hook_artifacts") {
      await route.fulfill({ json: { result: [{ id: "hook-123",status:"active",directory: "/data/ambient-hooks/owner/hook-123", files: [hookDraft().definitionPath] }] } });
    } else if (command === "ambient_hook_draft") {
      await route.fulfill({ json: { result: hookDraft(source.toLowerCase()) } });
    } else if (["history", "load_run", "snapshot"].includes(command) && body.runId === "b") {
      await route.fulfill({ json: { result: existing } });
    } else return false;
    return true;
  }, toolbar ? "zh-CN" : "en");
  try {
    const home = page.locator(".landing-screen textarea");
    await home.fill("Unrelated home draft");
    await page.locator('.run-item[data-run-id="b"]').click();
    const input = page.locator(".pane-bottom-chat textarea").first();
    const description = override ? "Send the CI results to a fresh Direct." : `Resume the selected ${source}.`;
    const target = `续接当前 ${source}`;
    const dialog = page.getByRole("dialog");
    const create = page.getByRole("button", { name: "创建 Hook" });
    await page.route("**/api/ambient_hook_draft", route => route.fulfill({ json: { result: { ...hookDraft(source.toLowerCase()), currentRunId: "a" } } }), { times: 1 });
    if (toolbar) {
      await input.fill("保留消息");
      await page.getByTestId("composer-tools").click();
      await page.getByRole("menuitem", { name: "新建 Ambient Hook" }).click();
      await page.getByLabel("你希望 Pi 在什么时候做什么？").fill(description);
      const note = dialog.locator("footer p");
      await expect(dialog.getByRole("combobox")).toHaveText(target);
      await expect(note).toHaveText("由新 Direct 编写，触发后续接当前对话");
      if (override) {
        await dialog.getByRole("combobox").click();
        await page.getByRole("option", { name: "新建 Direct" }).click();
        await expect(note).toHaveText("由新 Direct 对话编写");
      }
      await create.click();
      await expect(dialog.getByRole("alert")).toBeVisible();
    } else {
      await input.fill(`/ambient hook ${description}`);
      await input.press("Enter");
      await expect(page.locator(".prompt-command-notice.is-error")).toContainText("The conversation changed");
      await expect(input).toHaveValue(`/ambient hook ${description}`);
    }
    assert.ok(!calls.some(call => ["start_direct", "plan_goal_stream"].includes(call.command)));
    assert.ok(!calls.some(call => call.command === "ambient_hook_draft"));
    const request = page.waitForRequest(req => req.url().endsWith("/api/start_direct"));
    if (toolbar) await create.click();
    else await input.press("Enter");
    const body = (await request).postDataJSON();
    assert.equal(calls.find(call => call.command === "ambient_hook_draft").body.sourceRunId, "b");
    assert.equal(body.mode, undefined);
    assert.ok(!calls.some(c => c.command === "plan_goal_stream"));
    assert.ok(!body.revisionRunId);
    assert.ok(body.goal.includes('"target":"current"'));
    if (toolbar) {
      assert.ok(body.goal.startsWith(`Ambient Hook · ${description}\n目标对话：${override ? "新建 Direct" : target}\n\n---`));
      assert.ok(body.goal.includes("用户的需求可能与该来源对话有关，可按需通过 history.md 查阅其上下文"));
    } else {
      assert.ok(body.goal.includes("The request may refer to that source conversation."));
      await expect(dialog).toHaveCount(0);
      assert.ok(body.goal.startsWith(`Ambient Hook · ${description}\n\n---\n\n`));
      assert.doesNotMatch(body.goal, /\/ambient ?hook\b/);
    }
    assert.ok(body.goal.includes(toolbar ? `打开草稿的 ${source}（b），不是本次编写的 Direct` : `selected ${source} (b), not the writing Direct`));
    if (toolbar && !override) assert.ok(body.goal.includes('写顶层 "target":"current"，核对 defaultTarget 应为 current'));
    else {
      assert.ok(body.goal.includes("PI_N_ACTIVE_RUN_ID"));
      assert.doesNotMatch(body.goal, /写顶层 "target":"current"/);
    }
    const card = page.getByRole("region", { name: toolbar ? "Ambient Hook 产物" : "Ambient Hook artifacts" });
    await card.getByRole("button", { name: toolbar ? "1 个文件" : "1 file" }).click();
    await expect(card).toContainText("hook.json");
    assert.equal(calls.filter(c => c.command === "start_direct").length, 1);
    assert.ok(!calls.some(c => c.command === "control" && c.body.runId === "b" && c.body.action === "intervene"));
    await page.reload();
    await expect(home).toHaveValue("Unrelated home draft");
    await page.locator('.run-item[data-run-id="b"]').click();
    await expect(input).toHaveValue(toolbar ? "保留消息" : "");
    await expect(page.locator(".chat-bubble-user").filter({ hasText: description })).toHaveCount(0);
  } finally { await context.close(); }
}

test("ambienthook home completion keeps typing inline and sends only the request and guide", async () => {
  const { context, page, calls } = await openApp(async (route, command, body) => {
    if (command === "start_direct") {
      await route.fulfill({ json: { result: snapshot("author", body.goal) } });
      return true;
    }
    const results = { bootstrap: hookBootstrap, ambient_hook_runs: { runs: [], hasHooks: false }, ambient_hook_draft: hookDraft(),
      ambient_hook_artifacts: [] };
    if (!Object.hasOwn(results, command)) return false;
    await route.fulfill({ json: { result: results[command] } });
    return true;
  });
  try {
    const input = page.locator(".landing-screen textarea");
    await input.fill("/amb");
    await page.getByText("/ambienthook", { exact: true }).click();
    await expect(input).toHaveValue("/ambienthook ");
    await expect(input).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    assert.ok(!calls.some(c => c.command === "ambient_hook_draft"));
    const request = "Only notify me when the build fails.";
    await page.keyboard.insertText(request);
    await input.press("Enter");
    const bubble = page.locator(".chat-bubble-user").first();
    await expect(bubble).toContainText(request);
    await expect(bubble).not.toContainText("/ambienthook");
    const plans = calls.filter(c => c.command === "start_direct");
    assert.equal(plans.length, 1);
    assert.equal(plans[0].body.mode, undefined);
    assert.ok(!calls.some(c => c.command === "plan_goal_stream"));
    assert.ok(plans[0].body.goal.startsWith(`Ambient Hook · ${request}\n\n---\n\n`));
    assert.doesNotMatch(plans[0].body.goal, /\/ambient ?hook\b/);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(input).toHaveValue("");
  } finally { await context.close(); }
});

test("ambienthook authored in an existing Direct conversation stays in that conversation", async () => {
  const existing = { ...snapshot("b", "Existing Direct conversation"),
    originalGoal: "Existing Direct conversation", graph: { nodes: [{ id: "task", task: "Existing task" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "h1", instruction: "", error: null } } };
  const { context, page, calls } = await openApp(async (route, command, body) => {
    let result;
    if (command === "bootstrap") result = hookBootstrap;
    else if (command === "ambient_hook_runs") result = {runs:[],hasHooks:false};
    else if (command === "ambient_hook_artifacts") result = [];
    else if (["history", "load_run", "snapshot", "control"].includes(command) && body.runId === "b") result = existing;
    else if (command === "ambient_hook_draft") result = hookDraft("direct");
    else return false;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.locator('.run-item[data-run-id="b"]').click();
    const input = page.locator(".conversation-pane textarea").first();
    const draft = "/ambienthook For project /work/other. Use a managed listener and call scripts/process.py.";
    await input.fill(draft);
    await page.route("**/api/control", route => route.fulfill({ status: 400, json: { error: "Rejected" } }), { times: 1 });
    await input.press("Enter");
    await expect(page.locator(".prompt-command-notice.is-error")).toBeVisible();
    await expect(input).toHaveValue(draft);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const request = page.waitForRequest(req => req.url().endsWith("/api/control") && req.postDataJSON().action === "intervene");
    await input.press("Enter");
    const body = (await request).postDataJSON();
    assert.equal(body.runId, "b");
    assert.equal(body.node, "task");
    assert.equal(calls.filter(c => c.command === "ambient_hook_draft").length, 1);
    assert.doesNotMatch(body.instruction, /\/ambient ?hook\b/);
    assert.ok(body.instruction.startsWith("Ambient Hook · For project /work/other"));
    assert.ok(body.instruction.includes(hookDraft().definitionPath));
    await expect(input).toHaveValue("");
    assert.match(body.instruction, /Use a managed listener and call scripts\/process.py/);
    assert.match(body.instruction, /For project \/work\/other/);
    assert.ok(!body.instruction.includes(repository));
    assert.equal(calls.some(call => ["start_direct", "plan_goal_stream"].includes(call.command)), false);
  } finally { await context.close(); }
});

for (const replaced of [false, true]) {
  test("ambienthook captures the Direct branch before preparing the draft " +
    (replaced ? "and refuses a replacement" : "and allows an ordinary append"), { timeout: 30_000 }, async () => {
    const original = { type: "invalidated", sequence: 2, timestamp: 2, target: "task", nodes: ["task"],
      human: true, request_id: "queued", instruction: "Observed pending question" };
    const observed = { ...snapshot("b", "Existing Direct"), ...runFixture("b", 2, { direct: "none" }),
      phase: "paused", paused: true, graph: { nodes: [{ id: "task", task: "Existing Direct" }], edges: [] },
      nodes: { task: { status: "dirty", instruction: original.instruction,
        pendingMessages: [{ sequence: 2, instruction: original.instruction }] } },
      events: [{ type: "direct_opened", sequence: 1, timestamp: 1 }, original] };
    const text = replaced ? "Replaced pending question" : "Extra queued question";
    const event = replaced ? { ...original, sequence: 3, timestamp: 3, instruction: text,
      request_id: undefined, replaces_sequence: 2 } : {
      type: "node_messaged", queued: true, request_id: "extra", sequence: 3, timestamp: 3, node: "task", instruction: text,
    };
    const next = { ...observed, ...runFixture("b", 3, { direct: "none" }), events: [...observed.events, event],
      nodes: { task: { status: "dirty", instruction: replaced ? text : original.instruction,
        pendingMessages: [...(replaced ? [] : observed.nodes.task.pendingMessages), { sequence: 3, instruction: text }] } } };
    let current = observed;
    const release = Promise.withResolvers();
    const { context, page, calls, errors } = await openApp(async (route, command, body) => {
      let result;
      if (command === "bootstrap") result = hookBootstrap;
      // The visibility change below refreshes the catalog as well as the active Run.
      else if (command === "conversation_catalog") result = hookBootstrap.conversations;
      else if (command === "ambient_hook_runs") result = { runs: [], hasHooks: false };
      else if (command === "ambient_hook_artifacts") result = [];
      else if (["history", "load_run", "snapshot"].includes(command) && body.runId === "b") result = current;
      else if (command === "snapshot_if_changed" && body.runId === "b") result = fixturePoll(body, current, String(current.eventCursor));
      else if (command === "ambient_hook_draft") {
        await release.promise;
        result = hookDraft("direct");
      } else if (command === "control" && body.runId === "b") {
        if (replaced && body.branchSequence === observed.eventCursor) {
          await route.fulfill({ status: 409, json: { error: "Conversation branch changed", errorInfo: {
            code: "CONFLICT", status: 409, retryable: false, message: "Conversation branch changed",
          } } });
          return true;
        }
        result = current;
      } else return false;
      await route.fulfill({ json: { result } });
      return true;
    });
    try {
      await page.locator('.run-item[data-run-id="b"]').click();
      const input = page.locator(".pane-bottom-chat textarea").first();
      const draft = "/ambienthook Notify me when CI finishes";
      await input.fill(draft);
      const creating = page.waitForRequest("**/api/ambient_hook_draft");
      await page.locator(".pane-bottom-chat .prompt-box-send-btn").click();
      await creating;
      current = next;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator(".serial-turns-container")).toContainText(text);
      const sent = page.waitForRequest("**/api/control");
      release.resolve();
      const body = (await sent).postDataJSON();
      assert.deepEqual([body.action, body.runId, body.node, body.branchSequence], ["intervene", "b", "task", 2]);
      assert.equal(body.executionId, undefined);
      if (replaced) await expect(page.locator(".prompt-command-notice.is-error")).toBeVisible();
      await expect(input).toHaveValue(replaced ? draft : "");
      assert.equal(calls.filter(call => call.command === "control").length, 1);
      assert.equal(calls.some(call => ["start_direct", "plan_goal_stream"].includes(call.command)), false);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
      await context.close();
    }
  });
}
