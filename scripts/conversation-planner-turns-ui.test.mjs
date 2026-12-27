import { fixturePoll, completeFrame } from "./fixtures/ui-api.mjs";
import { homeFixture, planningActivity, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerConversationHistory, line, assistant, startTool, endTool } from "./fixtures/conversation-history-ui.mjs";

const { newPage, stream, ui } = registerConversationHistory(import.meta.url);

const proposal = (runId, sequence) => runFixture(runId, sequence, {
  approvalSequence: sequence, turnOutcome: { status: "awaiting_approval", sequence },
});

for (const mode of ["graph", "serial"]) {
  test(`${mode}: an accepted follow-up cannot claim an identical pending message with another request ID`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const text = body.executionId === "answered" ? assistant("ACCEPTED_FOLLOWUP_RESPONSE") : "";
      return route.fulfill({ json: { result: fixtureExecutionPage(body, [{ runId: "footer-run", executions: [
        { id: body.executionId, status: "completed", output: text },
      ] }]) } });
    });
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setMessages);
      await page.evaluate(() => {
        const runId = "footer-run", node = "task";
        const execution = (id, attempt) => ({ id, node, status: "completed", revision: attempt, attempt,
          sessionId: "session", worktree: "/mock", before: "", after: "", output: "", startedAt: attempt, completedAt: attempt + 1 });
        const first = execution("opening", 1), answered = execution("answered", 2);
        window.audit.setExecutions([first, answered]);
        window.audit.finish();
        window.audit.setMessages([
          { id: "initial", role: "user", text: "Initial task" },
          ...["accepted", "pending"].map(id => ({ id, role: "user", text: "same follow-up", node, runId,
            steerRequestId: id, pendingExecution: id === "pending", files: [{ name: `${id}.txt`, size: 1, type: "text/plain" }] })),
        ]);
        window.audit.setBatchSnapshot({ events: [
          { type: "started", sequence: 1, timestamp: 1, execution: first, message_sequences: [] },
          { type: "invalidated", sequence: 2, timestamp: 2, target: node, instruction: "same follow-up", request_id: "accepted", human: true },
          { type: "started", sequence: 3, timestamp: 3, execution: answered, message_sequences: [2] },
        ] });
      });
      await page.getByText("ACCEPTED_FOLLOWUP_RESPONSE", { exact: true }).waitFor();
      const order = await page.evaluate(() => {
        const row = name => [...document.querySelectorAll(".chat-message-row.user")].find(row => row.textContent.includes(name));
        const accepted = row("accepted.txt"), pending = row("pending.txt"), response = document.querySelector('[data-execution-id="answered"]');
        return !!accepted && !!pending && !!response &&
          !!(accepted.compareDocumentPosition(response) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          !!(response.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.ok(order, "the accepted message owns its response; the other request remains after it");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const mode of ["graph", "serial"]) {
  test(`${mode}: a discarded version cannot hide a new durable turn with the same text`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      return route.fulfill({ json: { result: fixtureExecutionPage(body, [{ runId: "footer-run", executions: [
        { id: body.executionId, status: "completed", output: body.executionId === "answered" ? assistant("NEW_BRANCH_RESPONSE") : "" },
      ] }]) } });
    });
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setMessages);
      await page.evaluate(() => {
        const runId = "footer-run", node = "task";
        const make = (id, attempt) => ({ id, node, status: "completed", revision: attempt, attempt, sessionId: "session",
          worktree: "/mock", before: "", after: "", output: "", startedAt: attempt, completedAt: attempt + 1 });
        const [opening, old, discarded, replacement, answered] = ["opening", "old", "discarded", "replacement", "answered"].map((id, index) => make(id, index + 1));
        window.audit.setExecutions([opening, old, discarded, replacement, answered]);
        window.audit.finish();
        window.audit.setMessages([
          { id: "initial", role: "user", text: "Initial task" },
          { id: "edited", role: "user", text: "revised request", node, runId, currentVersionIndex: 1, versions: [
            { id: "v1", text: "original request", timestamp: 1, subsequentEntries: [{ id: "discarded-message", role: "user", text: "reused instruction", node, runId }] },
            { id: "v2", text: "revised request", timestamp: 6, subsequentEntries: [] },
          ] },
        ]);
        window.audit.setBatchSnapshot({ supersededExecutionIds: [old.id, discarded.id], events: [
          { type: "started", sequence: 1, timestamp: 1, execution: opening, message_sequences: [] },
          { type: "invalidated", sequence: 2, timestamp: 2, target: node, instruction: "original request", human: true },
          { type: "started", sequence: 3, timestamp: 3, execution: old, message_sequences: [2] },
          { type: "invalidated", sequence: 4, timestamp: 4, target: node, instruction: "reused instruction", human: true },
          { type: "started", sequence: 5, timestamp: 5, execution: discarded, message_sequences: [4] },
          { type: "conversation_edited", retained_steer_sequences: [], sequence: 6, timestamp: 6, target: node, nodes: [node], instruction: "revised request",
            old_instruction: "original request", from_execution_id: old.id, from_event_sequence: 2, first_turn: false },
          { type: "started", sequence: 7, timestamp: 7, execution: replacement, message_sequences: [] },
          { type: "invalidated", sequence: 8, timestamp: 8, target: node, instruction: "reused instruction", request_id: "new-request", human: true },
          { type: "started", sequence: 9, timestamp: 9, execution: answered, message_sequences: [8] },
        ] });
      });
      await page.getByText("NEW_BRANCH_RESPONSE", { exact: true }).waitFor();
      assert.equal(await page.locator(".chat-message-row.user", { hasText: "reused instruction" }).count(), 1,
        "the new request stays visible while the discarded request remains hidden");
      await page.evaluate(async () => {
        window.audit.setMessages(messages => [...messages, { id: "pending-after-edit", role: "user", text: "original request",
          node: "task", runId: "footer-run", steerRequestId: "pending-after-edit", pendingExecution: true }]);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal(await page.locator(".chat-message-row.user", { hasText: "original request" }).count(), 1,
        "a new pending request cannot be discarded because it repeats the pre-edit text");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("actual App shows a Planner follow-up while its turn is stalled before launch", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/stalled-append", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const running = { ...empty, ...runFixture("stalled-run", 1, workerActivity), config, planType: "graph", phase: "running", approved: true, planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "running", revision: 1, instruction: "", error: null } },
    executions: [{ id: "running-execution", node: "worker", status: "running", revision: 1, attempt: 1,
      startedAt: 1, completedAt: null, sessionId: "worker-session", worktree: "/mock/stalled-append-worker",
      before: "", after: null, output: "", outputBytes: 0 }],
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  let streamed = null;
  const stops = [];
  stream.onPlanStream = (body, res) => {
    assert.equal(body.revisionRunId, running.runId);
    streamed = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started
data: ${JSON.stringify({ runId: running.runId })}

`);
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [running.runId], conversations: fixtureSummaries([running]), repositoryInfo: { path: config.repository, name: "Stalled append", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = running; break;
      case "control":
        stops.push([body.action, body.runId, body.planningId]);
        if (stops.length === 1) return route.fulfill({ status: 409, json: { error: "Rejected Planner Stop" } });
        result = running; break;
      case "snapshot_if_changed": result = { version: "running", snapshot: running }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const content = assistant("Old planner turn");
        result = { planningId: body.planningId, role: "planner", content: body.offset ? "" : content,
          startOffset: body.offset ?? 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "",
        startOffset: body.offset ?? 0, nextOffset: 0, totalBytes: 0, complete: true, status: "running" }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await context.addInitScript(() => localStorage.setItem("pi_n_execution_overview_v1", "1"));
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="stalled-run"]').click();
    await page.locator(".pane-bottom-chat").first().waitFor();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("APPEND_DURING_RUN");
    await page.getByText("Old planner turn", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.workingTops = [];
      const sample = () => {
        const inner = document.querySelector(".working-indicator-inner");
        if (inner) window.workingTops.push(inner.getBoundingClientRect().top);
        if (!inner || getComputedStyle(inner).opacity !== "1") requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await input.press("Enter");
    await page.waitForFunction(() => window.workingTops.length > 0 &&
      getComputedStyle(document.querySelector(".working-indicator-inner")).opacity === "1");
    const tops = await page.evaluate(() => window.workingTops);
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 1, `Working slid on Planner follow-up entry: ${tops}`);
    await page.locator('.chat-bubble-user', { hasText: "APPEND_DURING_RUN" }).waitFor();
    for (let i = 0; !streamed && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(streamed, "the stalled Planner turn started");
    assert.equal(await page.locator('.chat-bubble-user', { hasText: "APPEND_DURING_RUN" }).count(), 1);
    await page.locator(".planner-result-cards.is-hidden").waitFor({ state: "attached" });
    const stop = page.getByRole("button", { name: "Click to interrupt execution", exact: true });
    await stop.click();
    // The snapshot still names old-plan. Wait for this request's exact start.
    streamed.write('event: run_started\ndata: {"runId":"stalled-run","planningId":"stalled-append"}\n\n');
    await page.getByRole("alert").filter({ hasText: "Rejected Planner Stop" }).waitFor();
    const response = page.waitForResponse(reply => reply.url().endsWith("/api/control"));
    await stop.click();
    await response;
    assert.deepEqual(stops, Array(2).fill(["stop_planner", running.runId, "stalled-append"]));
    assert.deepEqual(errors, []);
  } finally {
    stream.onPlanStream = undefined; streamed?.destroy(); stream.response = undefined; await context.close();
  }
});

test("actual App preserves a landing draft while authoritative bootstrap blocks a turn", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/bootstrap-gate", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const saved = { ...empty, ...runFixture("fast", 1), config, planType: "graph", approved: true, phase: "completed",
    originalGoal: "Existing conversation", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    plan: { rootNodes: ["worker"], executionBatches: [["worker"]], terminals: ["worker"], warnings: [] },
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  let releaseBootstrap;
  const bootstrapGate = new Promise(resolve => { releaseBootstrap = resolve; });
  let planRequests = 0;
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "bootstrap") {
      await bootstrapGate;
      return route.fulfill({ json: { result: { config, snapshot: empty, runs: [saved.runId], conversations: fixtureSummaries([saved]),
        repositoryInfo: { path: config.repository, name: "Bootstrap gate", branch: "main", head: "", clean: true }, dataPath: "/mock" } } });
    }
    if (command === "plan_goal_stream") {
      planRequests += 1;
      return route.fulfill({ json: { result: {} } });
    }
    let result;
    switch (command) {
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = saved; break;
      case "snapshot_if_changed": result = { version: "fixed", snapshot: saved }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": result = { planningId: body.planningId, role: "planner", content: "",
        startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.addInitScript(({ config, saved }) => {
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: config.repository, path: config.repository,
        name: "Bootstrap gate", branch: "main", clean: true, lastOpened: 1 }]));
      localStorage.setItem("pi_n_data_path", "/mock");
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_config", JSON.stringify(config));
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_workspace_runs", JSON.stringify({ [config.repository]: [saved.runId] }));
      localStorage.setItem("pi-n-format-v1:/mock:pi_n_run_labels", JSON.stringify({ [saved.runId]: "Existing conversation" }));
    }, { config, saved });
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    assert.equal(await page.locator('[data-run-id="fast"]').count(), 0,
      "cached Run hints must wait for authoritative ownership");
    const input = page.locator(".landing-screen textarea");
    await input.waitFor();
    await input.fill("KEEP_PLANNER_DRAFT");
    await input.press("Enter");
    const bannerContent = page.locator(".floating-error-content").filter({ hasText: "Backend settings are still loading" });
    await bannerContent.waitFor();
    assert.ok(await bannerContent.evaluate(el => el.scrollWidth === el.clientWidth && el.scrollHeight === el.clientHeight),
      "the short bootstrap warning should fit without scrollbars");
    await page.waitForTimeout(100);
    assert.equal(await input.inputValue(), "KEEP_PLANNER_DRAFT", "a blocked Planner turn must keep the draft");
    assert.equal(planRequests, 0, "a blocked Planner turn must not reach the backend");
    assert.equal(await page.locator('.chat-bubble-user', { hasText: "KEEP_PLANNER_DRAFT" }).count(), 0);
    releaseBootstrap();
    await page.locator('[data-run-id="fast"]').waitFor();
    assert.equal(await input.inputValue(), "KEEP_PLANNER_DRAFT", "bootstrap cannot overwrite the retained draft");
    assert.equal(planRequests, 0);
    assert.deepEqual(errors, []);
  } finally {
    releaseBootstrap();
    await context.close();
  }
});

test("actual App re-attaches a running revision plan without locking", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/recovered-revision", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const summary = { planningId: "revision-plan", status: "running", goal: "Add a cleanup node", planType: "graph",
    runId: "recovered-run", repository: config.repository, createdAt: 2, worktree: "/mock/revision-workspace",
    roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const saved = { ...empty, ...runFixture("recovered-run", 1, planningActivity), config, planType: "graph", phase: "running", approved: true,
    planningId: summary.planningId, planning: summary,
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Worker" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [saved.runId], conversations: fixtureSummaries([saved]), repositoryInfo: { path: config.repository, name: "Recovered", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [saved]); break;
      case "load_run": case "snapshot": case "history": result = saved; break;
      case "snapshot_if_changed": result = { version: "recovered", snapshot: saved }; break;
      case "control":
        saved.events.push({ type: "planner_steer_submitted", sequence: 2, timestamp: 2,
          planning_id: summary.planningId, request_id: body.requestId, instruction: body.instruction, receipt_in_metadata: true });
        Object.assign(saved, runFixture(saved.runId, 2, planningActivity));
        result = saved;
        break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": case "get_planning": result = command === "get_planning" ? summary : [summary]; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      default: result = { planningId: summary.planningId, role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: false, running: true };
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_execution_overview_v1", "1"));
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="recovered-run"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.waitFor();
    assert.equal(await input.isDisabled(), false, "recovering a plan must not lock the composer");
    await page.locator(".planner-result-cards.is-hidden").waitFor({ state: "attached" });
    // No local SSE admission exists. The running summary, not the original
    // Created event or the latest displayed log, must own a new gesture.
    await input.fill("Only the recovered revision");
    const sent = page.waitForRequest(request => request.url().endsWith("/api/control"));
    await input.press("Enter");
    const body = (await sent).postDataJSON();
    assert.equal(body.action, "steer_planner");
    assert.equal(body.runId, summary.runId);
    assert.equal(body.planningId, summary.planningId);
    assert.match(body.requestId, /^[0-9a-f-]{36}$/);
    await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea").value === "");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a live Planner turn keeps the node conversation the reader opened", { timeout: 45_000 }, async () => {
  // The Planner turn settles while the reader is inspecting a node. Settling it
  // updates the Planner transcript and graph, but it is not a view change: the
  // node the reader opened must stay mounted.
  const config = { repository: "/mock/live-node-view", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const running = { ...empty, ...runFixture("live-node-view-run", 1, { active: true, live: true }), config, planType: "graph", phase: "running", approved: true, planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Worker" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: "worker-execution", node: "worker", status: "completed", revision: 1, attempt: 1,
      startedAt: 1, completedAt: 2, sessionId: "worker-session", worktree: "/mock/live-node-view-worker",
      before: "", after: "head", output: "", outputBytes: 0 }],
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  const completed = { ...running, ...runFixture(running.runId, 2), planningId: "new-plan",
    events: [...running.events, { type: "graph_revised", sequence: 2, planning_id: "new-plan", timestamp: 2,
      planning: { planningId: "new-plan", status: "success", createdAt: 2 } }] };
  let streamed = null;
  stream.onPlanStream = (_body, res) => {
    streamed = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: running.runId, planningId: completed.planningId })}\n\n`);
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [running.runId], conversations: fixtureSummaries([running]), repositoryInfo: { path: config.repository, name: "Live node view", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = running; break;
      case "snapshot_if_changed": result = { version: "live-node-view", snapshot: running }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const content = assistant("Old planner turn");
        result = { planningId: body.planningId, role: "planner", content: body.offset ? "" : content,
          startOffset: body.offset ?? 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: assistant("WORKER_REPLY"),
        startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="live-node-view-run"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.waitFor();
    await input.fill("REVISE WHILE READING NODE"); await input.press("Enter");
    for (let i = 0; !streamed && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(streamed, "the Planner turn started");
    await page.locator('.react-flow__node[data-id="worker"]').click();
    const heading = page.locator(".conversation-heading h2");
    await heading.waitFor();
    assert.equal(await heading.textContent(), "worker");
    await page.waitForTimeout(2500);
    assert.equal(await heading.textContent(), "worker",
      "a running Planner stream must not close the node conversation");
    streamed.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_start", message: { role: "assistant", content: [] } } })}\n\n`);
    streamed.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "REVISED ANSWER" }] } } })}\n\n`);
    streamed.write(`event: complete\ndata: ${completeFrame(completed)}\n\n`);
    streamed.end(); streamed = null;
    await page.waitForTimeout(800);
    assert.equal(await heading.textContent(), "worker",
      "a settled Planner turn must not unmount the node conversation the reader opened");
    assert.deepEqual(errors, []);
  } finally {
    stream.onPlanStream = undefined; streamed?.destroy();
    await context.close();
  }
});

test("Planner scrollback reads the retained end and invalidates it on an earlier edit of the same log", { timeout: 30_000 }, async () => {
  const user = text => line({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  const opening = user("Initial task") + assistant("保留的第一条答复");
  const retained = opening + user("rewritten input") + assistant("SECOND_REPLY");
  const data = Buffer.from(retained + assistant("ABANDONED_TAIL"));
  const ends = [Buffer.byteLength(retained), Buffer.byteLength(opening)];
  const reads = [];
  const { context, page, errors } = await newPage(route => {
    const body = route.request().postDataJSON();
    if (body.planningId !== "cut-log") return route.fulfill({ json: { result: {} } });
    reads.push(body);
    const end = body.before ?? data.length;
    // Model a long abandoned suffix filling the unbounded tail page.
    const start = body.tail && end === data.length ? ends[0] : body.offset;
    return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner",
      content: data.subarray(start, end).toString(), startOffset: start, nextOffset: end,
      totalBytes: data.length, complete: end === data.length, running: false, projection: body.projection } } });
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setBatchSnapshot);
    for (let i = 0; i <= ends.length; i++) {
      const requested = i < ends.length && page.waitForRequest(req => req.url().endsWith("/get_planning_output") && req.postDataJSON()?.planningId === "cut-log");
      await page.evaluate(positions => window.audit.setBatchSnapshot({
        phase: "awaiting_approval", planningId: "cut-log", planning: { planningId: "cut-log", roles: {} },
        events: [{ type: "created", sequence: 1, timestamp: 1, planning_id: "cut-log" },
          ...positions.map((end_offset, index) => ({
            type: "planner_conversation_edited", sequence: 2 + index, timestamp: 2 + index,
            old_instruction: "unavailable", instruction: "different", planner_cut: {
              replacement: { planning_id: `edit-${index}`, request_id: `edit-${index}` },
              removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: "cut-log", request_id: "s" + index, end_offset },
            },
          }))],
      }), [...ends, undefined].slice(0, i + 1));
      if (!requested) {
        await page.getByText("保留的第一条答复", { exact: true }).waitFor({ state: "detached" });
        await page.locator('.planning-activity[aria-busy="false"]').waitFor();
        assert.equal(await page.locator(".planning-activity-output").count(), 0);
        break;
      }
      const body = (await requested).postDataJSON();
      assert.equal(body.before, ends[i]);
      assert.equal(body.tail, true);
      await page.getByText("保留的第一条答复", { exact: true }).waitFor();
      await page.getByText("SECOND_REPLY", { exact: true }).waitFor({ state: i ? "detached" : "visible" });
      assert.equal(await page.getByText("ABANDONED_TAIL", { exact: true }).count(), 0);
    }
    assert.deepEqual(reads.map(body => body.before), ends);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a task named planner cannot contribute a local turn to the Planner conversation", async t => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  t.after(() => context.close());
  await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.audit?.setMessages);
  await page.evaluate(() => {
    window.audit.setBatchSnapshot({ graph: { nodes: [{ id: "planner", task: "Work" }], edges: [] },
      nodes: { planner: { status: "running", revision: 1 } } });
    window.audit.setMessages([
      { id: "opening", role: "user", text: "Initial task" },
      { id: "worker", role: "user", text: "Task only", node: "planner", conversationKind: "task",
        runId: "footer-run", executionId: "worker", delivery: "steered", steerRequestId: "worker" },
      { id: "revision", role: "user", text: "Planner only" },
    ]);
  });
  await page.getByText("Planner only", { exact: true }).waitFor();
  assert.equal(await page.getByText("Task only", { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test("mounted Planner history retires unavailable and removed sources without reviving local fallbacks", { timeout: 30_000 }, async () => {
  const user = content => line({ type: "message_start", message: { role: "user", content } });
  const outputs = {
    first: user("Initial task") + assistant("VISIBLE_REPLY"),
    inline: user("Repeat") + assistant("OLD_REPLY"),
    replacement: assistant("OLD_REPLACEMENT_REPLY"),
  };
  const reads = [];
  const { context, page, errors } = await newPage(route => {
    const { planningId, offset } = route.request().postDataJSON();
    if (!Object.hasOwn(outputs, planningId)) return route.fulfill({ json: { result: {} } });
    const bytes = Buffer.from(outputs[planningId]);
    reads.push(planningId);
    return route.fulfill({ json: { result: { planningId, role: "planner", content: bytes.subarray(offset).toString(),
      startOffset: offset, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: false } } });
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setBatchSnapshot);
    const turns = Object.keys(outputs).map((planningId, i) => ({
      planningId, createdAt: i * 100 + 10, goal: ["Initial task", "Repeat", "OLD_PROMPT"][i], roles: {}, status: "success",
    }));
    const snapshot = { phase: "awaiting_approval", planningId: "replacement", planning: turns[2],
      events: turns.map((planning, i) => ({ type: i ? "graph_revised" : "created", sequence: i + 1, timestamp: planning.createdAt, planning })) };
    await page.evaluate(state => {
      window.audit.setMessages(["Initial task", "Repeat", "OLD_PROMPT", "Repeat"].map((text, index) => ({
        id: "message-" + index, role: "user", text, timestamp: index * 100,
        plannerAttemptId: state.events[index]?.planning.planningId,
      })));
      window.audit.setBatchSnapshot(state);
    }, snapshot);
    const text = value => page.getByText(value, { exact: true });
    await text("VISIBLE_REPLY").waitFor();
    await text("OLD_REPLY").waitFor();
    await text("OLD_PROMPT").waitFor();
    assert.equal(await text("Repeat").count(), 2, "the source-owned opening cannot also consume the next equal local prompt");
    const before = reads.length;
    await page.evaluate(state => window.audit.setBatchSnapshot(state), { ...snapshot, events: [...snapshot.events,
      { type: "planner_conversation_edited", sequence: 4, timestamp: 400, instruction: "replacement pending",
        old_instruction: "Repeat", planner_cut: {
          replacement: { planning_id: "pending", request_id: "edit-529" },
          removed_planning_ids: ["replacement"], removed_input_sequences: [],
          prefix: { planning_id: "inline", request_id: "missing" } } }] });
    await text("OLD_REPLY").waitFor({ state: "detached" });
    await page.locator('.planning-activity[aria-busy="false"]').waitFor();
    await text("VISIBLE_REPLY").waitFor();
    assert.equal(await text("OLD_REPLACEMENT_REPLY").count(), 0);
    assert.equal(await text("OLD_PROMPT").count(), 0);
    assert.equal(await text("Repeat").count(), 1, "only the unsaved prompt remains");
    assert.deepEqual(reads.slice(before).filter(id => id !== "first"), []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("actual App reopening Planner history does not move cached follow-ups past newer replies", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/planner-order", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  const summary = (id, goal, createdAt) => ({ planningId: id, goal, createdAt, status: "success", roles: {},
    totalPlanningDuration: 0, modelDuration: 0, runId: "order-app", repository: config.repository });
  const first = summary("app-goal", "APP_ORDER_GOAL", Date.now() - 1000);
  let current = { ...empty, ...proposal("order-app", 1), config, planType: "graph", phase: "awaiting_approval", planningId: first.planningId,
    planning: first, originalGoal: first.goal, graph: { nodes: [], edges: [] },
    events: [{ type: "created", sequence: 1, timestamp: first.createdAt, planning_id: first.planningId, planning: first }] };
  const other = { ...empty, ...settledFixture("other-order-app", 1), config, planType: "graph", phase: "completed",
    originalGoal: "OTHER_ORDER_GOAL", graph: { nodes: [], edges: [] } };
  const user = text => line({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  const outputs = { "app-goal": user(first.goal) + assistant("APP_GOAL_REPLY") };
  let turn = 0, holdPrevious = false, releasePrevious;
  stream.onPlanStream = (body, res) => {
    const id = `app-turn-${++turn}`;
    const planning = summary(id, body.goal, Date.now());
    outputs[id] = user(body.goal) + (turn === 3
      ? Array.from({ length: 80 }, (_, i) => assistant(`APP_LAST_REPLY_${i}`)).join("") : assistant(`APP_REPLY_${turn}`));
    current = { ...current, ...proposal(current.runId, turn + 1), planningId: id, planning,
      events: [...current.events, { type: "graph_revised", sequence: turn + 1, timestamp: planning.createdAt, planning_id: id, planning }] };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.end(`event: run_started\ndata: ${JSON.stringify({ runId: current.runId, planningId: id })}\n\nevent: complete\ndata: ${completeFrame(current)}\n\n`);
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId, other.runId], conversations: fixtureSummaries([current, other]),
        repositoryInfo: { path: config.repository, name: "Planner order", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [current, other]); break;
      case "load_run": case "snapshot": case "history": result = body.runId === other.runId ? other : current; break;
      case "snapshot_if_changed": result = fixturePoll(body, body.runId === other.runId ? other : current, String(turn)); break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        if (holdPrevious && body.planningId === "app-turn-2") await new Promise(resolve => { releasePrevious = resolve; });
        const bytes = Buffer.from(outputs[body.planningId] || ""), start = body.offset ?? 0;
        result = { planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(),
          startOffset: start, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: false }; break;
      }
      default: result = {};
    }
    try { await route.fulfill({ json: { result } }); } catch {}
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="order-app"]').click();
    await page.getByText("APP_GOAL_REPLY", { exact: true }).waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    for (const [index, text] of ["APP_FOLLOW_1", "APP_FOLLOW_2", "APP_FOLLOW_3"].entries()) {
      await composer.fill(text); await composer.press("Enter");
      await page.waitForFunction(expected => document.querySelector(".pane-bottom-chat textarea")?.value === "", undefined);
      await page.getByText(index === 2 ? "APP_LAST_REPLY_79" : `APP_REPLY_${index + 1}`, { exact: true }).waitFor();
      await page.waitForTimeout(150);
    }
    holdPrevious = true;
    await page.locator('[data-run-id="other-order-app"]').click();
    await page.getByText("OTHER_ORDER_GOAL", { exact: true }).first().waitFor();
    // Exercise an actual LRU miss; normal navigation now retains this revision.
    await page.evaluate(async () => {
      const cache = await import("/src/services/transcriptCache.ts");
      cache.planningTranscriptCache.delete("order-app:app-turn-2");
    });
    await page.locator('[data-run-id="order-app"]').click();
    await page.getByText("APP_LAST_REPLY_79", { exact: true }).waitFor();
    for (let i = 0; i < 100 && !releasePrevious; i++) await page.waitForTimeout(20);
    assert.ok(releasePrevious, "the older revision is still in flight after reopening");
    assert.equal(await page.getByText("APP_FOLLOW_1", { exact: true }).count(), 0);
    assert.equal(await page.getByText("APP_FOLLOW_2", { exact: true }).count(), 0,
      "an older cached prompt cannot appear after the latest Planner reply");
    releasePrevious(); releasePrevious = undefined;
    const scroll = page.locator(".initial-query-scroll");
    await scroll.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
    await page.getByText("APP_FOLLOW_2", { exact: true }).waitFor();
    const text = await page.locator(".planning-activity-output").innerText();
    assert.ok(text.indexOf("APP_FOLLOW_2") < text.indexOf("APP_REPLY_2"));
    assert.deepEqual(errors, []);
  } finally { stream.onPlanStream = undefined; releasePrevious?.(); await context.close(); }
});

for (const imageOnly of [false, true]) test(`actual App renders an edited Planner ${imageOnly ? "image-only " : ""}goal once even when replay contains it`, { timeout: 45_000 }, async () => {
  // An opening edit moves the goal row to the replacement revision. Its full
  // saved replay must still skip the goal already shown in the header.
  const config = { repository: "/mock/goal-dup", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const goal = imageOnly ? "" : "Only goal";
  const saved = { ...empty, ...proposal("goal-dup-run", 3), config, planType: "graph", phase: "awaiting_approval", planningId: "goal-plan",
    title: "Sidebar label", originalGoal: goal, graph: { nodes: [], edges: [] },
    events: [
      { type: "created", sequence: 1, planning_id: "old-goal", timestamp: 1 },
      { type: "planner_conversation_edited", sequence: 2, timestamp: 2, first_turn: true,
        planner_cut: {
          replacement: { planning_id: "goal-plan", request_id: "edit-641" },
          removed_planning_ids: ["old-goal"], removed_input_sequences: [] }, old_instruction: "Old goal", instruction: goal, from_message_timestamp: 1 },
      { type: "graph_revised", sequence: 3, planning_id: "goal-plan", timestamp: 3 },
    ] };
  const content = imageOnly ? [{ type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] : [{ type: "text", text: goal }];
  const output = line({ type: "message_start", message: { role: "user", content } })
    + line({ type: "message_end", message: { role: "user", content } })
    + assistant("Only answer");
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [saved.runId], conversations: fixtureSummaries([saved]), repositoryInfo: { path: config.repository, name: "Goal dup", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [saved]); break;
      case "load_run": case "snapshot": case "history": result = saved; break;
      case "snapshot_if_changed": result = fixturePoll(body, saved); break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const text = body.planningId === "old-goal" ? assistant("Old answer") : output;
        const bytes = Buffer.byteLength(text);
        result = { planningId: body.planningId, role: "planner", content: body.offset ? "" : text,
          startOffset: body.offset ?? 0, nextOffset: bytes, totalBytes: bytes, complete: true, running: false }; break;
      }
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="goal-dup-run"]').click();
    await page.getByText("Only answer", { exact: true }).first().waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.getByText("Old answer", { exact: true }).count(), 0);
    assert.equal(await page.locator('.chat-bubble-user', { hasText: "Sidebar label" }).count(), 0);
    assert.equal(await page.locator(imageOnly ? '.chat-user-image-thumb' : '.chat-bubble-user').count(), 1,
      "the opening renders once, from the header or the saved transcript");
    if (!imageOnly) assert.equal(await page.locator('.chat-bubble-user').textContent(), goal);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("actual App reopens a provisional conversation before the Planner assigns a Run ID", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/provisional", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  const other = { ...empty, ...settledFixture("other-run", 1), config, planType: "serial", phase: "completed", approved: true,
    originalGoal: "Other", graph: { nodes: [{ id: "task", task: "Other" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: "other-exec", node: "task", status: "completed", revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s", worktree: "/mock", before: "", after: "", output: "" }] };
  stream.onPlanStream = (_body, res) => {
    // The backend is still starting the Planner, so no run_started arrives yet.
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [other.runId], conversations: fixtureSummaries([other]), repositoryInfo: { path: config.repository, name: "Provisional", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = other; break;
      case "snapshot_if_changed": result = { version: "fixed", snapshot: other }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    const input = page.locator(".landing-screen textarea");
    await input.fill("PROVISIONAL GOAL"); await input.press("Enter");
    await page.waitForFunction(() => !!document.querySelector('[data-run-id^="pending-"]'));
    // Switch away while the Planner is still starting.
    await page.locator('[data-run-id="other-run"]').click();
    await page.getByText("Other", { exact: true }).first().waitFor();
    // Returning must reopen the provisional conversation, not ignore the click.
    await page.locator('[data-run-id^="pending-"]').first().click();
    await page.locator('.chat-bubble-user', { hasText: "PROVISIONAL GOAL" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    stream.onPlanStream = undefined;
    await context.close();
  }
});

test("planner: cached follow-ups stay with their revisions while history pages load", { timeout: 30_000 }, async () => {
  const user = text => line({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  const outputs = {
    "order-goal": user("ORDER_GOAL") + assistant("GOAL_REPLY"),
    "order-one": user("FOLLOW_1") + assistant("REPLY_1"),
    // An empty/missing user event still needs its local prompt before this reply.
    "order-two": assistant("REPLY_2"),
    "order-three": user("FOLLOW_3") + Array.from({ length: 80 }, (_, i) => assistant(`REPLY_3_${i}`)).join("") +
      user("RECORDED_FOLLOW_UP") + assistant("RECORDED_REPLY"),
  };
  const requests = [];
  let releaseTwo, releaseOne;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (new URL(route.request().url()).pathname !== "/api/get_planning_output") return route.fulfill({ json: { result: {} } });
    requests.push(body.planningId);
    if (body.planningId === "order-two") await new Promise(resolve => { releaseTwo = resolve; });
    if (body.planningId === "order-one") await new Promise(resolve => { releaseOne = resolve; });
    const bytes = Buffer.from(outputs[body.planningId]), start = body.offset ?? 0;
    try { await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner",
      content: bytes.subarray(start).toString(), startOffset: start, nextOffset: bytes.length,
      totalBytes: bytes.length, complete: true, running: false } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=plannerHistoryOrder`, { waitUntil: "domcontentloaded" });
    await page.getByText("REPLY_3_79", { exact: true }).waitFor();
    // Without a matching revision summary, deduplication falls back to the
    // replayed text and must survive StrictMode's second render.
    const recorded = page.getByText("RECORDED_FOLLOW_UP", { exact: true });
    await page.locator(".planning-activity").getByText("RECORDED_FOLLOW_UP", { exact: true }).waitFor();
    assert.equal(await recorded.count(), 1, "do not duplicate the saved follow-up as a local bubble");
    for (let i = 0; i < 100 && !releaseTwo; i++) await page.waitForTimeout(20);
    assert.ok(releaseTwo, "the preceding revision is still loading");
    assert.equal(await page.getByText("FOLLOW_1", { exact: true }).count(), 0);
    assert.equal(await page.getByText("FOLLOW_2", { exact: true }).count(), 0,
      "cached older prompts must not be appended after the newest reply");
    await page.getByText("UNSAVED_FOLLOW_UP", { exact: true }).waitFor();
    releaseTwo(); releaseTwo = undefined;
    const scroll = page.locator(".initial-query-scroll");
    await scroll.evaluate(element => {
      element.scrollTop = 0;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    });
    await page.getByText("REPLY_2", { exact: true }).waitFor();
    await page.getByText("FOLLOW_2", { exact: true }).waitFor();
    const order = await page.locator(".planning-activity-output").innerText();
    assert.ok(order.indexOf("FOLLOW_2") < order.indexOf("REPLY_2"), "a missing user event is restored at its own revision");
    assert.equal(await page.getByText("FOLLOW_2", { exact: true }).count(), 1);
    for (let i = 0; i < 100 && !releaseOne; i++) {
      await scroll.evaluate(element => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })));
      await page.waitForTimeout(20);
    }
    assert.ok(releaseOne, "older revision is requested on scrollback");
    releaseOne(); releaseOne = undefined;
    await scroll.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
    await page.getByText("FOLLOW_1", { exact: true }).waitFor();
    const loaded = await page.locator(".planning-activity-output").innerText();
    assert.ok(loaded.indexOf("FOLLOW_1") < loaded.indexOf("REPLY_1"));
    assert.equal(await page.getByText("FOLLOW_1", { exact: true }).count(), 1);
    assert.ok(requests.includes("order-one"));
    assert.deepEqual(errors, []);
  } finally { releaseTwo?.(); releaseOne?.(); await context.close(); }
});

