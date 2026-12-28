import { completed, homeFixture, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixturePoll, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import test, { before, after } from "node:test";
import { createServer } from "vite";

let server;
let browser;
let origin;

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-workbench-details",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null } });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});

after(async () => {
  await browser?.close();
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

async function assertOverviewVerticalSpacing(page) {
  const spacing = await page.locator(".plan-summary-card").evaluate(card => {
    const bounds = card.getBoundingClientRect();
    const style = getComputedStyle(card);
    const header = card.querySelector(".plan-summary-header").getBoundingClientRect();
    const publication = card.querySelector(".pub-card-body");
    const contentBottom = publication
      ? publication.lastElementChild.getBoundingClientRect().bottom
      : Math.max(...[...card.querySelectorAll(".node-chip")].map(chip => chip.getBoundingClientRect().bottom));
    return { top: header.top - bounds.top - parseFloat(style.borderTopWidth),
      bottom: bounds.bottom - parseFloat(style.borderBottomWidth) - contentBottom };
  });
  assert.ok(Math.abs(spacing.top - spacing.bottom) < 1,
    `overview content has equal top and bottom spacing: ${JSON.stringify(spacing)}`);
}

for (const [language, reducedMotion] of [["en", "no-preference"], ["zh-CN", "reduce"]]) {
  test(`workbench keeps long names and actions usable (${language}, ${reducedMotion})`, { timeout: 60_000 }, async () => {
    const repository = "/mock/workbench-details";
    const config = { repository, model: "test/model", maxParallel: 2, maxFeedback: 3, autoApprove: false };
    const longName = "inspect_" + "workbench_layout_and_interaction_details_".repeat(8);
    const graph = { nodes: [
      { id: longName, task: "Inspect the layout", isolatedWorkspace: true },
      { id: "verify", task: "Verify the interactions", isolatedWorkspace: false },
    ], edges: [{ from: longName, to: "verify", feedback: false }] };
    const completed = { ...settledFixture("details-completed", 1, ["addManualNode"]), config, planType: "graph", phase: "completed", approved: true, paused: false,
      originalGoal: "Workbench details", graph, nodes: { [longName]: { status: "completed" }, verify: { status: "completed" } },
      plan: null, executions: [], base: "", feedbackCounts: {} };
    const snapshots = {
      "details-completed": completed,
      "details-approval": { ...completed, ...runFixture("details-approval", 1, { allow: ["approve", "reject", "addManualNode"], approvalSequence: 1, turnOutcome: { status: "awaiting_approval", sequence: 1 } }), phase: "awaiting_approval", approved: false,
        events: [{ type: "created", sequence: 1, timestamp: 1 }],
        graph: { ...graph, nodes: graph.nodes.map(node => ({ ...node, isolatedWorkspace: false })) },
        nodes: { [longName]: { status: "completed" }, verify: { status: "waiting" } } },
      "details-followup": { ...completed, ...runFixture("details-followup", 1, { active: true, live: true }), phase: "followup" },
    };
    const empty = homeFixture();

    const repositoryInfo = { path: repository, name: "Project", branch: "main", head: "", clean: true };
    const labels = language === "en" ? {
      create: "New node", cancel: "Cancel node creation", back: "Back to Planner conversation",
      progress: "Node completion progress", approve: "Approve", reject: "Reject", name: "Identifier (id)",
    } : {
      create: "新建节点", cancel: "取消新建节点", back: "返回规划对话",
      progress: "节点完成进度", approve: "批准", reject: "拒绝", name: "标识 (id)",
    };
    const errors = [];
    let context;
    try {
      context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: language, reducedMotion });
      await context.addInitScript(({ repository, language }) => {
        localStorage.setItem("pi_n_language_v1", language);
        localStorage.setItem("pi_n_execution_overview_v1", "1");
        localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Project", lastOpened: 1 }]));
        localStorage.setItem("pi_n_workbench_split_ratio", "0.15");
      }, { repository, language });
      await routeFixtureApi(context, async route => {
        const command = new URL(route.request().url()).pathname.slice(5);
        const body = route.request().postDataJSON();
        let result;
        switch (command) {
          case "bootstrap": result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo, dataPath: "/mock" }; break;
          case "get_file_changes": result = fixtureFileChanges(body); break;
          case "get_execution_output": result = fixtureExecutionPage(body, Object.values(snapshots)); break;
          case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
          case "snapshot_if_changed": result = fixturePoll(body, snapshots[body.runId], "1"); break;
          case "repository_status": result = { repository, valid: true, error: null }; break;
          case "detect_repository": result = repositoryInfo; break;
          case "list_plannings": result = []; break;
          case "list_files": result = { files: [] }; break;
          case "list_skills": result = { skills: [] }; break;
          case "provider_auth": result = { providers: [], models: [], warning: null }; break;
          default: errors.push(`Unexpected API: ${command}`); result = null;
        }
        try { await route.fulfill({ json: { result } }); } catch { /* Navigation may cancel a poll. */ }
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      page.on("pageerror", error => errors.push(String(error)));
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`, { waitUntil: "networkidle" });
      await page.locator('[data-run-id="details-completed"]').click();
      const chip = page.getByRole("button", { name: longName, exact: true });
      await chip.waitFor();
      assert.deepEqual(await page.locator(".plan-batch-label").allTextContents(),
        language === "en" ? ["Layer 1", "Layer 2"] : ["第 1 层", "第 2 层"]);
      assert.match(await page.locator(".plan-summary-stats").textContent(),
        language === "en" ? /Layers: 2/ : /2 层/);
      const workspaces = page.locator(".plan-summary-workspaces");
      await expect(workspaces).toHaveText(language === "en" ? "Private workspaces: 1" : "独立工作区 1");
      await expect(workspaces.locator("svg")).toHaveCount(0);
      await expect(workspaces).toHaveAttribute("title", language === "en"
        ? "Private workspaces: 1 · Shared: 1" : "独立工作区：1 · 共享工作区：1");
      const privateCard = page.locator(".task-node[data-isolated-workspace]");
      await expect(privateCard.locator(".node-heading strong")).toHaveText(longName);
      await expect(privateCard.getByRole("img", { name: language === "en" ? "Private workspaces" : "独立工作区" })).toBeVisible();
      assert.equal(await privateCard.evaluate(card => getComputedStyle(card, "::before").content), "none");
      await expect(page.locator('[data-node-id="verify"] .node-workspace-icon')).toHaveCount(0);
      assert.equal(await page.locator(".plan-private-batch-status").count(), 0);
      await assertOverviewVerticalSpacing(page);
      await chip.hover();
      assert.equal(await chip.getAttribute("title"), null, "overview nodes do not show native hover tags");
      assert.equal(await chip.locator("[title], [role='tooltip']").count(), 0,
        "overview node content stays tooltip-free while retaining its full accessible name");
      const chipFits = await chip.evaluate(button => {
        const bounds = button.getBoundingClientRect();
        const list = button.closest(".nodes-chips").getBoundingClientRect();
        return bounds.left >= list.left && bounds.right <= list.right + 1;
      });
      assert.equal(chipFits, true, "an unbroken node name cannot overflow the overview in a 280px conversation");
      await chip.click();
      const heading = page.getByRole("heading", { name: longName, exact: true });
      await heading.waitFor();
      assert.equal(await heading.getAttribute("title"), longName);
      const back = page.getByRole("button", { name: labels.back, exact: true });
      const headingBounds = await heading.boundingBox(), backBounds = await back.boundingBox();
      assert.ok(headingBounds.x + headingBounds.width <= backBounds.x,
        "the long heading leaves the back button unobscured");
      await back.click();
      await chip.waitFor();
      const progress = page.getByRole("progressbar", { name: labels.progress });
      assert.equal(await progress.getAttribute("aria-valuemin"), "0");
      assert.equal(await progress.getAttribute("aria-valuemax"), "2");
      assert.equal(await progress.getAttribute("aria-valuenow"), "2");

      assert.equal(await page.locator(".graph-toolbar").getByRole("button", { name: labels.create, exact: true }).count(), 0,
        "node creation stays in the existing background menu, not the toolbar");
      const create = page.getByRole("menuitem", { name: labels.create, exact: true });
      const openMenu = async () => {
        await page.locator(".react-flow__pane").click({ button: "right", position: { x: 12, y: 12 } });
        await create.waitFor();
      };
      await openMenu();
      await create.focus();
      await create.press("Enter");
      await page.locator(".create-node-form").waitFor();
      assert.equal(await page.getByRole("textbox", { name: labels.name, exact: true }).evaluate(input => input === document.activeElement), true,
        "keyboard activation moves focus to the new node name");
      await page.getByRole("button", { name: labels.cancel }).click();

      await page.locator('[data-run-id="details-approval"]').click();
      await page.getByRole("button", { name: labels.approve, exact: true }).waitFor();
      await expect(page.locator(".plan-summary-stats")).toContainText(
        language === "en" ? "All nodes share the workspace" : "全部共享工作区");
      await expect(privateCard).toHaveCount(0);
      await assertOverviewVerticalSpacing(page);
      assert.equal(await page.getByRole("button", { name: labels.reject, exact: true }).isVisible(), true,
        "both approval actions use the selected language");
      await openMenu();
      assert.equal(await create.isEnabled(), true, "unapproved plans still allow manual nodes");
      await page.keyboard.press("Escape");
      assert.equal(await progress.getAttribute("aria-valuenow"), "1", "progress updates when the conversation changes");

      // Narrow the graph itself, then exercise enlarged status copy without
      // hiding any of the approval actions or stealing the canvas's height.
      await page.getByRole("separator", { name: language === "en" ? "Resize execution graph" : "调整执行拓扑图宽度" }).press("End");
      await page.locator(".approval-row > span").evaluate(status => {
        status.style.fontSize = "18px";
        status.textContent = "A_long_translated_runtime_status_".repeat(4);
      });
      const footerFit = await page.locator(".graph-bottom").evaluate(footer => {
        const bounds = footer.getBoundingClientRect();
        const status = footer.querySelector(".approval-row > span").getBoundingClientRect();
        const actions = [...footer.querySelectorAll("button")].map(button => button.getBoundingClientRect());
        return footer.scrollWidth <= footer.clientWidth && actions.every(action =>
          action.left >= bounds.left && action.right <= bounds.right && action.bottom <= bounds.bottom &&
          (action.left >= status.right || action.top >= status.bottom));
      });
      assert.equal(footerFit, true, "long status copy wraps without overflowing or covering approval actions");

      await page.setViewportSize({ width: 900, height: 700 });
      const graphSwitch = page.locator(".workbench-view-switcher button").nth(1);
      await graphSwitch.click();
      await openMenu();
      await create.focus();
      await create.press("Enter");
      await page.locator(".create-node-form").waitFor();
      assert.equal(await page.locator(".workbench-view-switcher button").first().getAttribute("aria-pressed"), "true",
        "creating a node from the narrow graph brings its form into view");
      assert.equal(await page.getByRole("textbox", { name: labels.name, exact: true }).isVisible(), true);
      await page.getByRole("button", { name: labels.cancel }).click();
      await page.locator('[data-run-id="details-followup"]').click();
      await graphSwitch.click();
      await expect(page.locator(".approval-row")).toContainText(language === "en" ? "Handling a node follow-up" : "正在处理节点追问");
      await openMenu();
      assert.equal(await create.isDisabled(), true, "a standalone follow-up cannot add graph nodes");
      await page.keyboard.press("Escape");
      await page.locator(".workbench-view-switcher button").first().click();
      await page.setViewportSize({ width: 500, height: 700 });
      await chip.waitFor();
      await assertOverviewVerticalSpacing(page);
      assert.deepEqual(errors, []);
    } finally {
      await context?.close();
    }
  });
}

test("follow-up send and completion keep the bottom session-details bar free of vertical jitter", { timeout: 60_000 }, async () => {
  const repository = "/mock/workbench-footer-jitter";
  const config = { repository, model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const repoInfo = { path: repository, name: "Footer", branch: "main", head: "abc", clean: true };
  const empty = homeFixture();

  const assistant = text => JSON.stringify({ type: "message_end", message: { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text }] } }) + "\n";
  const longReply = Array.from({ length: 28 }, (_, i) => `Paragraph ${i + 1}: Enough content to keep the conversation pinned to the bottom.`).join("\n\n");
  const exec1 = { id: "exec-1", node: "task", status: "completed", revision: 1, attempt: 1,
    startedAt: 1, completedAt: 2, sessionId: "s1", worktree: repository, before: "", after: "h1",
    output: assistant(longReply), outputBytes: Buffer.byteLength(assistant(longReply)) };
  let version = 1;
  let current = {
    ...empty, ...runFixture("serial-followup-jitter", 3, { turnOutcome: completed(3) }), config, planType: "serial", phase: "completed", approved: true,
    originalGoal: "First message", graph: { nodes: [{ id: "task", task: "First message" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null, pendingMessages: [] } },
    executions: [exec1],
    events: [
      { type: "routed", sequence: 1, plan_type: "serial", timestamp: 1 },
      { type: "started", sequence: 2, execution: exec1, timestamp: 1 },
      { type: "finished", sequence: 3, execution_id: "exec-1", timestamp: 2 },
    ],
  };
  const firstCompletion = Promise.withResolvers();
  const firstReply = Promise.withResolvers();
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, locale: "zh-CN", reducedMotion: "no-preference" });
    await context.addInitScript(({ repository }) => {
      localStorage.setItem("pi_n_language_v1", "zh-CN");
      localStorage.setItem("pi_n_collapse_cards_v1", "1");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Footer", lastOpened: 1 }]));
      window.__TEST_ES = [];
      window.EventSource = class FakeEventSource {
        static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
        readyState = 1; listeners = new Map();
        constructor(url) { this.url = url; window.__TEST_ES.push(this); setTimeout(() => this.onopen?.(), 0); }
        addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
        close() { this.readyState = 2; }
        emit(type, data) { const evt = { data: JSON.stringify(data) }; for (const fn of this.listeners.get(type) ?? []) fn(evt); }
      };
    }, { repository });
    let pageRef = null;
    const push = (type, data) => pageRef?.evaluate(([t, d]) => {
      for (const es of window.__TEST_ES) es.emit(t, d);
    }, [type, data]).catch(() => {});
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result = {};
      switch (command) {
        case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: repoInfo, dataPath: "/mock" }; break;
        case "load_run": case "snapshot": case "history": result = current; break;
        case "snapshot_if_changed": result = { version: String(version), snapshot: current }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "get_execution_output":
          if (body.executionId === "exec-2") await firstReply.promise;
          result = fixtureExecutionPage(body, [current]);
          break;
        case "repository_status": result = { repository, valid: true, error: null }; break;
        case "detect_repository": result = repoInfo; break;
        case "list_plannings": result = []; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
        case "control": {
          if (body.action === "intervene") {
            const turnNum = current.executions.length + 1;
            const seq = current.eventCursor + 1;
            version += 1;
            current = {
              ...current, ...runFixture(current.runId, seq, { active: true, live: true }), phase: "followup",
              nodes: { task: { status: "dirty", revision: turnNum, instruction: body.instruction, error: null, pendingMessages: [{ sequence: seq, instruction: body.instruction }] } },
              events: [...current.events, { type: "invalidated", sequence: seq, nodes: ["task"], target: "task", instruction: body.instruction, images: body.images, human: true, request_id: body.requestId, timestamp: Date.now() }],
            };
            result = current;
            const completeTurn = () => {
              version += 1;
              const out = assistant(`Follow-up ${turnNum} completed.`);
              const execId = `exec-${turnNum}`;
              const execNext = { id: execId, node: "task", status: "completed", revision: turnNum, attempt: turnNum,
                startedAt: Date.now() - (turnNum === 2 ? 156_000 : 3_000), completedAt: Date.now(), sessionId: "s1", worktree: repository,
                before: `h${turnNum - 1}`, after: `h${turnNum}`, output: out, outputBytes: Buffer.byteLength(out) };
              current = {
                ...current, ...runFixture(current.runId, seq + 2, { turnOutcome: completed(seq + 2, { sequence: seq + 2, source: { kind: "execution", executionId: execId } }) }), phase: "completed",
                nodes: { task: { status: "completed", revision: turnNum, instruction: "", error: null, pendingMessages: [] } },
                executions: [...current.executions, execNext],
                events: [
                  ...current.events,
                  { type: "started", sequence: seq + 1, execution: execNext, message_sequences: [seq], timestamp: Date.now() },
                  { type: "finished", sequence: seq + 2, execution_id: execId, timestamp: Date.now() },
                ],
              };
              return push("snapshot_changed", { runId: current.runId, version: String(version) });
            };
            if (turnNum === 2) firstCompletion.resolve(completeTurn);
            else setTimeout(completeTurn, 320);
          }
          break;
        }
      }
      try { await route.fulfill({ headers: { "x-pi-n-events": "1" }, json: { result } }); } catch { /* Navigation may cancel a poll. */ }
    });
    const page = await context.newPage();
    pageRef = page;
    page.setDefaultTimeout(12_000);
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="serial-followup-jitter"]').click();
    await page.locator(".conversation-ready").waitFor();
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) === 1);

    const input = page.locator(".pane-bottom-chat textarea");
    const idlePlaceholder = await input.getAttribute("placeholder");
    const elapsed = page.locator(".workspace-details > .worked-indicator");
    await expect(elapsed).toHaveText("Worked for <1s");
    await input.fill("Follow-up message");
    const baselineTop = await page.locator(".workspace-details-summary").evaluate(el => el.getBoundingClientRect().top);

    await page.evaluate(() => {
      window.__footerSamples = [];
      window.__recordingFooter = true;
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        const summary = document.querySelector(".workspace-details-summary");
        const working = document.querySelector(".workspace-details > .working-indicator");
        const inner = working?.querySelector(".working-indicator-inner")?.getBoundingClientRect();
        // A transform on the bubble can move the text without moving its row.
        const followUp = document.querySelector(".serial-turns-container > .planner-follow-up .chat-bubble-user");
        const output = document.querySelector('[data-execution-id="exec-2"] .execution-transcript-content');
        if (summary) {
          const summaryTop = summary.getBoundingClientRect().top;
          const words = document.querySelectorAll('.worked-indicator-words > span');
          window.__footerSamples.push({
            top: summaryTop,
            revealing: words.length === 4 && Number(getComputedStyle(words[0]).opacity) > Number(getComputedStyle(words[3]).opacity),
            followTop: followUp?.getBoundingClientRect().top ?? null,
            replyVisible: Boolean(output?.querySelector(".chat-message-assistant") && Number(getComputedStyle(output).opacity) > 0),
            innerGap: inner ? summaryTop - (inner.top + inner.height / 2) : null,
          });
        }
      };
      const tick = () => {
        if (!window.__recordingFooter) return;
        ch.port2.postMessage(null);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await input.press("Enter");
    const working = page.getByRole("status", { name: "Working…" });
    await working.waitFor();
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".working-indicator-inner")).opacity) === 1);

    // The snapshot can report a finished follow-up before the browser ever
    // sees it running. Hold its first output page while the execution mounts.
    const gapToFooter = () => page.locator(".chat-message-row.user.planner-follow-up").evaluate(message =>
      document.querySelector(".workspace-details").getBoundingClientRect().top - message.getBoundingClientRect().bottom);
    const pendingGap = await gapToFooter();
    const completeTurn = await firstCompletion.promise;
    await completeTurn();
    await page.locator('[data-execution-id="exec-2"][aria-busy="true"]').waitFor({ state: "attached" });
    await page.waitForFunction(placeholder => document.querySelector(".pane-bottom-chat textarea")?.placeholder === placeholder, idlePlaceholder);
    const loadingGap = await gapToFooter();
    assert.ok(Math.abs(loadingGap - pendingGap) <= 1,
      `the follow-up gained ${loadingGap - pendingGap}px of blank space while waiting for its first reply`);

    const frames = await page.evaluate(() => window.__footerSamples.filter(frame => frame.followTop !== null));
    assert.ok(frames.length > 2, "sample the plain follow-up across submission and receipt");
    assert.ok(frames.every(frame => Math.abs(frame.followTop - frames[0].followTop) <= 1),
      `the plain follow-up moved before any reply was added: ${JSON.stringify(frames)}`);
    assert.equal(await working.isVisible(), true, "the indicator stays visible while the completed reply is loading");
    const prefix = await working.locator('.working-indicator-prefix').elementHandle();
    const prefixBefore = await prefix.boundingBox();
    firstReply.resolve();
    await page.getByText("Follow-up 2 completed.", { exact: true }).waitFor();
    await working.waitFor({ state: "detached" });
    await expect(elapsed).toHaveText("Worked for 2m 36s");
    await expect(elapsed.locator('.worked-indicator-words > span').last()).toHaveCSS('opacity', '1');
    assert.deepEqual(await prefix.boundingBox(), prefixBefore, 'the original Work prefix stays in place');

    const samples = await page.evaluate(() => {
      window.__recordingFooter = false;
      return window.__footerSamples;
    });
    assert.ok(samples.some(sample => sample.revealing), 'the suffix reveals from left to right, not as a single fade');
    const measureGaps = () => page.locator(".workspace-details-summary").evaluate(summary => {
      const bar = summary.getBoundingClientRect();
      const reply = document.querySelector('[data-execution-id="exec-2"]');
      const tools = reply.querySelector(".reply-actions").getBoundingClientRect();
      const previous = document.querySelector('[data-execution-id="exec-1"]');
      const user = document.querySelector(".chat-message-row.user.planner-follow-up");
      const toolSpacing = row => {
        const bubble = row.querySelector(".chat-bubble-user");
        const content = bubble ?? row.querySelector(".markdown-content p:last-child");
        const style = getComputedStyle(content);
        // The user bubble has a visible bottom stroke. For plain reply text,
        // exclude the lower half-leading rather than measuring to the line box.
        const leading = bubble ? 0 : (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2;
        const bottom = content.getBoundingClientRect().bottom - leading;
        const [time, copy, other] = [...row.querySelectorAll(".chat-bubble-tools :is(time, svg)")].map(el => el.getBoundingClientRect());
        return [time.top - bottom, copy.top - bottom, other.top - bottom, copy.left - time.right, other.left - copy.right];
      };
      const composer = document.querySelector(".pane-bottom-chat .prompt-box-container").getBoundingClientRect();
      return { above: bar.top - reply.getBoundingClientRect().bottom, below: composer.top - bar.bottom,
        previousGaps: toolSpacing(previous), userGaps: toolSpacing(user), textGaps: toolSpacing(reply), footerGap: bar.top - tools.bottom };
    });
    const gaps = await measureGaps();
    const actions = page.locator('[data-execution-id="exec-2"] .reply-actions');
    const time = actions.locator("time");
    const copy = actions.locator(".chat-message-copy-btn");
    const branch = actions.getByRole("button", { name: "分支" });
    const text = page.locator('[data-execution-id="exec-2"] .markdown-content');
    const [content, stamp, first, second] = await Promise.all([text, time, copy, branch].map(el => el.boundingBox()));
    assert.ok(Math.abs(stamp.x - content.x) < 1 && stamp.x < first.x && first.x < second.x,
      "keep the timestamp, Copy and Branch left-aligned in their original order");
    assert.ok(first.height >= 24 && second.height >= 24);
    const timeColor = await time.evaluate(el => getComputedStyle(el).color);
    for (const button of [copy, branch]) {
      assert.equal(await button.locator("svg").evaluate(el => getComputedStyle(el).color), timeColor);
    }
    const controls = [time, copy, branch];
    for (const control of controls) await expect(control).toHaveCSS("opacity", "0");
    await actions.hover();
    for (const control of controls) await expect(control).toHaveCSS("opacity", "1");
    await copy.hover();
    assert.equal(await time.getAttribute("datetime"), new Date(current.executions[1].completedAt).toISOString());
    assert.deepEqual(await measureGaps(), gaps, "hovering the reply footer must not move the session bar");
    await text.hover();
    for (const control of controls) await expect(control).toHaveCSS("opacity", "0");
    for (const spacing of [gaps.previousGaps, gaps.userGaps]) {
      assert.ok(gaps.textGaps.every((gap, i) => Math.abs(gap - spacing[i]) <= 1),
        `tool spacing should match from the bubble stroke and the reply text: ${JSON.stringify(gaps)}`);
    }
    assert.ok(Math.abs(gaps.footerGap - 25) < 1, "reply tools leave one 24px slot for Worked for above session details");
    assert.ok(Math.abs(gaps.above - 38) <= 1 && Math.abs(gaps.below - 16) <= 1,
      `the elapsed row should not change the other footer gaps: ${JSON.stringify(gaps)}`);
    const replyFrames = samples.filter(frame => frame.followTop !== null);
    assert.ok(replyFrames.every(frame => frame.innerGap !== null || frame.replyVisible),
      `the waiting row disappeared before the reply was visible: ${JSON.stringify(replyFrames)}`);
    assert.ok(replyFrames.every((frame, i) => i === 0 || frame.followTop <= replyFrames[i - 1].followTop + 1),
      `replacing Working… with the completed reply pulled the bubble back down: ${JSON.stringify(replyFrames)}`);
    const maxDrift = Math.max(...samples.map(sample => Math.abs(sample.top - baselineTop)));
    assert.ok(maxDrift < 0.1,
      `bottom session-details bar drifted by ${maxDrift.toFixed(3)}px during follow-up send/completion: ${JSON.stringify(samples.filter(s => Math.abs(s.top - baselineTop) >= 0.1))}`);
    const innerGapSamples = samples.filter(sample => sample.innerGap !== null);
    assert.ok(innerGapSamples.length > 0, "working indicator inner row should be sampled during follow-up");
    const worked = await elapsed.boundingBox();
    const replyCenterGap = baselineTop - (worked.y + worked.height / 2);
    const maxInnerGapDrift = Math.max(...innerGapSamples.map(sample => Math.abs(sample.innerGap - replyCenterGap)));
    assert.ok(maxInnerGapDrift < 0.5,
      `Working and Worked for should align above session details: ${JSON.stringify({ replyCenterGap, maxInnerGapDrift })}`);

    // Multi-line + image attachment follow-up must collapse the composer before
    // Working… reveals so the follow-up bubble and Working… never bounce up and down.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await input.fill("Multi-line line 1\nMulti-line line 2\nMulti-line line 3");
    await page.locator(".pane-bottom-chat input[type=file]").setInputFiles({
      name: "attach.png",
      mimeType: "image/png",
      buffer: Buffer.from(pngBase64, "base64"),
    });
    await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat .prompt-box-container")?.hasAttribute("data-resizing"));
    await page.waitForTimeout(80);

    await page.evaluate(() => {
      window.__multiSamples = [];
      window.__recordingMulti = true;
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        const summary = document.querySelector(".workspace-details-summary");
        const working = document.querySelector(".workspace-details > .working-indicator");
        const inner = working?.querySelector(".working-indicator-inner");
        const followUps = document.querySelectorAll(".chat-message-row.user.planner-follow-up .chat-bubble-user");
        const lastFollow = followUps[followUps.length - 1];
        if (working && summary) {
          window.__multiSamples.push({
            summaryTop: summary.getBoundingClientRect().top,
            innerTop: inner ? inner.getBoundingClientRect().top : null,
            followTop: lastFollow ? lastFollow.getBoundingClientRect().top : null,
          });
        }
      };
      const tick = () => {
        if (!window.__recordingMulti) return;
        ch.port2.postMessage(null);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await input.press("Enter");
    await page.locator(".workspace-details > .working-indicator").waitFor({ state: "attached" });
    await page.locator(".workspace-details > .working-indicator").waitFor({ state: "detached" });
    await expect(elapsed).toHaveText("Worked for 3s");
    await page.waitForTimeout(80);

    const multiSamples = await page.evaluate(() => {
      window.__recordingMulti = false;
      return window.__multiSamples;
    });
    assert.ok(multiSamples.length > 2, "sample the multiline follow-up while Working… is visible");
    const multiSummaryDrift = Math.max(...multiSamples.map(s => Math.abs(s.summaryTop - baselineTop)));
    assert.ok(multiSummaryDrift < 0.5,
      `multi-line + image follow-up drifted session-details bar by ${multiSummaryDrift.toFixed(3)}px while Working… was visible: ${JSON.stringify(multiSamples.filter(s => Math.abs(s.summaryTop - baselineTop) >= 0.5))}`);
    const innerTops = multiSamples.map(s => s.innerTop).filter(v => v !== null);
    const multiInnerDrift = Math.max(...innerTops) - Math.min(...innerTops);
    assert.ok(multiInnerDrift < 0.5,
      `multi-line + image follow-up drifted Working… vertically by ${multiInnerDrift.toFixed(3)}px: ${JSON.stringify(multiSamples.slice(0, 15))}`);
    const followTops = multiSamples.map(sample => sample.followTop);
    assert.ok(followTops.every(top => top !== null && Math.abs(top - followTops[0]) <= 1),
      `the multiline follow-up moved while Working… was visible: ${JSON.stringify(followTops)}`);
  } finally {
    firstReply.resolve();
    await context?.close();
  }
});

test("working indicator and footer controls follow the message stream bottom instead of pinning to the viewport", { timeout: 60_000 }, async () => {
  const repository = "/mock/fixed-footer";
  let branchStatus = { branch: 'main', commit: '1234abcd', upstream: 'origin/main', ahead: 0, behind: 0, defaultBranch: 'main' };
  const branchOperations = [];
  const fetchReply = Promise.withResolvers();
  let failPull = true;
  const config = { repository, model: "test/model", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const repositoryInfo = { path: repository, name: "FixedFooter", branch: "main", head: "", clean: true };
  const assistant = text => `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
  const shortOutput = assistant("Short reply.");
  const summaryOnlyOutput = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Inspecting layout." }, { type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/App.tsx" } }] } }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Intermediate reply." }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "src/styles-workbench.css" } }] } }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "tc2", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false }),
  ].join("\n") + "\n";
  const longOutput = Array.from({ length: 24 }, (_, i) => assistant(`Paragraph ${i + 1}: ${"Detailed content ".repeat(14)}`)).join("");
  const makeSnapshot = (runId, output, running) => {
    const exec = {
      id: `${runId}-exec`, node: "task", status: running ? "running" : "completed", revision: 1, attempt: 1,
      startedAt: Date.now() - 10_000, completedAt: running ? undefined : Date.now() - 5_000,
      sessionId: "s1", worktree: repository, before: "h0", after: running ? "" : "h1",
      output, outputBytes: Buffer.byteLength(output),
    };
    return {
      ...runFixture(runId, 1, running ? workerActivity : {}), config, planType: "serial", phase: running ? "running" : "completed", approved: true, paused: false,
      originalGoal: `Goal ${runId}`, graph: { nodes: [{ id: "task", task: `Goal ${runId}` }], edges: [] },
      nodes: { task: { status: running ? "running" : "completed", revision: 1, instruction: "", error: null, pendingMessages: [] } },
      plan: null, executions: [exec],
      events: [{ type: "started", sequence: 1, execution: exec, timestamp: Date.now() - 10_000 }],
      base: "h0", feedbackCounts: {},
    };
  };
  const shortRun = makeSnapshot("short-dock-run", shortOutput, true);
  const summaryOnlyRun = makeSnapshot("summary-only-run", summaryOnlyOutput, true);
  const longRun = makeSnapshot("long-dock-run", longOutput, true);
  const snapshots = {
    "short-dock-run": shortRun, "summary-only-run": summaryOnlyRun, "long-dock-run": longRun,
    "card-then-text": makeSnapshot("card-then-text", summaryOnlyOutput + assistant("After the card."), true),
  };
  const empty = homeFixture();

  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", reducedMotion: "reduce" });
    await context.addInitScript(({ repository }) => {
      localStorage.setItem("pi_n_language_v1", "zh-CN");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "FixedFooter", lastOpened: 1 }]));
    }, { repository });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo, dataPath: "/mock" }; break;
        case "get_file_changes": {
          if (body.runId === "long-dock-run") await new Promise(resolve => setTimeout(resolve, 120));
          const count = body.runId === "short-dock-run" ? 3 : body.runId === "long-dock-run" ? 5 : 0;
          const files = Array.from({ length: count }, (_, i) => ({
            path: `src/file-${i + 1}.ts`, status: "modified", additions: 2, deletions: 1, source: "git",
          }));
          result = {
            ...fixtureFileChanges(body),
            summary: {
              ...fixtureFileChanges(body).summary,
              files, totalFiles: count, modifiedCount: count, totalAdditions: count * 2, totalDeletions: count,
            },
          };
          break;
        }
        case "get_execution_output": result = fixtureExecutionPage(body, Object.values(snapshots)); break;
        case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
        case "snapshot_if_changed": result = fixturePoll(body, snapshots[body.runId], "1"); break;
        case "sync_workspace_branch":
          branchOperations.push(body.operation);
          assert.equal(body.repository, repository);
          assert.equal(body.branch, 'main');
          assert.equal(body.upstream, 'origin/main');
          if (body.operation === 'pull' && failPull) {
            failPull = false;
            await route.fulfill({ status: 409, json: { error: 'Local changes would be overwritten by merge' } });
            return;
          }
          if (branchOperations.length === 1) {
            branchStatus = { ...branchStatus, ahead: 1 };
          } else {
            if (body.operation === 'fetch') await fetchReply.promise;
            branchStatus = { ...branchStatus, ahead: 0, behind: body.operation === 'fetch' ? 1 : 0 };
          }
          result = branchStatus;
          break;
        case "repository_status": result = { repository, valid: true, error: null, ...(body.includeBranch && { branchStatus }),
          ...(body.includeLocalChangeCount && { localChangeCount: 7 }) }; break;
        case "detect_repository": result = repositoryInfo; break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [], models: [], warning: null }; break;
        default: result = null;
      }
      try { await route.fulfill({ json: { result } }); } catch { /* Navigation may cancel a poll. */ }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(origin, { waitUntil: "networkidle" });

    // 1. Short conversation: Working + 会话信息 + 文件变更 + 展开/收起卡片 follow right below the last message in-flow rather than pinning to the bottom of the screen.
    await page.locator('[data-run-id="short-dock-run"]').click();
    await page.locator(".workspace-details > .working-indicator").waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="workspace-changes-trigger"]')?.textContent?.includes("3 个文件变更"));
    await page.waitForTimeout(80);
    const workingColor = await page.locator(".workspace-details > .working-indicator").evaluate(el => getComputedStyle(el).color);
    const footerColors = await page.locator(".workspace-details-summary .workspace-details-trigger").evaluateAll(
      buttons => buttons.map(button => getComputedStyle(button).color));
    assert.deepEqual(footerColors, [workingColor, workingColor, workingColor]);
    // Branch status lives on the active workspace card, not in the footer.
    assert.equal(await page.locator('.workspace-branch-trigger').count(), 0);
    const card = page.locator('.project-workspace-item.active');
    const chip = card.locator('.proj-branch');
    // Startup checks the restored workspace's upstream before any menu action.
    await chip.getByText('↑1', { exact: true }).waitFor();
    assert.deepEqual(branchOperations, ['fetch']);
    assert.equal(await chip.getAttribute('title'), null);
    const menu = page.getByRole('menu', { name: 'FixedFooter' });
    const pull = menu.getByRole('menuitem', { name: 'Pull', exact: true });
    const refresh = menu.getByRole('menuitem', { name: '刷新Git状态', exact: true });
    const cardHeight = () => card.evaluate(el => el.getBoundingClientRect().height);
    const initialHeight = await cardHeight();
    assert.equal(initialHeight, 35);
    assert.deepEqual(await card.evaluate(el => ['.proj-name-row strong', '.proj-branch-name', '.proj-branch-detail']
      .map(selector => getComputedStyle(el.querySelector(selector)).fontSize)), ['14px', '12px', '12px']);
    const preview = page.getByRole('tooltip');
    await card.hover();
    await preview.getByText('7 个文件变更', { exact: true }).waitFor();
    for (const text of ['main', '1234abcd', 'origin/main', '↑1 · 0↓']) {
      await expect(preview.getByText(text, { exact: true })).toBeVisible();
    }
    await card.click({ button: 'right' });
    await menu.waitFor();
    await expect(preview).toHaveCount(0);
    await expect(menu).not.toContainText('7 个文件变更');
    await expect(menu).not.toContainText('origin/main');
    assert.equal(await pull.count(), 0);
    // Opening the menu must never touch the remote on its own.
    assert.deepEqual(branchOperations, ['fetch']);
    assert.equal(await menu.getByRole('menuitem', { name: '检查远程更新', exact: true }).count(), 0);
    branchStatus = { ...branchStatus, commit: '5678abcd' };
    await refresh.click();
    await expect.poll(() => branchOperations.length).toBe(2);
    await expect(menu).not.toContainText('5678abcd');
    assert.equal(await refresh.getAttribute('aria-busy'), 'true');
    assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
    assert.equal(await pull.count(), 0);
    fetchReply.resolve();
    await pull.waitFor();
    assert.deepEqual(branchOperations, ['fetch', 'fetch']);
    assert.match(await chip.textContent(), /main\s*1↓/);
    assert.equal(await cardHeight(), initialHeight, 'branch status must not resize the workspace card');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await card.evaluate(el => document.activeElement === el));
    await card.hover();
    await expect(preview).toContainText('5678abcd');
    await expect(preview).toContainText('↑0 · 1↓');
    await card.click({ button: 'right' });
    await pull.click();
    await menu.getByRole('alert').waitFor();
    assert.match(await menu.getByRole('alert').textContent(), /Local changes/);
    await pull.click();
    await menu.waitFor({ state: 'detached' });
    assert.deepEqual(branchOperations, ['fetch', 'fetch', 'pull', 'pull']);
    assert.equal((await chip.textContent()).trim(), 'main');
    await card.hover();
    await expect(preview).toContainText('↑0 · 0↓');
    await page.mouse.move(600, 300);
    await expect(preview).toHaveCount(0);
    // Restoring a hidden app performs one refresh even when focus also fires.
    await page.evaluate(() => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }
      delete document.hidden;
      window.dispatchEvent(new Event('focus'));
    });
    await chip.getByText('1↓', { exact: true }).waitFor();
    assert.deepEqual(branchOperations, ['fetch', 'fetch', 'pull', 'pull', 'fetch']);
    // Without live status (e.g. a plain folder) the card shows no chip.
    branchStatus = null;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await chip.waitFor({ state: 'detached' });
    const shortLayout = await page.evaluate(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      const stream = document.querySelector(".chat-messages-stream");
      const details = document.querySelector(".workspace-details");
      const working = document.querySelector(".workspace-details > .working-indicator");
      const summary = document.querySelector(".workspace-details-summary");
      const composer = document.querySelector(".pane-bottom-chat .prompt-box-container");
      const lastContent = document.querySelector(".serial-execution-panel .markdown-content");
      return {
        insideScroll: Boolean(summary?.closest(".initial-query-scroll")),
        overflows: scroll.scrollHeight > scroll.clientHeight + 1,
        streamLeft: stream.getBoundingClientRect().left,
        streamRight: stream.getBoundingClientRect().right,
        detailsLeft: details.getBoundingClientRect().left,
        detailsRight: details.getBoundingClientRect().right,
        workingTop: working.querySelector(".working-indicator-label").getBoundingClientRect().top,
        summaryBottom: summary.getBoundingClientRect().bottom,
        composerTop: composer.getBoundingClientRect().top,
        lastContentBottom: lastContent.getBoundingClientRect().bottom,
      };
    });
    assert.equal(shortLayout.insideScroll, true, "footer must remain inside .initial-query-scroll");
    assert.equal(shortLayout.overflows, false, `short conversation must not gain spurious scroll overflow: ${JSON.stringify(shortLayout)}`);
    assert.ok(Math.abs(shortLayout.detailsLeft - shortLayout.streamLeft) <= 0.5 && Math.abs(shortLayout.detailsRight - shortLayout.streamRight) <= 0.5,
      `footer must keep exact horizontal alignment with .chat-messages-stream: ${JSON.stringify(shortLayout)}`);
    assert.ok(Math.abs(shortLayout.workingTop - shortLayout.lastContentBottom - 2) <= 1,
      `the Working label should start below the reply in the space reserved for its tools: ${JSON.stringify(shortLayout)}`);
    assert.ok(shortLayout.composerTop - shortLayout.summaryBottom > 150,
      `short conversation footer must not pin to the bottom above the composer: ${JSON.stringify(shortLayout)}`);

    // 2. Long conversation: switching conversations keeps file-changes count smooth without flashing an empty state, and scrolling up moves the in-flow footer below the viewport.
    await page.evaluate(() => {
      window.__switchFooterFrames = [];
      window.__samplingSwitchFooter = true;
      const tick = () => {
        const changes = document.querySelector('[data-testid="workspace-changes-trigger"]');
        if (changes) {
          window.__switchFooterFrames.push({
            changesText: changes.textContent?.trim() ?? null,
          });
        }
        if (window.__samplingSwitchFooter) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.locator('[data-run-id="long-dock-run"]').click();
    await page.locator(".workspace-details > .working-indicator").waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".initial-query-scroll");
      const changes = document.querySelector('[data-testid="workspace-changes-trigger"]');
      return el && el.scrollHeight > el.clientHeight + 200 && changes?.textContent?.includes("5 个文件变更");
    });
    await page.waitForTimeout(80);
    const switchFrames = await page.evaluate(() => {
      window.__samplingSwitchFooter = false;
      return window.__switchFooterFrames;
    });
    assert.ok(switchFrames.length >= 3, "sample frames across conversation switch");
    assert.ok(switchFrames.every(frame => frame.changesText === "3 个文件变更" || frame.changesText === "5 个文件变更"),
      `file-changes count flashed to an intermediate empty state during conversation switch: ${JSON.stringify([...new Set(switchFrames.map(f => f.changesText))])}`);
    const atBottom = await page.evaluate(() => {
      const summary = document.querySelector(".workspace-details-summary").getBoundingClientRect();
      const composer = document.querySelector(".pane-bottom-chat .prompt-box-container").getBoundingClientRect();
      return { summaryBottom: summary.bottom, composerTop: composer.top };
    });
    assert.ok(Math.abs((atBottom.composerTop - atBottom.summaryBottom) - 16) <= 1,
      `long conversation footer at bottom should sit at the exact same 16px offset above composer: ${JSON.stringify(atBottom)}`);
    await page.locator(".initial-query-scroll").evaluate(scroll => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -2000, bubbles: true }));
      scroll.scrollTop = 0;
    });
    await page.waitForTimeout(80);
    const atTop = await page.evaluate(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      const working = document.querySelector(".workspace-details > .working-indicator").getBoundingClientRect();
      const summary = document.querySelector(".workspace-details-summary").getBoundingClientRect();
      return {
        scrollTop: scroll.scrollTop,
        scrollBottom: scroll.getBoundingClientRect().bottom,
        workingTop: working.top,
        summaryTop: summary.top,
      };
    });
    assert.equal(atTop.scrollTop, 0);
    assert.ok(atTop.workingTop > atTop.scrollBottom && atTop.summaryTop > atTop.scrollBottom,
      `scrolling up must move in-flow footer below the viewport: ${JSON.stringify(atTop)}`);

    // 3. Trailing collapsed activity summary bar -> Working... matches collapsed activity summary bar -> assistant rich text spacing (12px).
    await page.locator('[data-run-id="summary-only-run"]').click();
    await page.locator(".workspace-details > .working-indicator").waitFor();
    await page.getByTestId("collapse-cards-trigger").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="activity-summary-trigger"]').length === 2);
    await page.waitForTimeout(80);
    const summaryRhythm = await page.evaluate(() => {
      const triggers = [...document.querySelectorAll('[data-testid="activity-summary-trigger"]')].map(el => el.getBoundingClientRect());
      const richText = document.querySelector(".chat-message-assistant .markdown-content p").getBoundingClientRect();
      const working = document.querySelector(".workspace-details > .working-indicator > .working-indicator-inner").getBoundingClientRect();
      return {
        summaryToRichText: richText.top - triggers[0].bottom,
        summaryToWorking: working.top - triggers[1].bottom,
      };
    });
    assert.ok(Math.abs(summaryRhythm.summaryToWorking - summaryRhythm.summaryToRichText) <= 0.5,
      `trailing summary-to-working gap must match summary-to-rich-text gap: ${JSON.stringify(summaryRhythm)}`);

    // Expanding a summary must not pull Working into the final card or the text following it.
    const workingGap = last => last.evaluate(el =>
      document.querySelector(".workspace-details .working-indicator-inner").getBoundingClientRect().top -
      el.getBoundingClientRect().bottom);
    await page.getByTestId("collapse-cards-trigger").click();
    const cards = page.getByTestId("tool-call-card");
    await expect(cards).toHaveCount(2);
    assert.equal(await workingGap(cards.last()), 12);
    await page.locator('[data-run-id="card-then-text"]').click();
    await page.getByText("After the card.", { exact: true }).waitFor();
    const lastText = page.locator(".chat-message-assistant").last();
    for (const count of [0, 2]) {
      await page.getByTestId("collapse-cards-trigger").click();
      await expect(cards).toHaveCount(count);
      assert.equal(await workingGap(lastText), 12);
    }
  } finally {
    fetchReply.resolve();
    await context?.close();
  }
});
