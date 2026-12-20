import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerConversationHistory, line, assistant, startTool, endTool } from "./fixtures/conversation-history-ui.mjs";

const { newPage, stream, ui } = registerConversationHistory(import.meta.url);

for (const [mode, turn] of [
  ["serial", "provisional"], ["serial", "initial"], ["serial", "follow-up"], ["graph", "initial"], ["graph", "follow-up"],
]) {
  test(`workspace footer: ${mode} ${turn} stays still before model output`, { timeout: 30_000 }, async () => {
    let releaseOutput;
    const outputReady = new Promise(resolve => { releaseOutput = resolve; });
    const finalPage = Promise.withResolvers();
    let currentOutput = turn === "follow-up" ? "" : line({ type: "pi_n_process_started", pid: 123 });
    let settled = false;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command === "get_execution_output") {
        if (body.executionId === "current") {
          await outputReady;
          if (turn === "follow-up" && settled) await finalPage.promise;
        }
        const content = body.executionId === "current" ? currentOutput : "";
        const total = Buffer.byteLength(content);
        return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
          content: content.slice(body.offset ?? 0), startOffset: body.offset ?? 0, nextOffset: total, totalBytes: total,
          complete: true, status: body.executionId === "current" && !settled ? "running" : "completed" } } });
      }
      return route.fulfill({ json: { result: command === "list_files" ? { files: [] } : { skills: [] } } });
    });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=${turn}`, { waitUntil: "domcontentloaded" });
      const trigger = page.getByRole("button", { name: mode === "serial" ? "Session details" : "Workspace and session details", exact: true });
      await trigger.waitFor();
      await page.waitForTimeout(250);
      if (turn === "follow-up") {
        await page.evaluate(() => window.audit.send());
        await page.getByText("Follow-up task", { exact: true }).waitFor();
      }
      const working = page.locator(".workspace-details .working-indicator");
      await working.waitFor();
      // Let the indicator finish its reveal before sampling the settled footer.
      await page.waitForTimeout(260);
      const before = { button: await trigger.evaluate(element => element.getBoundingClientRect().top),
        working: await working.evaluate(element => element.getBoundingClientRect().top) };
      await page.evaluate(turn => {
        window.audit.footerSamples = [];
        window.audit.sampling = true;
        const sample = () => {
          window.audit.footerSamples.push({ button: document.querySelector(".workspace-details-trigger").getBoundingClientRect().top,
            working: document.querySelector(".workspace-details .working-indicator")?.getBoundingClientRect().top });
          if (window.audit.sampling) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        if (turn === "provisional") window.audit.confirmRun();
        else window.audit.startExecution(100);
      }, turn);
      if (turn === "provisional") {
        await page.waitForTimeout(60);
        await page.evaluate(() => window.audit.createNode());
        await page.waitForTimeout(100);
        await page.evaluate(() => window.audit.startExecution(100));
      }
      await page.waitForTimeout(150);
      releaseOutput();
      await page.waitForFunction(() => document.querySelector('[data-execution-id="current"]')?.getAttribute("aria-busy") === "false");
      await page.waitForTimeout(200);
      const samples = await page.evaluate(() => { window.audit.sampling = false; return window.audit.footerSamples; });
      assert.ok(samples.length >= 3, "measure painted frames, not just the settled position");
      assert.ok(samples.every(sample => Math.abs(sample.button - before.button) <= 1 && Math.abs(sample.working - before.working) <= 1),
        `footer moved before model output: before=${JSON.stringify(before)}, frames=${JSON.stringify(samples)}`);
      const buttonBox = await trigger.boundingBox(), workingBox = await working.boundingBox(), textBox = await trigger.locator("span").boundingBox();
      assert.ok(workingBox.y + workingBox.height <= buttonBox.y, "Working is above the details button");
      assert.ok(Math.abs(workingBox.x - textBox.x) <= 1, "Working aligns with the button text");
      await trigger.click();
      await page.waitForTimeout(320);
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      assert.equal(await working.count(), 1, "expanded details keep Working visible");
      await trigger.click();
      await working.waitFor();
      if (turn === "follow-up") {
        // The first running page was empty. Keep the same spacing when the
        // snapshot settles, while the read containing the reply is still held.
        const gapToFooter = () => page.getByText("Follow-up task", { exact: true }).evaluate(message =>
          document.querySelector(".workspace-details").getBoundingClientRect().top -
          message.closest(".chat-message-row").getBoundingClientRect().bottom);
        const runningGap = await gapToFooter();
        currentOutput = assistant("FIRST_MODEL_OUTPUT");
        settled = true;
        await page.evaluate(() => window.audit.finish());
        if (mode === "serial") {
          await page.locator('[data-execution-id="current"][aria-busy="true"]').waitFor({ state: "attached" });
          assert.equal(await working.isVisible(), true, "the waiting row remains in place until the Serial reply arrives");
        } else {
          await working.waitFor({ state: "detached" });
        }
        const completedGap = await gapToFooter();
        assert.ok(Math.abs(completedGap - runningGap) <= 1,
          `waiting for the final reply shifted the transcript spacing from ${runningGap}px to ${completedGap}px`);
        finalPage.resolve();
      } else {
        currentOutput += assistant("FIRST_MODEL_OUTPUT");
      }
      await page.getByText("FIRST_MODEL_OUTPUT", { exact: true }).waitFor();
      settled = true;
      await page.evaluate(() => window.audit.finish());
      await working.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally { releaseOutput(); finalPage.resolve(); await context.close(); }
  });
}

for (const mode of ["serial", "graph"]) {
  test(`${mode}: editing a follow-up keeps Working in place until the replacement starts`, async () => {
    const { context, page, errors } = await newPage(route => {
      const body = route.request().postDataJSON();
      const running = body.executionId === "replacement";
      const result = fixtureExecutionPage(body, [{ runId: body.runId, executions: [
        { id: body.executionId, status: running ? "running" : "completed", output: running ? "" : assistant("Earlier reply") },
      ] }]);
      return route.fulfill({ json: { result } });
    });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`);
      await page.getByText("Earlier reply", { exact: true }).waitFor();
      const attempt = (id, n) => ({ id, node: "task", attempt: n, revision: n, sessionId: "session",
        status: "completed", startedAt: n, completedAt: n + 1, worktree: "/mock", output: "" });
      const executions = [attempt("previous", 1), attempt("original", 2)];
      const events = [
        { type: "started", sequence: 1, execution: executions[0] },
        { type: "invalidated", sequence: 2, target: "task", instruction: "Original follow-up", human: true },
        { type: "started", sequence: 3, execution: executions[1], message_sequences: [2] },
      ];
      const update = (snapshot, pending) => page.evaluate(({ snapshot, pending }) => {
        window.audit.setBatchSnapshot(snapshot);
        window.audit.setPending(pending);
      }, { snapshot, pending });
      const status = page.locator(".workspace-details > [role=status]");
      // Cover both unknown usage and a session with an extra cache-warming row.
      const runMetrics = mode === "serial" ? { sessionUsage: { session: {
        input: 2000, output: 400, cacheRead: 1000, cacheWrite: 0,
        warming: { requests: 1, inputTokens: 110, cacheRead: 100, consumedTokens: 11, totalTokens: 111, costUsd: 0.01 },
      } } } : undefined;
      await update({ executions, events, runMetrics }, true);
      await page.getByText("Original follow-up", { exact: true }).waitFor();
      assert.match(await status.getAttribute("aria-label"), /^Worked for/, "do not start Working under the old reply");
      await page.locator(".workspace-details-trigger").first().click();
      const detailsHeight = () => page.locator(".workspace-details-body").evaluate(el => el.offsetHeight);
      const height = await detailsHeight();

      // Edits have a dispatch anchor instead of a pendingMessages entry.
      events.push({ type: "conversation_edited", sequence: 4, target: "task", nodes: ["task"],
        instruction: "Edited follow-up", old_instruction: "Original follow-up", from_execution_id: "original", from_event_sequence: 2 });
      const branch = { executions, events, runMetrics, supersededExecutionIds: ["original"] };
      await update({ ...branch, nodes: { task: { status: "dirty", editExecutionId: "original", pendingMessages: [] } } }, false);
      await page.getByText("Edited follow-up", { exact: true }).waitFor();
      assert.equal(await status.getAttribute("aria-label"), "Working…", "do not flash the previous attempt's duration");
      const top = () => status.locator(".working-indicator-inner").evaluate(el => el.getBoundingClientRect().top);
      const pendingTop = await top();
      assert.equal(await detailsHeight(), height, "the pending edit must not collapse the usage rows");

      const replacement = { ...attempt("replacement", 3), status: "running", completedAt: null };
      await update({ ...branch, nodes: { task: { status: "running" } },
        executions: [...executions, replacement],
        events: [...events, { type: "started", sequence: 5, execution: replacement, message_sequences: [] }],
      }, false);
      await page.locator('[data-execution-id="replacement"]').waitFor({ state: "attached" });
      assert.equal(await status.getAttribute("aria-label"), "Working…");
      assert.ok(Math.abs(await top() - pendingTop) < 1, "the replacement must occupy its placeholder's space");
      assert.equal(await detailsHeight(), height, "starting the replacement must not resize session details");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const [mode, pinned] of [["serial", false], ["graph", false], ["serial", true]]) {
  test(`${mode}: ordinary follow-up keeps Working in place through a reply-first completion (${pinned ? "pinned" : "short"})`, async () => {
    const reply = assistant((pinned ? "Long response.\n\n".repeat(40) : "") + "Follow-up reply");
    const { context, page, errors } = await newPage(route => {
      const body = route.request().postDataJSON();
      const content = body.executionId === "previous" ? assistant("Earlier reply") : reply;
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content: content.slice(body.offset ?? 0), startOffset: body.offset ?? 0, nextOffset: content.length,
        totalBytes: content.length, complete: true, status: "completed" } } });
    });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`);
      await page.getByText("Earlier reply", { exact: true }).waitFor();
      if (mode === "graph") {
        // The latest failed attempt is open until the next turn owns that slot.
        await page.evaluate(() => window.audit.setExecutions(previous => previous.map(exec => ({ ...exec, status: "failed" }))));
      }
      const working = page.locator(".working-indicator .working-indicator-inner");
      await page.evaluate(() => {
        window.audit.frames = [];
        const sample = () => {
          const inner = document.querySelector(".working-indicator .working-indicator-inner");
          if (inner) {
            // Track the label separately from the bouncing dots.
            const label = inner.querySelector(".working-indicator-label").getBoundingClientRect();
            window.audit.frames.push({
              x: label.left, y: label.top, top: inner.getBoundingClientRect().top,
              bar: document.querySelector(".workspace-details-summary").getBoundingClientRect().top,
            });
          }
          window.audit.sampleFrame = requestAnimationFrame(sample);
        };
        sample();
        window.audit.send();
      });
      await page.waitForFunction(() => window.audit.frames.length >= 3 &&
        getComputedStyle(document.querySelector(".working-indicator .working-indicator-inner")).opacity === "1");
      if (mode === "graph") assert.equal(await page.getByText("Earlier reply", { exact: true }).count(), 0);
      const waiting = await page.evaluate(() => window.audit.frames);
      const xs = waiting.map(frame => frame.x), ys = waiting.map(frame => frame.y);
      assert.ok(xs.at(-1) > xs[0] && xs.every((x, i) => !i || x >= xs[i - 1]), `Working should slide in from the left without reversing: ${xs}`);
      assert.ok(Math.max(...ys) - Math.min(...ys) < 0.5, `Working moved vertically on entry: ${ys}`);

      // The output endpoint can finish before the snapshot stops the execution.
      await page.evaluate(bytes => window.audit.startExecution(bytes), reply.length);
      await page.getByText("Follow-up reply", { exact: true }).waitFor();
      const { y: replyTop, height: workingHeight } = await working.boundingBox();
      const barTop = () => page.locator(".workspace-details-summary").evaluate(el => el.getBoundingClientRect().top);
      const before = await barTop();
      await page.evaluate(() => { window.audit.frames = []; window.audit.finish(); });
      await working.waitFor({ state: "detached" });
      const exit = await page.evaluate(() => { cancelAnimationFrame(window.audit.sampleFrame); return window.audit.frames; });
      const after = await barTop();
      assert.ok(exit.every(frame => Math.abs(frame.top - replyTop) <= 1), `Working slid back up on completion: ${JSON.stringify(exit)}`);
      const tops = [before, ...exit.map(frame => frame.bar), after];
      assert.ok(tops.every(top => Math.abs(top - before) <= 1), `swapping Working for elapsed time moved the footer: ${tops}`);
      const elapsed = await page.locator(".worked-indicator").boundingBox();
      assert.ok(Math.abs(elapsed.y + elapsed.height / 2 - (replyTop + workingHeight / 2)) <= 1,
        `elapsed time should take Working’s place: ${JSON.stringify({ replyTop, elapsed })}`);
      const time = await page.locator('[data-execution-id="current"] .reply-actions time').boundingBox();
      assert.ok(time.y + time.height <= elapsed.y + 1, "reply tools stay above the elapsed row");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("actual App: first Serial message keeps the footer still through approval and execution startup", { timeout: 30_000 }, async () => {
  const config = { repository: "/mock/first-serial", model: "test/model", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = { runId: "", config: null, originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {} };
  const task = "First Serial task";
  const draft = { ...empty, runId: "first-serial", config, planType: "serial", phase: "awaiting_approval",
    originalGoal: task, graph: { nodes: [{ id: "task", task }], edges: [] },
    nodes: { task: { status: "waiting", revision: 0, instruction: "", error: null } },
    plan: { executionBatches: [["task"]], terminals: ["task"], warnings: [] } };
  // Approval changes the phase, but the Runtime leaves the node waiting until
  // its background driver starts preparing the first execution.
  const approved = { ...draft, approved: true, phase: "running" };
  const header = line({ type: "pi_n_process_started", pid: 123 });
  const running = { ...approved, nodes: { task: { ...draft.nodes.task, status: "running" } },
    executions: [{ id: "first-execution", node: "task", status: "running", output: "", outputBytes: Buffer.byteLength(header),
      revision: 0, attempt: 1, startedAt: 1, completedAt: null, sessionId: "first-session", worktree: config.repository, before: "", after: null }] };
  let snapshot = empty, response, approveReceived = false, releaseApproval, providerAuthRequests = 0;
  const approval = new Promise(resolve => { releaseApproval = resolve; });
  stream.onPlanStream = (body, res) => {
    assert.equal(body.mode, "serial");
    response = stream.response = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(": pending\n\n");
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [], conversations: [], repositoryInfo: { path: config.repository, name: "First Serial", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": result = { version: snapshot.phase + snapshot.executions.length, snapshot: snapshot.runId ? snapshot : null }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": providerAuthRequests++; result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "control":
        assert.equal(body.action, "approve");
        approveReceived = true;
        await approval;
        snapshot = result = approved;
        break;
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: body.offset ? "" : header,
        startOffset: body.offset ?? 0, nextOffset: Buffer.byteLength(header), totalBytes: Buffer.byteLength(header), complete: true, status: "running" }; break;
      default: throw new Error(`Unexpected API ${command}`);
    }
    try { await route.fulfill({ json: { result } }); } catch {}
  });
  try {
    await context.addInitScript(config => {
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: config.repository, path: config.repository, name: "First Serial", lastOpened: 1 }]));
    }, config);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      window.footerFrames = [];
      window.sampleFooter = true;
      const sample = () => {
        const button = document.querySelector(".workspace-details-trigger");
        const working = document.querySelector(".workspace-details .working-indicator");
        const stream = document.querySelector(".chat-messages-stream");
        const wrapper = document.querySelector(".workspace-view-wrapper");
        if (button && stream && Number(getComputedStyle(stream).opacity) > 0.01 && Number(getComputedStyle(wrapper).opacity) > 0.01) {
          const pane = button.closest(".initial-query-scroll"), composer = pane.parentElement.querySelector(".pane-bottom-chat");
          window.footerFrames.push({ button: button.getBoundingClientRect().top, working: working?.getBoundingClientRect().top,
            stream: stream.getBoundingClientRect().top, scroll: pane.scrollTop, composer: composer.getBoundingClientRect().height,
            composerLayout: composer.offsetHeight, history: !!document.querySelector("[data-execution-id]"),
            userHeight: document.querySelector(".chat-message-row.user")?.getBoundingClientRect().height });
        }
        if (window.sampleFooter) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const input = page.locator(".landing-screen textarea");
    await input.fill(task); await input.press("Enter");
    await page.waitForFunction(() => window.footerFrames.length >= 8);
    for (let i = 0; !response && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(response, "Serial planning request started");
    assert.equal(providerAuthRequests, 1, "Provider/Auth catalog is prefetched once in the background; the first Serial send starts independently");
    response.write(`event: run_started\ndata: ${JSON.stringify({ runId: draft.runId })}\n\n`);
    await page.waitForTimeout(80);
    snapshot = draft;
    response.end(`event: complete\ndata: ${JSON.stringify({ snapshot: draft })}\n\n`);
    for (let i = 0; !approveReceived && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(approveReceived, "Serial automatically requests approval");
    await page.waitForTimeout(100);
    releaseApproval();
    await page.waitForTimeout(150);
    snapshot = running;
    // A running transcript with only a process header has no renderable rows,
    // so its collapsed status line leaves it at zero height. Startup is the
    // attachment, not a visible row.
    await page.locator('[data-execution-id="first-execution"]').waitFor({ state: "attached" });
    await page.waitForFunction(() =>
      Number(getComputedStyle(document.querySelector(".chat-messages-stream")).opacity) > 0.99,
    null, { message: "starting the first execution must not leave the conversation hidden" });
    await page.waitForTimeout(200);
    const frames = await page.evaluate(() => { window.sampleFooter = false; return window.footerFrames; });
    const first = frames[0];
    const changes = frames.filter((frame, i) => !i || frame.button !== frames[i - 1].button ||
      frame.working !== frames[i - 1].working || frame.history !== frames[i - 1].history);
    assert.ok(frames.every(frame => Math.abs(frame.button - first.button) <= 1 && Math.abs(frame.working - first.working) <= 1),
      `first Serial footer shifted: ${JSON.stringify(changes)}`);
    assert.deepEqual(errors, []);
  } finally {
    releaseApproval(); stream.onPlanStream = undefined; response?.destroy(); stream.response = undefined; await context.close();
  }
});

test("actual App preserves scrollback and reuses bounded history on Node/Conversation navigation", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/cache", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = { runId: "", config: null, originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {} };
  const prefix = Array.from({ length: 80 }, (_, i) => assistant(`APP_OLDER_${i}`)).join("");
  const tail = Array.from({ length: 60 }, (_, i) => assistant(`APP_VISIBLE_${i}`)).join("");
  const nodeData = prefix + tail, nodeBytes = Buffer.byteLength(nodeData);
  const runs = Object.fromEntries(["run-a", "run-b"].map(id => [id, { ...empty, runId: id, config, planType: "graph", phase: "paused", paused: true, approved: true,
    planningId: `plan-${id}`, originalGoal: `Goal ${id}`, graph: { nodes: [{ id: "worker", task: "Worker task" }], edges: [] },
    plan: { executionBatches: [["worker"]], terminals: ["worker"], warnings: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: `exec-${id}`, node: "worker", status: "completed", output: "", outputBytes: nodeBytes,
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: `session-${id}`, worktree: "/mock", before: "", after: "" }],
    events: [{ type: "created", sequence: 1, planning_id: `plan-${id}`, timestamp: 1 }] }]));
  const requests = [];
  let releaseOlder;
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    requests.push({ command, ...body });
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: Object.keys(runs), conversations: fixtureSummaries(Object.values(runs)), repositoryInfo: { path: config.repository, name: "Cache test", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = runs[body.runId]; break;
      case "snapshot_if_changed": result = { version: body.runId, snapshot: null }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const text = assistant(`APP_PLANNER_${body.planningId}`), bytes = Buffer.from(text), start = body.offset;
        result = { planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(),
          startOffset: start, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: false }; break;
      }
      case "get_execution_output": {
        if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; });
        const start = body.tail ? (body.before === undefined ? Buffer.byteLength(prefix) : 0) : body.offset;
        const end = body.before ?? nodeBytes;
        result = { runId: body.runId, executionId: body.executionId, content: Buffer.from(nodeData).subarray(start, end).toString(),
          startOffset: start, nextOffset: end, totalBytes: nodeBytes, complete: end === nodeBytes, status: "completed" }; break;
      }
      default: throw new Error(`Unexpected API ${command}`);
    }
    try { await route.fulfill({ json: { result } }); } catch {}
  });
  try {
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    await page.locator('.run-item[data-run-id="run-a"]').click();
    await page.getByText("APP_PLANNER_plan-run-a", { exact: true }).waitFor();
    await page.evaluate(async () => { window.reviewCaches = await import("/src/services/transcriptCache.ts"); });
    const plannerReads = () => requests.filter(item => item.command === "get_planning_output" && item.planningId === "plan-run-a").length;
    const count = plannerReads();
    await page.locator('.react-flow__node[data-id="worker"]').click();
    await page.waitForFunction(() => !!window.reviewCaches.executionTranscriptCache.get("run-a:exec-run-a"));
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll")?.style.opacity === "1");
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(element => {
      // A reader gesture, not a layout clamp: only gestures stop following.
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      const transcript = element.querySelector("[data-execution-id]");
      element.scrollTop += transcript.getBoundingClientRect().top - element.getBoundingClientRect().top + 120;
    });
    for (let i = 0; i < 50 && !releaseOlder; i++) await page.waitForTimeout(20);
    assert.ok(releaseOlder);
    await scroller.hover(); await page.mouse.wheel(0, -50); await page.waitForTimeout(100);
    const anchor = await scroller.evaluate(element => {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll("[data-transcript-id]")].find(row => {
        const rect = row.getBoundingClientRect(); return rect.top >= top && rect.bottom <= top + element.clientHeight;
      });
      return { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top };
    });
    releaseOlder();
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => window.reviewCaches.executionTranscriptCache.get("run-a:exec-run-a")?.startOffset), Buffer.byteLength(prefix),
      "the fetched page stays outside the layout while its boundary is above the reader");
    const heldTop = await page.locator(`[data-transcript-id="${anchor.id}"]`).evaluate(row => row.getBoundingClientRect().top);
    assert.ok(Math.abs(heldTop - anchor.top) <= 3, `Workbench auto-follow dragged the reading anchor ${heldTop - anchor.top}px`);
    const boundaryTop = await scroller.evaluate((element, id) => {
      const transcript = element.querySelector(".virtualized-transcript-container");
      element.scrollTop += transcript.getBoundingClientRect().top - element.getBoundingClientRect().top - 1;
      return element.querySelector(`[data-transcript-id="${id}"]`).getBoundingClientRect().top;
    }, anchor.id);
    await page.waitForFunction(() => window.reviewCaches.executionTranscriptCache.get("run-a:exec-run-a")?.startOffset === 0);
    await page.waitForTimeout(200);
    const top = await page.locator(`[data-transcript-id="${anchor.id}"]`).evaluate(row => row.getBoundingClientRect().top);
    assert.ok(Math.abs(top - boundaryTop) <= 3, `landing the older page moved the reading anchor ${top - boundaryTop}px`);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const latest = page.getByRole("button", { name: "Latest", exact: true });
    await latest.waitFor({ state: "visible" }); await latest.click();
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode === "latest");
    await page.waitForTimeout(100);
    assert.ok(await scroller.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight > 100),
      "Latest must release a preserved scrollback anchor without instantly snapping to the bottom");
    await page.waitForFunction(() => {
      const pane = document.querySelector(".initial-query-scroll");
      return !pane.dataset.transcriptScrollMode && pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 1;
    });
    await page.locator(".back-to-query-btn").click();
    await page.getByText("APP_PLANNER_plan-run-a", { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => window.reviewCaches.executionTranscriptCache.has("run-a:exec-run-a")));
    assert.ok(await page.evaluate(() => window.reviewCaches.planningTranscriptCache.has("run-a:plan-run-a")));
    assert.equal(plannerReads(), count);
    await page.locator('.react-flow__node[data-id="worker"]').click();
    await page.waitForFunction(() => !!window.reviewCaches.executionTranscriptCache.get("run-a:exec-run-a"));
    await page.waitForFunction(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      return scroll?.style.opacity === "1" &&
        scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 35;
    });
    assert.equal(await page.evaluate(() => window.reviewCaches.executionTranscriptCache.get("run-a:exec-run-a").text.includes("APP_OLDER_0")), true,
      "reopened Node reuses its bounded retained byte window");
    await page.locator('.run-item[data-run-id="run-b"]').click();
    await page.getByText("APP_PLANNER_plan-run-b", { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => [...window.reviewCaches.planningTranscriptCache.keys()].some(key => key.startsWith("run-a:"))),
      "recent conversations remain reusable within the global LRU limits");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    assert.ok(await page.evaluate(() => window.reviewCaches.planningTranscriptCache.size <= 20 && window.reviewCaches.executionTranscriptCache.size <= 20));
    assert.equal(await page.getByRole("button", { name: "Load earlier history", exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { releaseOlder?.(); await context.close(); }
});

test("Node navigation keeps history painted after the fade while older pages fill", { timeout: 30_000 }, async () => {
  const config = { repository: "/mock/node-reveal", model: "test/old", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = { runId: "", config: null, originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {} };
  const prefix = Array.from({ length: 65 }, (_, i) => startTool(`reveal-tool-${i}`, `echo ${i}`) +
    endTool(`reveal-tool-${i}`, `Result ${i}`) + assistant(`OLDER_REVEAL_${i}`)).join("");
  const tail = startTool("reveal-tail", "echo tail") + endTool("reveal-tail", "x".repeat(4000)) + assistant("NODE_REVEAL_BOTTOM");
  const data = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
  const snapshot = { ...empty, runId: "node-reveal", config, planType: "graph", phase: "completed", approved: true,
    originalGoal: "Node reveal regression", graph: { nodes: ["short", "paged"].map(name => ({ id: name, task: `Task ${name}` })), edges: [] },
    nodes: Object.fromEntries(["short", "paged"].map(name => [name, { status: "completed", revision: 1, instruction: "", error: null }])),
    executions: ["short", "paged"].map(name => ({ id: name, node: name, status: "completed", output: "",
      outputBytes: name === "paged" ? data.length : Buffer.byteLength(assistant("SHORT_NODE_REPLY")),
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: `session-${name}`, worktree: "/mock", before: "", after: "" })) };
  let releaseTail, releaseOlder;
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [snapshot.runId], conversations: fixtureSummaries([snapshot]), repositoryInfo: { path: config.repository, name: "Node reveal", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": result = { version: "1", snapshot: null }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_execution_output": {
        if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; });
        else if (body.executionId === "paged") await new Promise(resolve => { releaseTail = resolve; });
        const bytes = body.executionId === "paged" ? data : Buffer.from(assistant("SHORT_NODE_REPLY"));
        const start = body.executionId === "paged" && body.before === undefined ? split : 0;
        const end = body.before ?? bytes.length;
        result = { runId: body.runId, executionId: body.executionId, content: bytes.subarray(start, end).toString(),
          startOffset: start, nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, status: "completed" }; break;
      }
      default: throw new Error(`Unexpected API ${command}`);
    }
    try { await route.fulfill({ json: { result } }); } catch { /* Node navigation can abort its reader. */ }
  });
  try {
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    await page.locator(`[data-run-id="${snapshot.runId}"]`).click();
    for (const reducedMotion of ["no-preference", "reduce"]) {
      await page.emulateMedia({ reducedMotion });
      await page.locator('.react-flow__node[data-id="short"]').click();
      await page.getByText("SHORT_NODE_REPLY", { exact: true }).waitFor();
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      // This case measures a cold delayed fill in both motion modes, not the
      // warm LRU path covered by the navigation/cache regression above.
      await page.evaluate(async () => {
        const cache = await import("/src/services/transcriptCache.ts");
        cache.executionTranscriptCache.delete("node-reveal:paged");
      });
      await page.locator('.react-flow__node[data-id="paged"]').click();
      await page.locator('[data-execution-id="paged"] .transcript-loading').waitFor();
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) === 1);
      assert.ok(releaseTail, "hold the first history page, not only the older fill");
      const task = page.locator(".node-task-card");
      assert.equal(await task.isVisible(), false, `${reducedMotion}: the task must not flash while history is loading`);
      assert.ok(await task.evaluate(element => element.getBoundingClientRect().height) > 0,
        "the hidden task must keep its layout space so readiness cannot move the rows");
      await page.locator(".pane-bottom-chat textarea").waitFor({ state: "visible" });
      releaseTail(); releaseTail = undefined;
      await page.getByText("NODE_REVEAL_BOTTOM", { exact: true }).waitFor();
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) === 1);
      for (let i = 0; i < 100 && !releaseOlder; i++) await page.waitForTimeout(10);
      assert.ok(releaseOlder, "the short tail requests older history after its first visible page");
      await task.waitFor({ state: "visible" });
      await page.evaluate(() => {
        window.nodeRevealFrames = [];
        window.sampleNodeReveal = true;
        const sample = () => {
          const scroll = document.querySelector(".initial-query-scroll"), rect = scroll.getBoundingClientRect();
          const rows = [...scroll.querySelectorAll("[data-transcript-id]")];
          window.nodeRevealFrames.push({
            distanceFromBottom: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
            visibleRows: rows.filter(row => { const bounds = row.getBoundingClientRect(); return bounds.bottom > rect.top && bounds.top < rect.bottom; }).length,
          });
          if (window.sampleNodeReveal) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      releaseOlder(); releaseOlder = undefined;
      await page.waitForFunction(() => document.querySelector('[data-execution-id="paged"]').getAttribute("aria-busy") === "false");
      await page.waitForTimeout(400);
      const frames = await page.evaluate(() => { window.sampleNodeReveal = false; return window.nodeRevealFrames; });
      assert.ok(frames.length >= 3, "sample the visible history fill, not just its final frame");
      assert.ok(frames.every(frame => frame.visibleRows > 0),
        `${reducedMotion}: filling older history must not paint a blank viewport: ${JSON.stringify(frames.filter(frame => !frame.visibleRows))}`);
      assert.ok(frames.every(frame => frame.distanceFromBottom <= 35),
        `${reducedMotion}: history must not flash back to the top after the fade: ${JSON.stringify(frames.filter(frame => frame.distanceFromBottom > 35))}`);
    }
    assert.deepEqual(errors, []);
  } finally { releaseTail?.(); releaseOlder?.(); await context.close(); }
});

test("each Node record waits for its own first viewport fill instead of re-laying out mid-fade", { timeout: 30_000 }, async () => {
  const config = { repository: "/mock/node-fill", model: "test/old", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = { runId: "", config: null, originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {} };
  const prefix = Array.from({ length: 65 }, (_, i) => startTool(`fill-tool-${i}`, `echo ${i}`) +
    endTool(`fill-tool-${i}`, `Result ${i}`) + assistant(`FILLED_OLDER_${i}`)).join("");
  const tail = assistant("FILL_TAIL_ONLY");
  const data = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
  const snapshot = { ...empty, runId: "node-fill", config, planType: "graph", phase: "completed", approved: true,
    originalGoal: "Node fill regression", graph: { nodes: [{ id: "paged", task: "Task paged" }], edges: [] },
    nodes: { paged: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: "paged", node: "paged", status: "completed", output: "", outputBytes: data.length,
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "session-paged", worktree: "/mock", before: "", after: "" }] };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [snapshot.runId], conversations: fixtureSummaries([snapshot]), repositoryInfo: { path: config.repository, name: "Node fill", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": result = { version: "1", snapshot: null }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_execution_output": {
        // A local older read is fast but never synchronous. Keep it inside the
        // reveal fallback so this asserts the normal path, not the stall path.
        if (body.before !== undefined) await new Promise(resolve => setTimeout(resolve, 120));
        const start = body.before !== undefined ? 0 : body.tail ? split : 0;
        const end = body.before ?? data.length;
        result = { runId: body.runId, executionId: body.executionId, content: data.subarray(start, end).toString(),
          startOffset: start, nextOffset: end, totalBytes: data.length, complete: end === data.length, status: "completed" }; break;
      }
      default: throw new Error(`Unexpected API ${command}`);
    }
    try { await route.fulfill({ json: { result } }); } catch { /* navigation can abort its reader. */ }
  });
  try {
    // The fade is the behavior under test, so opt back into motion.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    await page.locator(`[data-run-id="${snapshot.runId}"]`).click();
    await page.locator('.react-flow__node[data-id="paged"]').click();
    await page.getByText("FILL_TAIL_ONLY", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.revealFillFrames = [];
      window.sampleRevealFill = true;
      const sample = () => {
        const scroll = document.querySelector(".initial-query-scroll");
        if (scroll) {
          const row = [...scroll.querySelectorAll("[data-transcript-id]")]
            .find(candidate => candidate.textContent?.includes("FILL_TAIL_ONLY"));
          const content = scroll.querySelector(".execution-transcript-content");
          const effectiveOpacity = Number(getComputedStyle(scroll).opacity) * (content ? Number(getComputedStyle(content).opacity) : 0);
          window.revealFillFrames.push({ opacity: effectiveOpacity,
            rowTop: row?.getBoundingClientRect().top ?? null,
            filled: scroll.scrollHeight > 2000,
            status: [...scroll.querySelectorAll(".transcript-history-status")].some(element => element.textContent) });
        }
        if (window.sampleRevealFill) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) === 1);
    await page.waitForTimeout(300);
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".execution-transcript-content")).opacity) === 1);
    const frames = await page.evaluate(() => { window.sampleRevealFill = false; return window.revealFillFrames; });
    const fading = frames.filter(frame => frame.opacity > 0.01 && frame.opacity < 0.99);
    assert.ok(fading.length >= 3, "sample the opacity transition itself");
    assert.ok(fading.every(frame => frame.filled), `the fill must commit before the record fade paints: ${JSON.stringify(fading)}`);
    assert.ok(fading.every(frame => frame.rowTop !== null));
    const tops = fading.map(frame => frame.rowTop);
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 1.5,
      `the newest row must not move while the conversation fades in: ${JSON.stringify(fading)}`);
    assert.ok(fading.every(frame => !frame.status), "automatic fill stays silent, so it cannot shift the transcript");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("switching conversations on a large viewport stays anchored to the newest rows while history fills", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/large-switch", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = { runId: "", config: null, originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {} };
  const longHistory = tag => Array.from({ length: 65 }, (_, i) =>
    startTool(`${tag}-tool-${i}`, `echo ${tag}-${i}`) + endTool(`${tag}-tool-${i}`, `RESULT_${tag}_${i}`) +
    assistant(`${tag} assistant message ${i}`)).join("");
  // Estimated virtual-row padding exceeds two viewports, but the measured
  // folded cards do not. Readiness must use their actual rendered height.
  const shortTail = tag => (tag === "serial-paged"
    ? Array.from({ length: 46 }, (_, i) => startTool(`${tag}-tail-${i}`, `echo ${i}`) +
      endTool(`${tag}-tail-${i}`, "x".repeat(4000))).join("")
    : startTool(`${tag}-tail`, `echo ${tag}-tail`) + endTool(`${tag}-tail`, "x".repeat(4000))) +
    assistant(`BOTTOM_MARKER_${tag}`);

  const runs = {
    "graph-paged": {
      ...empty, runId: "graph-paged", config, planType: "graph", phase: "completed", approved: true,
      planningId: "plan-latest",
      originalGoal: "TOP_USER_GOAL_graph-paged", graph: { nodes: [{ id: "worker", task: "Worker task" }], edges: [] },
      plan: { executionBatches: [["worker"]], terminals: ["worker"], warnings: [] },
      nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
      events: [
        { type: "created", sequence: 1, planning_id: "plan-older", timestamp: 1 },
        { type: "graph_revised", sequence: 2, planning_id: "plan-latest", timestamp: 2 },
      ],
    },
    "serial-paged": {
      ...empty, runId: "serial-paged", config, planType: "serial", phase: "completed", approved: true,
      originalGoal: "TOP_USER_GOAL_serial-paged", graph: { nodes: [{ id: "task", task: "TOP_USER_GOAL_serial-paged" }], edges: [] },
      nodes: { task: { status: "completed", revision: 1, instruction: "", error: null } },
      executions: [{ id: "exec-paged", node: "task", status: "completed", output: "", outputBytes: 100_000,
        revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s-1", worktree: "/mock", before: "", after: "" }],
    },
    "serial-multiturn": {
      ...empty, runId: "serial-multiturn", config, planType: "serial", phase: "completed", approved: true,
      originalGoal: "TOP_USER_GOAL_serial-multiturn", graph: { nodes: [{ id: "task", task: "TOP_USER_GOAL_serial-multiturn" }], edges: [] },
      nodes: { task: { status: "completed", revision: 2, instruction: "Follow-up instruction", error: null } },
      executions: [
        { id: "exec-turn-1", node: "task", status: "completed", output: "", outputBytes: 50_000,
          revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s-2", worktree: "/mock", before: "", after: "" },
        { id: "exec-turn-2", node: "task", status: "completed", output: "", outputBytes: 1_000,
          revision: 2, attempt: 2, startedAt: 3, completedAt: 4, sessionId: "s-2", worktree: "/mock", before: "", after: "" },
      ],
      events: [
        { type: "invalidated", sequence: 1, target: "task", human: true, instruction: "Follow-up instruction", timestamp: 3 },
      ],
    },
  };

  const serialPagedPrefix = longHistory("serial-paged");
  const serialPagedTail = shortTail("serial-paged");
  const serialPagedFull = serialPagedPrefix + serialPagedTail;
  let failHistory = false;

  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (failHistory && ["get_planning_output", "get_execution_output"].includes(command)) {
      return route.fulfill({ status: 500, json: { error: "Mock transcript read failed" } });
    }
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: Object.keys(runs), conversations: fixtureSummaries(Object.values(runs)),
        repositoryInfo: { path: config.repository, name: "Large Switch", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = runs[body.runId] || empty; break;
      case "snapshot_if_changed": result = { version: body.runId, snapshot: null }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        if (body.planningId === "plan-older") {
          await new Promise(resolve => setTimeout(resolve, 500));
          const content = longHistory("graph-paged");
          result = { planningId: body.planningId, role: "planner", content, startOffset: 0,
            nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false };
        } else {
          const content = shortTail("graph-paged");
          result = { planningId: body.planningId, role: "planner", content, startOffset: 0,
            nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false };
        }
        break;
      }
      case "get_execution_output": {
        if (body.executionId === "exec-paged") {
          const total = Buffer.byteLength(serialPagedFull);
          const prefixBytes = Buffer.byteLength(serialPagedPrefix);
          if (body.before !== undefined) {
            await new Promise(resolve => setTimeout(resolve, 500));
            result = { runId: body.runId, executionId: body.executionId, content: serialPagedPrefix,
              startOffset: 0, nextOffset: prefixBytes, totalBytes: total, complete: false, status: "completed" };
          } else {
            await new Promise(resolve => setTimeout(resolve, 500));
            result = { runId: body.runId, executionId: body.executionId, content: serialPagedTail,
              startOffset: prefixBytes, nextOffset: total, totalBytes: total, complete: true, status: "completed" };
          }
        } else if (body.executionId === "exec-turn-1") {
          await new Promise(resolve => setTimeout(resolve, 500));
          const content = longHistory("serial-multiturn");
          result = { runId: body.runId, executionId: body.executionId, content, startOffset: 0,
            nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, status: "completed" };
        } else {
          const content = shortTail("serial-multiturn");
          result = { runId: body.runId, executionId: body.executionId, content, startOffset: 0,
            nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, status: "completed" };
        }
        break;
      }
      default: throw new Error(`Unexpected API ${command}`);
    }
    try { await route.fulfill({ json: { result } }); } catch {}
  });

  try {
    await page.setViewportSize({ width: 1440, height: 1350 });
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    await page.evaluate(async () => { window.switchCache = await import("/src/services/transcriptCache.ts"); });

    const switchAndMeasure = async runId => {
      await page.evaluate(targetRunId => {
        window.switchSamples = [];
        window.samplingSwitch = true;
        const sample = () => {
          const scroll = document.querySelector(".initial-query-scroll");
          const stream = document.querySelector(".chat-messages-stream");
          const topPrompt = [...document.querySelectorAll(".chat-bubble-user")].find(el =>
            el.textContent?.includes(`TOP_USER_GOAL_${targetRunId}`));
          if (scroll && stream && topPrompt) {
            const scrollOpacity = Number(getComputedStyle(scroll).opacity);
            const streamOpacity = Number(getComputedStyle(stream).opacity);
            if (scrollOpacity > 0.01 && streamOpacity > 0.01) {
              const scrollRect = scroll.getBoundingClientRect();
              const promptRect = topPrompt.getBoundingClientRect();
              window.switchSamples.push({
                scrollTop: scroll.scrollTop,
                scrollHeight: scroll.scrollHeight,
                clientHeight: scroll.clientHeight,
                distanceFromBottom: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
                historyFilled: targetRunId === "graph-paged"
                  ? window.switchCache.planningTranscriptCache.has("graph-paged:plan-older")
                  : targetRunId === "serial-paged"
                    ? window.switchCache.executionTranscriptCache.get("serial-paged:exec-paged")?.startOffset === 0
                    : window.switchCache.executionTranscriptCache.has("serial-multiturn:exec-turn-1") &&
                      window.switchCache.executionTranscriptCache.has("serial-multiturn:exec-turn-2"),
                topPromptVisible: promptRect.bottom > scrollRect.top + 4 && promptRect.top < scrollRect.bottom,
              });
            }
          }
          if (window.samplingSwitch) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, runId);

      await page.locator(`.run-item[data-run-id="${runId}"]`).click();
      await page.getByText(`BOTTOM_MARKER_${runId}`, { exact: true }).waitFor();
      await page.waitForFunction(() => {
        const scroll = document.querySelector(".initial-query-scroll");
        return scroll && Number(getComputedStyle(scroll).opacity) > 0.99;
      });
      await page.waitForTimeout(120);
      const samples = await page.evaluate(() => {
        window.samplingSwitch = false;
        return window.switchSamples;
      });
      assert.ok(samples.length >= 3, `${runId}: expected visible frame samples`);
      for (const frame of samples) {
        // The conversation reveals on the first byte page and fills its viewport
        // behind the visible frame. It must stay anchored to the newest rows so
        // the fill never jumps the reader or drops them mid-history.
        assert.ok(frame.distanceFromBottom <= 35,
          `${runId}: visible frame was not anchored at the bottom: ${JSON.stringify(frame)}`);
      }
      // The fill still completes without any user gesture, and once it has grown
      // the conversation the top user prompt is scrolled out instead of left on
      // screen (a short tail legitimately fits the viewport until then).
      await page.waitForFunction(targetRunId => {
        const cache = window.switchCache;
        return targetRunId === "graph-paged"
          ? cache.planningTranscriptCache.has("graph-paged:plan-older")
          : targetRunId === "serial-paged"
            ? cache.executionTranscriptCache.get("serial-paged:exec-paged")?.startOffset === 0
            : cache.executionTranscriptCache.has("serial-multiturn:exec-turn-1") &&
              cache.executionTranscriptCache.has("serial-multiturn:exec-turn-2");
      }, runId, { timeout: 5000 });
      await page.waitForTimeout(60);
      const settled = await page.evaluate(targetRunId => {
        const scroll = document.querySelector(".initial-query-scroll");
        const topPrompt = [...document.querySelectorAll(".chat-bubble-user")].find(el =>
          el.textContent?.includes(`TOP_USER_GOAL_${targetRunId}`));
        const scrollRect = scroll.getBoundingClientRect();
        const promptRect = topPrompt.getBoundingClientRect();
        return {
          distanceFromBottom: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
          topPromptVisible: promptRect.bottom > scrollRect.top + 4 && promptRect.top < scrollRect.bottom,
        };
      }, runId);
      assert.equal(settled.topPromptVisible, false,
        `${runId}: top user prompt flashed back into view after the fill settled`);
      assert.ok(settled.distanceFromBottom <= 35,
        `${runId}: settled frame was not anchored at the bottom: ${JSON.stringify(settled)}`);
    };
    for (const reducedMotion of ["no-preference", "reduce"]) {
      await page.emulateMedia({ reducedMotion });
      for (const runId of ["graph-paged", "serial-paged", "serial-multiturn", "graph-paged", "serial-paged"]) {
        await switchAndMeasure(runId);
      }
    }
    // Without a time-based reveal, a failed read must still show its error and
    // permit retry instead of leaving the conversation permanently transparent.
    for (const runId of ["graph-paged", "serial-paged"]) {
      failHistory = true;
      // A read failure requires a cold read, not a successfully reused LRU tail.
      await page.evaluate(runId => window.switchCache.invalidateTranscriptCaches(runId), runId);
      await page.locator(`.run-item[data-run-id="${runId}"]`).click();
      const alert = page.getByRole("alert").filter({ hasText: "Mock transcript read failed" });
      await alert.waitFor({ state: "visible" });
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      failHistory = false;
      // A background retry may succeed between reading the error and clicking;
      // the recovery contract is the rendered marker, not one transient button.
      if (await alert.isVisible().catch(() => false)) {
        await alert.getByRole("button", { name: "Retry", exact: true }).click({ timeout: 3000 }).catch(() => {});
      }
      await page.getByText(`BOTTOM_MARKER_${runId}`, { exact: true }).waitFor();
      await alert.waitFor({ state: "detached" });
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("reopening a cached execution skips card entrances across catch-up pages but not live output", async () => {
  const cached = assistant("Cached reply");
  const first = cached + startTool("first", "echo first") + endTool("first", "first");
  let data = first + startTool("second", "echo second");
  const { context, page, errors } = await newPage(async route => {
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const { runId, executionId, offset } = route.request().postDataJSON();
    const end = offset < first.length ? first.length : data.length;
    return route.fulfill({ json: { result: { runId, executionId, content: data.slice(offset, end),
      startOffset: offset, nextOffset: end, totalBytes: data.length, complete: end === data.length, status: "running" } } });
  });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(`${ui.origin}/__history?case=nodeEntry&mode=serial`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.enterNode);
    await page.evaluate(async ({ cached, bytes }) => {
      const { executionTranscriptCache } = await import("/src/services/transcriptCache.ts");
      executionTranscriptCache.set("node-entry:worker-exec", { text: cached, offset: cached.length, complete: false });
      window.audit.setOutputBytes(bytes);
      window.audit.enterNode();
    }, { cached, bytes: data.length });
    const cards = page.locator(".tool-call-card");
    await cards.nth(1).waitFor({ state: "attached" });
    assert.equal(await page.locator(".tool-call-card.appear-active, .card-reveal.entering").count(), 0);
    data += startTool("live", "echo live");
    await cards.nth(2).waitFor({ state: "attached" });
    assert.equal(await cards.nth(2).evaluate(card => card.classList.contains("appear-active")), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("entering an ongoing execution skips card entrance on existing running cards while animating later live cards", { timeout: 30_000 }, async () => {
  const initial = line({ type: "message_start", message: { role: "assistant", content: [] } })
    + line({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } })
    + line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Existing reasoning in progress" } });
  let data = initial;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const bytes = Buffer.from(data);
    const start = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
    const content = bytes.subarray(start).toString();
    try {
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId, content,
        startOffset: start, nextOffset: bytes.length, totalBytes: bytes.length,
        complete: true, status: "running",
      } } });
    } catch {}
  });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(`${ui.origin}/__history?case=nodeEntry&mode=serial`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.enterNode);
    await page.evaluate(bytes => {
      window.audit.setOutputBytes(bytes);
      window.audit.enterNode();
    }, Buffer.byteLength(initial));
    const thinkingCard = page.locator(".thinking-card");
    await thinkingCard.waitFor();
    const initialState = await thinkingCard.evaluate(card => ({
      appearActive: card.classList.contains("appear-active"),
      revealEntering: !!card.closest(".card-reveal")?.classList.contains("entering"),
    }));
    assert.deepEqual(initialState, { appearActive: false, revealEntering: false },
      "existing running cards must not replay an entrance animation when entering a conversation");

    data = initial + startTool("live-after-entry", "echo live");
    const toolCard = page.locator(".tool-call-card");
    await toolCard.waitFor({ state: "attached" });
    const liveState = await toolCard.evaluate(card => ({
      appearActive: card.classList.contains("appear-active"),
      revealEntering: !!card.closest(".card-reveal")?.classList.contains("entering"),
    }));
    assert.deepEqual(liveState, { appearActive: true, revealEntering: true },
      "subsequent live cards arriving after entry still animate in");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