for (const [reviewMode, evicted] of [["background", true], ["foreground", false]]) {
    test(`planner: ${reviewMode} review preserves mounted history with ${evicted ? "evicted" : "cached"} logs`, { timeout: 30_000 }, async () => {
      const initial = assistant("RETAINED_PLANNER_HISTORY") + startTool("retained-tool", "echo retained") + endTool("retained-tool", "RETAINED_TOOL_OUTPUT");
      const requests = [];
      let releaseReview;
      const reviewGate = new Promise(resolve => { releaseReview = resolve; });
      const { context, page, errors } = await newPage(async route => {
        const body = route.request().postDataJSON();
        if (new URL(route.request().url()).pathname !== "/api/get_planning_output") return route.fulfill({ json: { result: {} } });
        requests.push(body);
        if (body.planningId === "plan-review") await reviewGate;
        const bytes = Buffer.from(body.planningId === "plan-initial" ? initial : assistant("NEW_REVIEW_OUTPUT"));
        const start = body.offset ?? 0;
        try { await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner",
          content: bytes.subarray(start).toString(), startOffset: start, nextOffset: bytes.length,
          totalBytes: bytes.length, complete: true, running: false } } }); } catch {}
      });
      try {
        await page.goto(`${ui.origin}/__history?case=plannerReview&reviewMode=${reviewMode}`, { waitUntil: "domcontentloaded" });
        await page.getByText("RETAINED_PLANNER_HISTORY", { exact: true }).waitFor();
        await page.locator(".planning-activity .tool-call-header").click();
        await page.getByText("RETAINED_TOOL_OUTPUT", { exact: true }).waitFor();
        await page.evaluate(async evict => {
          const { planningTranscriptCache } = await import("/src/services/transcriptCache.ts");
          // A mounted window may outlive its LRU entry (or exceed the cache budget).
          if (evict) planningTranscriptCache.delete("review-run:plan-initial");
          const history = document.querySelector(".planning-activity");
          const card = history.querySelector(".tool-call-body");
          window.reviewPaints = [];
          window.reviewHistory = history;
          window.reviewCard = card;
          window.watchReviewPaints = true;
          const sample = () => {
            window.reviewPaints.push(history.isConnected && card.isConnected && card.getClientRects().length > 0);
            if (window.watchReviewPaints) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
          window.audit.startReview();
        }, evicted);
        // Foreground review output joins durable replay at completion; a
        // background review joins as soon as its start snapshot arrives.
        if (reviewMode === "foreground") {
          await page.getByText("LIVE_REVIEW_OUTPUT", { exact: true }).waitFor();
          await page.evaluate(() => window.audit.finishReview());
        }
        for (let i = 0; i < 100 && !requests.some(body => body.planningId === "plan-review"); i++) await page.waitForTimeout(20);
        assert.ok(requests.some(body => body.planningId === "plan-review"), "review output is requested");
        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(() => window.reviewHistory === document.querySelector(".planning-activity")), true,
          "adding a review must not remount the existing history");
        assert.ok(await page.evaluate(() => window.reviewPaints.length > 0 && window.reviewPaints.every(Boolean)),
          "history and expanded cards must stay painted while the new log is delayed");
        releaseReview();
        await page.getByText("NEW_REVIEW_OUTPUT", { exact: true }).waitFor();
        if (reviewMode === "foreground") assert.equal(await page.getByText("LIVE_REVIEW_OUTPUT", { exact: true }).count(), 0,
          "the settled review renders only its durable output");
        if (reviewMode === "background") await page.evaluate(() => window.audit.finishReview());
        await page.waitForTimeout(100);
        assert.equal(await page.evaluate(() => window.reviewCard === document.querySelector(".planning-activity .tool-call-body")), true,
          "review completion preserves the expanded historical card");
        assert.equal(requests.filter(body => body.planningId === "plan-initial" && body.tail).length, 1,
          "the mounted byte window must not be reloaded even when its cache entry was evicted");
        assert.deepEqual(errors, []);
      } finally { releaseReview(); await page.evaluate(() => { window.watchReviewPaints = false; }).catch(() => {}); await context.close(); }
    });
}

test("planner: starting and finishing a review keeps the earlier planning conversation", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
    const content = body.planningId === "plan-initial" ? assistant("INITIAL_PLANNER_HISTORY")
      : body.planningId === "plan-review" ? assistant("REVIEW_PLANNER_HISTORY") : "";
    const total = Buffer.byteLength(content);
    return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content,
      startOffset: 0, nextOffset: total, totalBytes: total, complete: true, running: body.planningId === "plan-review" } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=plannerReview`, { waitUntil: "domcontentloaded" });
    await page.getByText("INITIAL_PLANNER_HISTORY", { exact: true }).waitFor();
    const scroller = page.locator(".initial-query-scroll");
    await page.evaluate(() => window.audit.startReview());
    await page.waitForTimeout(300);
    await scroller.evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(200);
    assert.equal(await page.getByText("INITIAL_PLANNER_HISTORY", { exact: true }).count(), 1,
      "starting a review must retain the earlier Planner history");
    await page.evaluate(() => window.audit.finishReview());
    await page.waitForTimeout(200);
    await page.getByText("REVIEW_PLANNER_HISTORY", { exact: true }).waitFor();
    await scroller.evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(200);
    assert.equal(await page.getByText("INITIAL_PLANNER_HISTORY", { exact: true }).count(), 1,
      "finishing a review must retain the earlier Planner history");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("actual App stop preserves a sent Planner follow-up and the next unsent draft", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/stop", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  let saved = { ...empty, ...proposal("stop-run", 1), config, planType: "graph", phase: "awaiting_approval", planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "waiting", revision: 1, instruction: "", error: null } },
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  let stopped = false, planned = false;
  const controls = [];
  stream.onPlan = body => { assert.equal(body.goal, "SENT_BEFORE_STOP"); planned = true; };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [saved.runId], conversations: fixtureSummaries([saved]), repositoryInfo: { path: config.repository, name: "Stop test", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [saved]); break;
      case "load_run": case "snapshot": case "history": result = saved; break;
      case "snapshot_if_changed": result = fixturePoll(body, saved, stopped ? "stopped" : "old"); break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const content = assistant("Existing Planner reply");
        result = { planningId: body.planningId, role: "planner", content: body.offset ? "" : content,
          startOffset: body.offset ?? 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false };
        break;
      }
      case "control":
        controls.push(body);
        if (body.action === "stop_planner") {
          assert.equal(body.planningId, "stop-turn");
          stopped = true;
          const submitted = saved.events.find(event => event.type === "planner_steer_submitted");
          saved = { ...saved, ...runFixture(saved.runId, 4), planning: { ...saved.planning, status: "failed" }, events: [...saved.events,
            { type: "planner_steer_status", sequence: 4, timestamp: 4,
              planning_id: saved.planningId, request_id: submitted.request_id, status: "unknown" }] };
        } else {
          assert.equal(body.action, "steer_planner");
          assert.equal(body.instruction, "STEER_BEFORE_STOP");
          assert.equal(body.runId, saved.runId);
          assert.equal(body.planningId, "stop-turn");
          assert.match(body.requestId, /^[0-9a-f-]{36}$/);
          saved = { ...saved, ...runFixture(saved.runId, 3, planningActivity), planningId: body.planningId,
            planning: { runId: saved.runId, planningId: body.planningId, status: "running", roles: {} }, events: [...saved.events,
            { type: "planner_steer_submitted", sequence: 2, timestamp: 2, planning_id: body.planningId, receipt_in_metadata: true,
              request_id: body.requestId, instruction: body.instruction },
            { type: "planner_steer_status", sequence: 3, timestamp: 3, planning_id: body.planningId,
              request_id: body.requestId, status: "queued" }] };
        }
        result = saved;
        break;
      default: throw new Error(`Unexpected API ${command}`);
    }
    await route.fulfill({ json: { result } });
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="stop-run"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("SENT_BEFORE_STOP"); await input.press("Enter");
    await page.getByText("Agent is producing output", { exact: true }).waitFor();
    assert.ok(planned);
    await page.locator('.chat-bubble-user', { hasText: "SENT_BEFORE_STOP" }).waitFor();
    await input.fill("STEER_BEFORE_STOP"); await input.press("Enter");
    await page.waitForFunction(() => document.querySelector('.pane-bottom-chat textarea').value === "");
    await page.locator('.chat-bubble-user', { hasText: "STEER_BEFORE_STOP" }).waitFor();
    await input.fill("UNSENT_DRAFT_AFTER_STOP 中文🚀");
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    await page.waitForTimeout(900);
    assert.equal(await input.inputValue(), "UNSENT_DRAFT_AFTER_STOP 中文🚀");
    assert.equal(await page.locator('.chat-bubble-user', { hasText: "SENT_BEFORE_STOP" }).count(), 1);
    assert.equal(await page.locator('.chat-bubble-user', { hasText: "STEER_BEFORE_STOP" }).count(), 1);
    assert.equal(controls.filter(item => item.action === "stop_planner").length, 1,
      "the Planner conversation stops only its own turn");
    assert.deepEqual(errors, []);
  } finally { stream.response?.destroy(); stream.response = undefined; await context.close(); }
});

test("an edited Planner follow-up keeps its turn and the failure notice", { timeout: 45_000 }, async () => {
  // A rejected provider turn (for example an OAuth 403) fails before Pi writes
  // the turn's JSONL. The durable replay therefore has no rows for it, and the
  // live stream is the only record of the edited message and the error. Keeping
  // the live rows also stops the conversation from collapsing to its top.
  const config = { repository: "/mock/edit-failure", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const reason = Array.from({ length: 40 }, (_, index) => `EDIT_REASONING_${index} ` + "detail ".repeat(12)).join("\n\n");
  let current = { ...empty, ...runFixture("edit-run", 2, { allow: ["editPlanner"] }), config, planType: "graph", phase: "completed", approved: true,
    planningId: "follow-plan",
    planning: { planningId: "follow-plan", status: "success", createdAt: 2, repository: config.repository, runId: "edit-run",
      roles: { planner: { sessionId: "planner-session", sessionStart: 1 } } },
    originalGoal: "EDIT GOAL", graph: { nodes: [{ id: "worker", task: "Worker" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: "done-execution", node: "worker", status: "completed", revision: 1, attempt: 1,
      startedAt: 1, completedAt: 2, sessionId: "worker-session", worktree: "/mock/edit-worker",
      before: "", after: "head", output: "", outputBytes: 0 }],
    events: [
      { type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1,
        planning: { planningId: "old-plan", status: "success", createdAt: 1 } },
      { type: "created", sequence: 2, planning_id: "follow-plan", timestamp: 2,
        planning: { planningId: "follow-plan", status: "success", createdAt: 2 } },
    ] };
  const failure = { planningId: "edit-plan", status: "failed", createdAt: 3, repository: config.repository,
    runId: "edit-run", planType: "graph",
    error: "OAuth refresh failed for openai: OpenAI OAuth token request failed (403): unsupported_country_region_territory",
    roles: { planner: { sessionId: "planner-session", sessionStart: 1 } } };
  const requestId = "11111111-1111-4111-8111-111111111111";
  // `edit-plan` is empty on purpose: the failed turn never reached the writer.
  const outputs = {
    "old-plan": assistant("OLD TURN ANSWER") + line({ type: "message_end", piNByteOffset: 151,
      message: { role: "user", timestamp: 200, piNPlannerSteerId: requestId, content: [{ type: "text", text: "FIRST FOLLOW UP" }] } }),
    "follow-plan": assistant("FOLLOW ANSWER"),
    "edit-plan": "",
  };
  let edited = null;
  let editTarget;
  let editRequests = 0;
  let configured = true;
  const editResponse = Promise.withResolvers();
  stream.onPlanStream = (body, res) => {
    edited = body;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: "edit-run", planningId: failure.planningId })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_start", message: { role: "assistant", content: [] } } })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: reason } } })}\n\n`);
    setTimeout(() => {
      res.write(`event: error\ndata: ${JSON.stringify({ error: failure.error, planningId: failure.planningId, summary: failure })}\n\n`);
      res.end();
    }, 400);
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: { path: config.repository, name: "Edit failure", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "load_run": case "snapshot": case "history": result = current; break;
      case "snapshot_if_changed": result = { version: String(current.events.length), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured, methods: [] }], models: [], warning: null }; break;
      case "pi_extensions":
        result = body.operation === "mcp_catalog"
          ? { servers: [], errorCount: 0, autoEnableCodemode: false, needsManualDiscovery: false }
          : { globalDirectory: "/mock/extensions", extensions: [] };
        break;
      case "storage_usage": result = { dataBytes: 1024, workspaceBytes: 0, engineBytes: 0, partial: false }; break;
      case "edit_planner":
        editRequests++;
        editTarget = body;
        result = { ...current, ...runFixture(current.runId, 3), plannerHistory: { pendingEditSequence: 3, removedPlanningIds: ["follow-plan"],
          removedInputSequences: [], prefixes: [{ planning_id: "old-plan", end_offset: Buffer.byteLength(assistant("OLD TURN ANSWER")) }],
          replacements: [] },
          events: [...current.events, { type: "planner_conversation_edited", sequence: 3, timestamp: 3,
          planner_cut: {
            replacement: { planning_id: failure.planningId, request_id: body.requestId },
            removed_planning_ids: ["follow-plan"], removed_input_sequences: [],
            prefix: { planning_id: "old-plan", end_offset: Buffer.byteLength(assistant("OLD TURN ANSWER")) } },
          instruction: body.instruction, old_instruction: body.oldText, first_turn: false, from_message_timestamp: body.messageTimestamp }] };
        current = { ...result, ...runFixture(result.runId, 4), title: "Newer projection after edit", events: [...result.events,
          { type: "conversation_renamed", sequence: 4, timestamp: 4, title: "Newer projection after edit" }] };
        await editResponse.promise;
        break;
      case "get_planning_output": {
        const bytes = Buffer.from(outputs[body.planningId] ?? "");
        const startOffset = body.offset ?? 0;
        const end = body.before ?? bytes.length;
        result = { planningId: body.planningId, role: "planner", projection: body.projection, content: bytes.subarray(startOffset, end).toString(),
          startOffset, nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "",
        startOffset: body.offset ?? 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="edit-run"]').click();
    await page.getByText("FOLLOW ANSWER", { exact: true }).waitFor();
    await page.waitForTimeout(800);
    const row = page.locator(".chat-message-row.user", { hasText: "FIRST FOLLOW UP" }).first();
    await row.locator(".chat-user-message-card-wrapper").hover();
    await row.locator(".chat-message-edit-btn").click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    await editor.fill("EDITED FOLLOW UP");
    await editor.press("Enter");
    await page.locator('[data-run-id="edit-run"]').getByText("Newer projection after edit").waitFor();
    const refreshCatalog = () => page.evaluate(async () => (await import("/src/services/providerAuth.ts")).providerAuth.catalog(true));
    configured = false;
    await refreshCatalog();
    editResponse.resolve();
    // The rename already advanced the observed cursor. A stale launch cannot
    // borrow that newer decision; retry explicitly from the saved edit.
    await page.getByText("This action is out of date. Refresh and try again.", { exact: true }).first().waitFor();
    assert.equal(edited, null);
    const retry = page.getByRole("button", { name: "Retry starting the replacement turn" });
    await retry.click();
    await page.locator(".settings-modal").getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(edited, null, "failed local preflight has not contacted the Planner");
    configured = true;
    await refreshCatalog();
    await retry.click();
    await page.locator(".planning-error-notice").waitFor();
    assert.equal(editRequests, 1, "retry starts only the replacement, not another history edit");
    const liveFailure = page.locator(".planner-transcript").getByTestId("transcript-error-card");
    await liveFailure.getByText(failure.error, { exact: true }).waitFor();
    await page.waitForTimeout(1200);
    assert.equal(await liveFailure.count(), 1, "the live failure is retained once, not replaced by a banner or duplicated");
    assert.equal(editTarget?.planningId, "old-plan", "the selected row need not be in the latest attempt");
    assert.equal(editTarget?.userTurnOffset, 151, "the compact row carries the original log cursor");
    assert.equal(editTarget?.plannerSteerId, requestId, "the edit preserves identity even when timestamp and text collide");
    assert.equal(editTarget?.messageTimestamp, 200, "the edit selects the durable Pi user turn");
    assert.equal(edited?.goal, "EDITED FOLLOW UP", "the edit starts a replacement Planner turn");
    assert.equal(edited?.editSequence, 3, "only the saved replacement can claim the cut");
    const view = await page.evaluate(expectedError => {
      const scroll = document.querySelector(".initial-query-scroll");
      const pane = scroll.getBoundingClientRect();
      const notice = document.querySelector(".planning-error-notice")?.getBoundingClientRect();
      const visibleText = element => !!element && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const text = selector => document.querySelector(selector)?.textContent ?? "";
      return { top: scroll.scrollTop, height: scroll.scrollHeight, client: scroll.clientHeight,
        notice: notice && { top: notice.top, bottom: notice.bottom }, pane: { top: pane.top, bottom: pane.bottom },
        editedTurn: text(".planner-transcript"), priorTurn: text(".planning-activity"),
        liveError: [...document.querySelectorAll('.planner-transcript [data-testid="transcript-error-card"]')]
          .some(element => element.textContent.includes(expectedError) && visibleText(element)) };
    }, failure.error);
    assert.ok(view.editedTurn.includes("EDITED FOLLOW UP"),
      `the failed replacement turn stays visible: ${JSON.stringify(view)}`);
    assert.ok(view.liveError, `the live failure row stays visible: ${JSON.stringify(view)}`);
    assert.ok(view.priorTurn.includes("OLD TURN ANSWER") && !view.priorTurn.includes("FIRST FOLLOW UP"),
      `earlier turns stay replayed, but the replaced branch is no longer active: ${JSON.stringify(view)}`);
    assert.ok(view.height > view.client + 1,
      `the conversation must not collapse to its top: ${JSON.stringify(view)}`);
    assert.ok(view.notice && view.notice.top >= view.pane.top && view.notice.bottom <= view.pane.bottom,
      `the failure notice must be visible: ${JSON.stringify(view)}`);
    assert.deepEqual(errors, []);
  } finally {
    editResponse.resolve();
    stream.onPlanStream = undefined;
    await context.close();
  }
});

test("cold Planner recovery starts an image-only replacement once without resubmitting the edit", { timeout: 30_000 }, async () => {
  const config = { repository: "/mock/pending", model: "test/model", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const empty = homeFixture();

  const id = "recovered-edit";
  const current = { ...empty, ...runFixture(id, 9), config, title: "Saved edit", planType: "graph", phase: "completed",
    planningId: "old", plannerHistory: { pendingEditSequence: 9, removedPlanningIds: ["old"],
      removedInputSequences: [], prefixes: [], replacements: [] },
    events: [{ type: "created", sequence: 1, timestamp: 1, planning_id: "old" },
      { type: "planner_conversation_edited", sequence: 9, timestamp: 9, first_turn: true,
        planner_cut: {
          replacement: { planning_id: "claimed", request_id: "saved" },
          removed_planning_ids: ["old"], removed_input_sequences: [] },
        old_instruction: "Old", instruction: "", literal_slash: false }] };
  const writes = [];
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [id], conversations: fixtureSummaries([current]),
        repositoryInfo: { path: config.repository, name: "Pending", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "load_run": case "snapshot": case "history": result = current; break;
      case "snapshot_if_changed": result = { version: String(current.events.length), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "pi_extensions": result = { globalDirectory: "/mock/extensions", extensions: [] }; break;
      case "get_planning_output": result = { planningId: body.planningId, role: "planner", projection: body.projection,
        content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false }; break;
      case "edit_planner": writes.push({ command, body }); return route.fulfill({ status: 409, json: { error: "Duplicate edit" } });
      case "plan_goal_stream": {
        writes.push({ command, body });
        const planning = { planningId: "claimed", runId: id, status: "success", planType: "graph", goal: "", roles: {} };
        current.planningId = planning.planningId;
        current.planning = planning;
        delete current.plannerHistory.pendingEditSequence;
        current.plannerHistory.replacements = [{ sequence: 9, planningId: "claimed" }];
        current.events.push({ type: "created", sequence: 10, timestamp: 10, planning_id: "claimed", planning });
        Object.assign(current, runFixture(id, 10));
        return route.fulfill({ contentType: "text/event-stream", body:
          `event: run_started\ndata: ${JSON.stringify({ runId: id, planningId: "claimed" })}\n\n` +
          `event: complete\ndata: ${completeFrame(current)}\n\n` });
      }
      default: result = {};
    }
    await route.fulfill({ json: { result } });
  });
  try {
    const open = () => page.locator(`[data-run-id="${id}"]`).click();
    const retry = page.getByRole("button", { name: "Retry starting the replacement turn" });
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await open();
    await retry.waitFor();
    assert.deepEqual(writes, []);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/plan_goal_stream")),
      retry.click(),
    ]);
    await retry.waitFor({ state: "detached" });
    assert.deepEqual(writes.map(({ command, body }) => [command, body.revisionRunId, body.editSequence, body.goal, body.images]),
      [["plan_goal_stream", id, 9, "", undefined]]);
    await page.reload({ waitUntil: "networkidle" });
    await open();
    await page.locator(".workbench").waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(writes.length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
