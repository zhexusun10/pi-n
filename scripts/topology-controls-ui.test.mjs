import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { homeFixture, planningActivity, runFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { runCapabilitiesFixture } from "./fixtures/run-capabilities.ts";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, waitFor, catalog, deferred } from "./fixtures/frontend-audit-ui.mjs";

const { fixture, ui } = registerFrontendAudit(import.meta.url);

for (const wireStatus of ["completed"]) {
  test(`topology cards capitalize statuses for ${wireStatus} backend completion`, { timeout: 30_000 }, async () => {
    const config = { repository: "/mock/status-label", model: "test/old", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
    const empty = homeFixture();

    const statuses = { waiting: "Waiting", running: "Running", paused: "Paused", blocked: "Blocked", failed: "Failed", dirty: "Dirty" };
    const names = ["task", ...Object.keys(statuses)];
    const merger = (id, node, status, mergerTarget) => ({ id, node, status, mergerTarget, revision: 1, attempt: 1, sessionId: id,
      worktree: config.repository, before: "", after: null, output: "", startedAt: 1, completedAt: 2 });
    const snapshot = { ...empty, ...runFixture(`status-${wireStatus}`, 1, { active: true, live: true, activity: ["nodeRunning"] }), config, planType: "graph", approved: true, phase: "needs_attention",
      originalGoal: "Show authoritative node statuses", graph: { nodes: names.map(name => ({ id: name, task: `Task ${name}` })), edges: [] },
      nodes: Object.fromEntries(names.map(name => [name, {
        status: name === "task" ? wireStatus : name, revision: 1, head: null, instruction: "", error: name === "failed" ? "Mock failure" : null,
      }])),
      mergers: [merger("node-merger", "merge:blocked", "failed", { kind: "node", value: "blocked" }),
        merger("publication-merger", "merger", "completed", { kind: "publication" })] };
    snapshot.workbench.graphView = fixtureGraphView(snapshot.graph, {
      publication: { producers: ["task"], consumers: [], handoff: false },
    });
    const info = { path: config.repository, name: "Status labels", branch: "main", head: "", clean: true };
    const errors = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": result = { config, snapshot: empty, runs: [snapshot.runId], conversations: fixtureSummaries([snapshot]), repositoryInfo: info, dataPath: "/mock" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = snapshot; break;
        case "snapshot_if_changed": result = { version: "1", snapshot }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = catalog; break;
        default: errors.push(`Unexpected API: ${command}`); result = null;
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" });
      await page.locator(`[data-run-id="${snapshot.runId}"]`).click();
      const card = page.locator('.graph-canvas .task-node[data-node-id="task"]');
      await card.waitFor();
      const label = card.locator(".node-footer .status");
      assert.equal(await label.innerText(), "Completed", "backend completion must render a capitalized card label");
      // The label can exist before React Flow has measured and revealed its
      // canvas. Wait for the whole ancestor chain, not just the label's own
      // opacity (which is already 1 while the canvas is still hidden).
      await page.waitForFunction(() => {
        const status = document.querySelector('.graph-canvas .task-node[data-node-id="task"] .node-footer .status');
        return status?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      });
      assert.equal(await label.evaluate(element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })), true);
      const bounds = await label.boundingBox(), cardBounds = await card.boundingBox();
      assert.ok(bounds && cardBounds && bounds.width > 0 && bounds.height > 0 && bounds.x >= cardBounds.x &&
        bounds.x + bounds.width <= cardBounds.x + cardBounds.width, "the full status label fits inside the visible card");
      for (const [status, expected] of Object.entries(statuses)) {
        assert.equal(await page.locator(`.task-node[data-node-id="${status}"] .status`).innerText(), expected);
      }
      assert.equal(await page.locator('.task-node[data-card-id="merger:blocked"] .status').innerText(), "Failed");
      assert.equal(await page.locator('.task-node[data-card-id="merger:publication"] .status').innerText(), "Completed");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const reducedMotion of ["no-preference"]) {
  test(`paused topology controls share the pane entrance without a second reveal (${reducedMotion})`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture("unrunNode", undefined, reducedMotion);
    try {
      await page.addInitScript(() => {
        window.samplePausedControls = () => {
          window.pausedControlFrames = [];
          window.pausedControlSamplingDone = false;
          let enteredAt;
          const sample = () => {
            const button = document.querySelector(".graph-execution-control");
            if (button) {
              enteredAt ??= performance.now();
              let opacity = 1;
              for (let element = button; element; element = element.parentElement) {
                opacity *= Number(getComputedStyle(element).opacity);
              }
              window.pausedControlFrames.push({
                opacity, groupOpacity: Number(getComputedStyle(button.parentElement).opacity),
                label: button.textContent.trim(), disabled: button.disabled,
                count: document.querySelectorAll(".graph-execution-control").length,
              });
            }
            if (enteredAt === undefined || performance.now() - enteredAt < 650) requestAnimationFrame(sample);
            else window.pausedControlSamplingDone = true;
          };
          requestAnimationFrame(sample);
        };
        window.samplePausedControls();
      });
      const checkEntrance = async () => {
        await page.waitForFunction(() => window.pausedControlSamplingDone);
        const frames = await page.evaluate(() => window.pausedControlFrames);
        assert.ok(frames.length > 0 && frames.at(-1).opacity > 0.99, "the paused control finishes visible");
        for (const [index, frame] of frames.entries()) {
          assert.ok(frame.groupOpacity > 0.99, "the persistent control does not add a separate fade or restart its reveal");
          assert.ok(frame.opacity >= (frames[index - 1]?.opacity ?? 0) - 0.01,
            `the paused control never flashes back to transparent: ${JSON.stringify(frame)}`);
          assert.equal(frame.label, "Resume");
          assert.equal(frame.disabled, false);
          assert.equal(frame.count, 1);
        }
      };
      await page.reload({ waitUntil: "networkidle" });
      await checkEntrance();
      const splitter = page.getByRole("separator", { name: "Resize execution graph", exact: true });
      await splitter.press("Enter");
      await page.locator(".graph-pane").waitFor({ state: "detached" });
      await page.evaluate(() => window.samplePausedControls());
      await page.getByRole("button", { name: "Expand execution graph", exact: true }).click();
      await checkEntrance();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("server permissions bind topology controls, editor locks and publication recovery to the displayed Run", { timeout: 30_000 }, async () => {
  const runId = "projected", config = { repository: "/a", model: "test/old", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  let state = { ...empty, ...runFixture(runId, 10), config, planType: "graph", phase: "awaiting_approval", originalGoal: "Review permissions",
    graph: { nodes: [{ id: "task", task: "Do the work" }], edges: [] },
    nodes: { task: { status: "waiting", revision: 1, error: null, instruction: "" } }
  };
  const calls = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [runId], conversations: fixtureSummaries([state]),
        repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = state; break;
      case "snapshot_if_changed": result = { version: String(state.capabilities.version), snapshot: state }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "control": calls.push(body); result = state; break;
      default: errors.push(command); result = null;
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle", timeout: 20_000 });
    await page.locator('[data-run-id="projected"]').click();
    const checkDisabled = async (button, hint) => {
      await button.waitFor({ state: "attached" });
      assert.equal(await button.isDisabled(), true);
      assert.match(await button.getAttribute("title"), hint);
    };
    const button = name => page.getByRole("button", { name, exact: true });
    await checkDisabled(button("Approve"), /draft/);
    await checkDisabled(button("Reject"), /draft/);
    await checkDisabled(button("Edit Graph IR"), /running tasks/);
    await checkDisabled(page.locator(".chat-message-edit-btn").first(), /pending message edit/);
    await page.locator(".react-flow__pane").click({ button: "right", position: { x: 12, y: 12 } });
    await checkDisabled(page.getByRole("menuitem", { name: "New node" }), /publication/);
    await page.keyboard.press("Escape");
    state = { ...state, ...runFixture(runId, 11, { workbench: { publication: "failed" } }), phase: "publication_failed", approved: true,
      publication: { status: "failed", heads: [], repository: "/a", error: "Conflict" },
      capabilities: runCapabilitiesFixture(runId, 11, { retryPublication: { allowed: false, reason: "running" } }) };
    await checkDisabled(button("Retry publication"), /running tasks/);
    assert.deepEqual(calls, []);
    state = { ...state, ...runFixture(runId, 17, { allow: ["retryPublication"], workbench: { publication: "failed" } }) };
    await button("Retry publication").click();
    await waitFor(() => calls.length > 0);
    assert.deepEqual(calls.map(({ runId, action, recoverySequence }) => [runId, action, recoverySequence]),
      [[runId, "retry_publication", 17]]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const renamed of [false, true]) test(renamed
  ? "a rejected graph draft stays editable across a rename without changing its save cursor"
  : "newer polls preserve graph editing, node creation and approval acknowledgements", { timeout: 55_000 }, async () => {
  const runId = "poll-first";
  const config = { repository: "/project", model: "test/old", maxParallel: 2, maxFeedback: 0, autoApprove: false };
  const empty = homeFixture();

  const progress = (cursor, activity = []) => runFixture(runId, cursor, { live: true, active: true, scheduling: true, activity, allow: ["pause"] });
  const draft = sequence => runFixture(runId, sequence, {
    approvalSequence: sequence, turnOutcome: { status: "awaiting_approval", sequence },
    allow: ["approve", "editGraph", "addManualNode"],
  });
  const waiting = { status: "waiting", revision: 1, error: null, instruction: "" };
  let state = { ...empty, ...draft(1), config, planType: "graph", phase: "awaiting_approval", originalGoal: "A graph",
    graph: { nodes: [{ id: "task", task: "Initial task" }], edges: [] }, nodes: { task: waiting },
    events: [{ type: "created", sequence: 1, timestamp: 1 }] };
  if (renamed) state = { ...state, ...runFixture(runId, 2, { allow: ["editGraph"] }), phase: "rejected",
    events: [...state.events, { type: "rejected", sequence: 2, timestamp: 2 }] };
  const errors = [], writes = [];
  const replies = { save_graph: deferred(), add_manual_node: deferred(), control: deferred() };
  const context = await ui.browser.newContext({ viewport: { width: 1360, height: 960 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    if (Object.hasOwn(replies, command)) {
      writes.push([command, body.runId, body.action, body.draftSequence]);
      const approval = command === "control", adding = command === "add_manual_node";
      const sequence = state.capabilities.version + 1;

      const graph = body.graph ?? (adding ? { ...state.graph, nodes: [...state.graph.nodes, body.request.node] } : state.graph);
      const events = [...state.events, { type: approval ? "approved" : "draft_edited", sequence, timestamp: sequence }];
      result = { ...state, graph, events, nodes: adding ? { ...state.nodes, added: waiting } : state.nodes,
        phase: approval ? "running" : "awaiting_approval", approved: approval,
        ...(approval ? progress(sequence) : draft(sequence)) };
      // Poll a later graph or the newly started worker before releasing the write.
      const next = sequence + 1;
      const execution = { id: "worker", node: "task", status: "running", output: "", outputBytes: 0,
        startedAt: 10, completedAt: null, revision: 1, attempt: 1, worktree: "/project", sessionId: "one" };
      state = { ...result,
        graph: approval ? graph : { ...graph, nodes: graph.nodes.map(node =>
          node.id === "task" ? { ...node, task: "Updated in another window " + next } : node) },
        events: [...events, { sequence: next, timestamp: next,
          ...(approval ? { type: "started", execution } : { type: "draft_edited" }) }],
        executions: approval ? [execution] : [],
        nodes: approval ? { ...state.nodes, task: { ...waiting, status: "running" } } : result.nodes,
        ...(approval ? progress(next, workerActivity.activity) : draft(next)) };
      await replies[command].promise;
    } else {
      switch (command) {
        case "bootstrap": result = { config, snapshot: empty, runs: [runId], conversations: fixtureSummaries([state]),
          repositoryInfo: { path: config.repository, name: "Project", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
        case "preview_manual_node":
          assert.equal(body.eventCursor, state.eventCursor);
          result = { runId, eventCursor: state.eventCursor, invalidFeedback: false, completed: [] };
          break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = state; break;
        case "snapshot_if_changed": result = { version: String(state.capabilities.version), snapshot: state, activity: [] }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
        case "get_execution_output": result = fixtureExecutionPage(body, [state]); break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = catalog; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        default: errors.push(command); result = null;
      }
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle", timeout: 20_000 });
    await page.locator('[data-run-id="poll-first"]').click();
    const button = name => page.getByRole("button", { name, exact: true });
    const task = page.locator('[data-node-id="task"]');
    await button("Edit Graph IR").click();
    await page.locator(".json-editor").fill(JSON.stringify({ nodes: [{ id: "task", task: "Applied" }], edges: [] }));
    if (renamed) {
      const title = "Renamed draft";
      state = { ...state, ...runFixture(runId, 3, { allow: ["editGraph"] }), title,
        events: [...state.events, { type: "conversation_renamed", title, sequence: 3, timestamp: 3 }] };
      await page.locator('[data-run-id="poll-first"] .run-title-text').filter({ hasText: title }).waitFor({ state: "attached" });
      replies.save_graph.resolve();
      await button("Validate and apply").click();
      await page.locator(".json-editor").waitFor({ state: "detached" });
      assert.deepEqual(writes, [["save_graph", runId, undefined, 2]]);
      assert.deepEqual(errors, []);
      return;
    }
    await button("Validate and apply").click();
    await task.getByText("Updated in another window 3").waitFor();
    replies.save_graph.resolve();
    await page.locator(".json-editor").waitFor({ state: "detached" });

    await page.locator(".react-flow__pane").click({ button: "right", position: { x: 12, y: 12 } });
    await page.getByRole("menuitem", { name: "New node" }).click();
    const form = page.locator(".create-node-form");
    await form.getByLabel("Identifier (id)").fill("added");
    await form.getByLabel("Task (task)").fill("Additional task");
    await form.getByRole("button", { name: "Save" }).click();
    await task.getByText("Updated in another window 5").waitFor();
    replies.add_manual_node.resolve();
    await form.waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "added", exact: true }).waitFor();

    await button("Approve").click();
    await button("Approve and start").click();
    await task.getByText("Running", { exact: true }).waitFor();
    replies.control.resolve();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await button("Pause").isEnabled(), true);
    assert.deepEqual(writes, [["save_graph", runId, undefined, 1],
      ["add_manual_node", runId, undefined, undefined], ["control", runId, "approve", 5]]);
    assert.deepEqual(errors, []);
  } finally {
    for (const reply of Object.values(replies)) reply.resolve();
    await context.close();
  }
});

test("topology Pause/Continue controls running nodes and distinguishes paused attempts from failures", { timeout: 30_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const execution = (id, node, status) => ({ id, node, status, revision: 1, attempt: 1, sessionId: id,
    worktree: "/work", before: "", after: null, output: "", startedAt: 1000, completedAt: status === "running" ? null : 2000 });
  const running = cursor => runFixture("pause-run", cursor, { ...workerActivity, scheduling: true, allow: ["pause"] });
  const paused = cursor => runFixture("pause-run", cursor, { canResume: true, allow: ["resume"],
    workbench: { graphOverride: "paused", resumingPausedWork: cursor < 12, hasOtherFailures: true } });
  let current = { ...running(1), config, planType: "graph", approved: true, paused: false, phase: "running",
    originalGoal: "Pause graph", graph: { nodes: [{ id: "task", task: "Work" }, { id: "broken", task: "Failed independently" }], edges: [] },
    nodes: { task: { status: "running", revision: 1, instruction: "", error: null }, broken: { status: "failed", revision: 1, instruction: "", error: "Provider failed" } },
    executions: [execution("first", "task", "running"), execution("broken-first", "broken", "failed")],
    plan: null, events: [], base: "", feedbackCounts: {} };
  const empty = homeFixture();
  const actions = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = current; break;
      case "snapshot_if_changed": result = { version: JSON.stringify(current), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "get_planning_output": result = { planningId: body.planningId, role: body.role, content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: current.planning?.status !== "running", running: current.planning?.status === "running" }; break;
      case "get_execution_output": result = { runId: current.runId, executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true,
        status: current.executions.find(item => item.id === body.executionId)?.status }; break;
      case "control":
        actions.push(body);
        assert.equal(body.runId, current.runId);
        assert.equal(body.node, undefined, "topology controls stay global even with a node selected");
        current = body.action === "pause" ? { ...current, ...runFixture(current.runId, 4, { ...workerActivity, workbench: { graphOverride: "pausing" } }), paused: true, phase: "paused" }
          : current.nodes.task.status === "paused" ? { ...current, paused: false, ...running(current.eventCursor + 1), phase: "running",
            nodes: { ...current.nodes, task: { ...current.nodes.task, status: "running", error: null } },
            executions: [...current.executions, { ...execution("second", "task", "running"), attempt: 2 }] }
          : { ...current, paused: false, ...running(current.eventCursor + 1), phase: "running",
            nodes: { ...current.nodes, broken: { ...current.nodes.broken, status: "running", error: null } },
            executions: [...current.executions, { ...execution("broken-second", "broken", "running"), attempt: 2 }] };
        result = current; break;
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle", timeout: 20_000 });
    await page.locator(`[data-run-id="${current.runId}"]`).click();
    const bottom = page.locator(".graph-bottom");
    const checkPlanningControl = async (label, planningId) => {
      // Recovered/background Planner work does not set the local request lock.
      const planner = current.paused ? planningActivity :
        { ...planningActivity, activity: [...workerActivity.activity, "plannerRunning"] };
      current = { ...current, ...runFixture(current.runId, current.eventCursor + 1, planner), planningId, planning: { planningId, runId: current.runId,
        repository: config.repository, planType: "graph", status: "running", createdAt: 2, roles: { planner: {} } } };
      await page.locator(".workbench.planning-active").waitFor();
      const button = bottom.getByRole("button", { name: label, exact: true });
      assert.equal(await button.isDisabled(), true, "Planner activity disables the topology execution control");
      const before = actions.length;
      await button.evaluate(element => element.click());
      assert.equal(actions.length, before, "the disabled control sends no pause/resume request");
      const stop = page.locator(".pane-bottom-chat .prompt-box-send-btn");
      assert.equal(await stop.isDisabled(), false, "the Planner composer keeps its own Stop available");
      current = { ...current, ...(current.paused ? paused(7) : running(3)), planning: { ...current.planning, status: "success" } };
      await page.locator(".workbench.historical-settled").waitFor();
      await page.waitForFunction(() => !document.querySelector(".graph-execution-control")?.disabled);
    };
    await checkPlanningControl("Pause", "pause-planner");
    await page.locator('[data-node-id="task"]').click();
    await bottom.getByRole("button", { name: "Pause", exact: true }).click();
    await bottom.getByRole("button", { name: "Pausing", exact: true }).waitFor();
    assert.equal(await bottom.getByRole("button", { name: "Pausing", exact: true }).isDisabled(), true);
    current = { ...current, ...paused(5),
      nodes: { ...current.nodes, task: { ...current.nodes.task, status: "paused", failureKind: "user_paused", error: "Execution paused by the user" } },
      executions: current.executions.map(item => item.id === "first" ? { ...item, status: "paused", failureKind: "user_paused", completedAt: 2000 } : item) };
    await bottom.getByRole("button", { name: "Resume", exact: true }).waitFor();
    await page.locator('[data-node-id="task"] .status', { hasText: "Paused" }).waitFor();
    await page.locator('[data-node-id="broken"] .status', { hasText: "Failed" }).waitFor();
    await bottom.getByText("Continue first resumes paused tasks; retry other failed nodes afterward.").waitFor();
    await page.locator(".back-to-query-btn").click();
    await checkPlanningControl("Resume", "resume-planner");
    const branchError = "Source branch changed; restore refs/heads/main before continuing";
    current = { ...current, ...paused(8), events: [{ type: "dispatch_paused", sequence: 8, timestamp: 2900, error: branchError }] };
    await bottom.getByRole("alert").filter({ hasText: branchError }).waitFor();
    current = { ...current, ...paused(10), events: [{ type: "workspace_disk_paused", sequence: 9, timestamp: 3000,
      path: "/work", required_bytes: 3 * 2 ** 30, available_bytes: 2 ** 30 }] };
    const diskWarning = bottom.getByRole("alert");
    await diskWarning.filter({ hasText: "disk space" }).waitFor();
    assert.match(await diskWarning.innerText(), /disk space.*\/work.*3\.00 GiB.*1\.00 GiB.*Resume/);
    await bottom.getByRole("button", { name: "Resume", exact: true }).click();
    await page.locator('[data-node-id="task"] .status', { hasText: "Running" }).waitFor();
    await diskWarning.waitFor({ state: "detached" });
    await page.locator('[data-node-id="broken"] .status', { hasText: "Failed" }).waitFor();
    // Free space may disappear after dispatch. This fails the node before
    // it produces a transcript, without a new workspace_disk_paused event.
    current = { ...current, ...paused(12), phase: "needs_attention",
      nodes: { ...current.nodes, task: { ...current.nodes.task, status: "completed" },
        broken: { ...current.nodes.broken, failureKind: "workspace_disk", canResume: true, error: "Cannot compose Graph workspace /work/broken: 独立工作区磁盘空间不足：/work/broken。预计需要 120 MiB，可用 60 MiB。请释放该磁盘的空间后重试。" } },
      executions: current.executions.map(item => item.id === "second" ? { ...item, status: "completed", completedAt: 3000 } : item) };
    await bottom.getByRole("button", { name: "Resume", exact: true }).waitFor();
    assert.match(await diskWarning.innerText(), /disk space.*\/work\/broken.*120 MiB.*60 MiB/);
    await bottom.getByRole("button", { name: "Resume", exact: true }).click();
    await page.locator('[data-node-id="broken"] .status', { hasText: "Running" }).waitFor();
    await diskWarning.waitFor({ state: "detached" });
    // A paused Run can still project a completed phase after a restart. The
    // explicit pause state must keep Continue usable instead of latching the
    // terminal-phase disable rule.
    current = { ...current, paused: true, ...runFixture(current.runId, 14, { allow: ["resume"], workbench: { graphOverride: "paused" } }), phase: "completed",
      nodes: { task: { ...current.nodes.task, status: "completed" }, broken: { ...current.nodes.broken, status: "completed" } },
      executions: current.executions.map(item => item.status === "running" ? { ...item, status: "completed", completedAt: 4000 } : item) };
    const restartContinue = bottom.getByRole("button", { name: "Resume", exact: true });
    await restartContinue.waitFor();
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll(".graph-bottom button")].find(item => item.textContent?.trim() === "Resume");
      return button && !button.disabled;
    });
    await restartContinue.click();
    await waitFor(() => actions.length === 4);
    assert.deepEqual(actions.map(action => action.action), ["pause", "resume", "resume", "resume"]);
    assert.equal(actions[1].recoverySequence, 10, "Resume addresses the disk pause including its hidden receipt, not visible event 9");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("node objective editing preserves the card size and action positions while drafts scroll in place", { timeout: 45_000 }, async () => {
  const { context, page, errors } = await fixture("nodeTask");
  const card = page.locator(".node-task-card");
  const editor = card.getByRole("textbox");
  const geometry = () => card.evaluate(element => {
    const card = element.getBoundingClientRect();
    return {
      width: card.width, height: card.height,
      actions: [...element.querySelectorAll(".node-task-card-tools button")].map(button => {
        const box = button.getBoundingClientRect();
        return { x: box.x - card.x, y: box.y - card.y, width: box.width, height: box.height };
      }),
    };
  });
  try {
    for (const width of [1280, 480]) {
      await page.setViewportSize({ width, height: 900 });
      for (const task of ["Short objective", "Inspect the workspace.\n\n- Read the source\n- Run the checks\n\n```sh\nnpm run check\n```\n\nReport the results."]) {
        await page.evaluate(task => window.audit.setTask(task), task);
        await card.getByText(task.split("\n")[0], { exact: true }).waitFor();
        const before = await geometry();
        await card.getByRole("button", { name: "Edit task directive" }).click();
        assert.equal(await editor.inputValue(), task);
        assert.equal(await editor.evaluate(element => document.activeElement === element), true);
        assert.equal(await card.getByRole("button", { name: "Save changes" }).isDisabled(), true);
        assert.deepEqual(await geometry(), before, "entering edit mode keeps the card and both actions in place");
        assert.equal(await card.locator(".node-task-content").isVisible(), false);
        assert.equal(await card.locator(".node-task-content").evaluate(element => element.inert), true,
          "the size reference cannot expose duplicate links or copy buttons to keyboard users");

        await editor.fill(Array.from({ length: 40 }, (_, index) => `Updated objective line ${index}`).join("\n"));
        assert.deepEqual(await geometry(), before, "long drafts must not grow the card");
        assert.ok(await editor.evaluate(element => {
          element.scrollTop = element.scrollHeight;
          return element.scrollHeight > element.clientHeight && element.scrollTop > 0;
        }), "long drafts remain scrollable within the original card");
        await editor.press("Escape");
        assert.equal(await editor.count(), 0);
        assert.deepEqual(await geometry(), before, "cancelling restores the same card geometry");

        await card.getByRole("button", { name: "Edit task directive" }).click();
        await editor.fill("Discard this draft");
        await card.getByRole("button", { name: "Cancel edit" }).click();
        await card.getByRole("button", { name: "Edit task directive" }).click();
        assert.equal(await editor.inputValue(), task, "the cross discards the draft");
        await editor.fill("   ");
        assert.equal(await card.getByRole("button", { name: "Save changes" }).isDisabled(), true);
        await editor.fill("Saved objective");
        assert.deepEqual(await geometry(), before, "shorter drafts also preserve the card dimensions until saved");
        if (width === 1280) await editor.press("Control+Enter");
        else await card.getByRole("button", { name: "Save changes" }).click();
        await card.getByText("Saved objective", { exact: true }).waitFor();
        assert.equal(await editor.count(), 0);
      }
    }
    assert.deepEqual(await page.evaluate(() => window.audit.saves), Array(4).fill("Saved objective"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const nodeId of ["merger", "merge:join"]) {
  test(`objective edits for literal task ID ${nodeId} never target a Merger`, { timeout: 30_000 }, async () => {
    const config = { repository: "/a", model: "test/old", maxParallel: 1, maxFeedback: 0, autoApprove: false };
    const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "TASK_REPLY" }] } }) + "\n";
    const execution = { id: "literal-execution", node: nodeId, status: "completed", revision: 1, attempt: 1,
      sessionId: "literal-session", worktree: "/a", before: "", after: "", startedAt: 1, completedAt: 2, output: "", outputBytes: Buffer.byteLength(output) };
    let current = { ...runFixture("literal-task-edit", 1), config, planType: "graph", phase: "completed", approved: true, paused: false,
      originalGoal: "Goal", graph: { nodes: [{ id: nodeId, task: "ORIGINAL_TASK" }], edges: [] },
      nodes: { [nodeId]: { status: "completed", revision: 1, head: "", instruction: "", error: null } },
      executions: [execution], mergers: [], events: [{ type: "started", sequence: 1, timestamp: 1, execution, message_sequences: [] }],
      plan: null, base: "", feedbackCounts: {} };
    const empty = homeFixture();

    const errors = [], edits = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      let result;
      if (command === "bootstrap") result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]),
        repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" };
      else if (command === "get_file_changes") result = fixtureFileChanges(body);
      else if (command === "extension_command") result = { instance: "standalone", commands: [] };
      else if (command === "load_run" || command === "history" || command === "snapshot") result = current;
      else if (command === "snapshot_if_changed") result = { version: JSON.stringify(current), snapshot: current };
      else if (command === "repository_status") result = { repository: "/a", valid: true, error: null };
      else if (command === "list_plannings") result = [];
      else if (command === "list_files") result = { files: [] };
      else if (command === "list_skills") result = { skills: [] };
      else if (command === "provider_auth") result = catalog;
      else if (command === "pi_extensions") result = { globalDirectory: "mock", extensions: [] };
      else if (command === "get_execution_output") result = { runId: current.runId, executionId: execution.id,
        content: output, startOffset: 0, nextOffset: Buffer.byteLength(output), totalBytes: Buffer.byteLength(output), complete: true, status: "completed" };
      else if (command === "edit_node") {
        edits.push(body);
        // A committed edit must advance the decision cursor, not mutate a
        // graph at the same version (reserved for output-only updates).
        current = { ...current, ...runFixture(current.runId, 2),
          graph: { ...current.graph, nodes: [{ id: nodeId, task: body.instruction }] },
          events: [...current.events, { type: "conversation_edited", sequence: 2, timestamp: 3,
            target: nodeId, nodes: [nodeId], first_turn: true, old_instruction: body.oldText,
            instruction: body.instruction, from_execution_id: execution.id, retained_steer_sequences: [] }] };
        result = current;
      } else { errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } }); }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" });
      await page.locator('[data-run-id="literal-task-edit"]').click();
      await page.locator(`[data-node-id="${nodeId}"]`).click();
      await page.getByText("TASK_REPLY", { exact: true }).waitFor();
      await page.locator(".node-task-tool-btn.edit").click();
      await page.locator(".node-task-edit-textarea").fill("UPDATED_TASK");
      await page.locator(".node-task-tool-btn.save").click();
      // Saving shows the new text optimistically. Wait for the card to
      // leave its saving state before asserting the committed task and RPC.
      await page.locator(".node-task-tool-btn.edit").waitFor();
      await page.locator(".node-task-content").getByText("UPDATED_TASK", { exact: true }).waitFor();
      assert.equal(edits.length, 1);
      assert.equal(edits[0].node, nodeId);
      assert.equal(edits[0].executionId, execution.id);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const [wasStarted, nowStarted] of [[false, false], [false, true], [true, true], [true, false]]) {
  test(`opening a task editor pins the original task and endpoint (${wasStarted} → ${nowStarted})`, { timeout: 30_000 }, async t => {
    const config = { repository: "/a", model: "test/old", maxParallel: 1, maxFeedback: 0, autoApprove: false };
    const execution = { id: "writer", node: "task", status: "completed", revision: 1, attempt: 1,
      sessionId: "s", worktree: "/a", before: "", after: "", startedAt: 1, completedAt: 2, output: "" };
    const empty = homeFixture();

    const view = (task, started, sequence) => ({
      ...empty, ...runFixture("task-owner", sequence), config, planType: "graph", approved: true, phase: "completed", originalGoal: "Goal",
      graph: { nodes: [{ id: "task", task }], edges: [] }, nodes: { task: { status: started ? "completed" : "dirty", revision: 1 } },
      executions: started ? [execution] : [], events: [{ sequence, timestamp: sequence, type: "created" }],
    });
    let current = view("Original", wasStarted, 3);
    const edits = [], errors = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    t.after(() => context.close());
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      if (command === "edit_node" || command === "update_unstarted_node_task") {
        edits.push([command, body.runId, body.node, body.executionId, body.branchSequence, body.oldTask ?? body.oldText, body.task ?? body.instruction]);
        return route.fulfill({ status: 409, json: { error: "Conversation changed" } });
      }
      const responses = {
        bootstrap: { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]),
          repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" },
        get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
        load_run: current, history: current, snapshot: current,
        snapshot_if_changed: { version: String(current.events.at(-1).sequence), snapshot: current },
        repository_status: { repository: config.repository, valid: true }, provider_auth: catalog,
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, pi_extensions: { globalDirectory: "mock", extensions: [] },
      };
      if (command === "get_execution_output") return route.fulfill({ json: { result: fixtureExecutionPage(body, [current]) } });
      if (!Object.hasOwn(responses, command)) errors.push(`Unexpected API: ${command}`);
      return route.fulfill({ json: { result: responses[command] } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="task-owner"]').click();
    await page.locator('[data-node-id="task"]').click();
    const editor = page.locator(".node-task-edit-textarea");
    await page.locator(".node-task-tool-btn.edit").click();
    await editor.fill("Revised");
    current = view("Changed in B", nowStarted, 4);
    await page.locator('[data-node-id="task"]').getByText("Changed in B").waitFor();
    const expected = (started, sequence, original) => [started ? "edit_node" : "update_unstarted_node_task",
      "task-owner", "task", started ? "writer" : undefined, sequence, original, "Revised"];
    for (let i = 0; i < 2; i++) {
      await page.locator(".node-task-tool-btn.save").click();
      await waitFor(() => edits.length === i + 1);
      await editor.waitFor();
      assert.equal(await editor.inputValue(), "Revised");
      assert.deepEqual(edits[i], expected(wasStarted, 3, "Original"));
    }
    await editor.press("Escape");
    await page.locator(".node-task-tool-btn.edit").click();
    assert.equal(await editor.inputValue(), "Changed in B");
    await editor.fill("Revised");
    await page.locator(".node-task-tool-btn.save").click();
    await waitFor(() => edits.length === 3);
    assert.deepEqual(edits[2], expected(nowStarted, 4, "Changed in B"));
    assert.deepEqual(errors, []);
  });
}

for (const change of ["pause", "branch"]) {
  test(`confirming a running task edit cannot override a later ${change}`, { timeout: 30_000 }, async t => {
    const config = { repository: "/a", model: "test/old", maxParallel: 1, maxFeedback: 0, autoApprove: false };
    const first = { id: "first", node: "task", status: "completed", revision: 1, attempt: 1, sessionId: "s",
      worktree: "/a", before: "", after: "", startedAt: 1, completedAt: 2, output: "" };
    const live = { ...first, id: "live", status: "running", attempt: 2, startedAt: 4, completedAt: null };
    const empty = homeFixture();

    const current = { ...empty, ...runFixture("confirm", 3, workerActivity), config, planType: "graph", phase: "running", approved: true, originalGoal: "Goal",
      graph: { nodes: [{ id: "task", task: "Original" }], edges: [] }, nodes: { task: { status: "running", revision: 1 } },
      executions: [first, live], events: [
        { type: "started", sequence: 1, timestamp: 1, execution: first, message_sequences: [] },
        { type: "invalidated", sequence: 2, timestamp: 3, target: "task", instruction: "Follow-up", human: true },
        { type: "started", sequence: 3, timestamp: 4, execution: live, message_sequences: [2] },
      ] };
    const seen = current.events.at(-1).sequence;
    const errors = [], edits = [], controls = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    t.after(() => context.close());
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      const reply = result => route.fulfill({ json: { result } });
      if (command === "edit_node") {
        edits.push(body);
        if (change === "branch") return route.fulfill({ status: 409, json: { error: "Conversation changed" } });
        current.events.push({ type: "conversation_edited", retained_steer_sequences: [], sequence: 5, timestamp: 6, target: "task", nodes: ["task"],
          first_turn: true, instruction: body.instruction, old_instruction: body.oldText, from_execution_id: first.id });
        Object.assign(current, runFixture(current.runId, 5, { allow: ["resume"] }));
        current.graph.nodes[0].task = body.instruction;
        return reply(current);
      }
      if (command === "control") {
        controls.push(body);
        return route.fulfill({ status: 409, json: { error: "Recovery target changed" } });
      }
      if (command === "get_execution_output") return reply(fixtureExecutionPage(body, [current]));
      const responses = {
        bootstrap: { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]),
          repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" },
        get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
        load_run: current, history: current, snapshot: current,
        snapshot_if_changed: { version: String(current.events.length), snapshot: current },
        repository_status: { repository: config.repository, valid: true, error: null }, provider_auth: catalog,
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, pi_extensions: { globalDirectory: "mock", extensions: [] },
      };
      if (!Object.hasOwn(responses, command)) errors.push(`Unexpected API: ${command}`);
      return reply(responses[command]);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="confirm"]').click();
    await page.locator('[data-node-id="task"]').click();
    await page.locator(".node-task-tool-btn.edit").click();
    const editor = page.locator(".node-task-edit-textarea");
    await editor.fill("Revised");
    await page.locator(".node-task-tool-btn.save").click();
    const confirm = page.getByRole("alertdialog").locator(".danger-btn");
    await confirm.waitFor();
    // The opening is unchanged in both cases. Another window pauses the
    // writer or edits a later turn while the confirmation remains open.
    const paused = change === "pause";
    current.paused = current.canResume = paused;
    current.nodes.task.status = current.phase = paused ? "paused" : "completed";
    current.executions[1] = { ...live, status: current.phase, completedAt: 5 };
    current.events.push({ sequence: 4, timestamp: 5, ...paused ? { type: "paused", paused: true }
      : { type: "conversation_edited", retained_steer_sequences: [], target: "task", nodes: ["task"], first_turn: false,
        old_instruction: "Follow-up", instruction: "Replacement", from_execution_id: live.id, from_event_sequence: 2 } });
    Object.assign(current, runFixture(current.runId, 4, paused ? { allow: ["resume"] } : {}));
    await page.locator('[data-node-id="task"] .status', { hasText: paused ? "Paused" : "Completed" }).waitFor();
    assert.equal(edits.length, 0);
    await confirm.click();
    await waitFor(() => edits.length > 0);
    assert.deepEqual(edits.map(edit => [edit.branchSequence, edit.executionId, edit.instruction]), [[seen, first.id, "Revised"]]);
    if (paused) {
      await editor.waitFor({ state: "hidden" });
      await page.locator(".node-task-content").getByText("Revised", { exact: true }).waitFor();
      assert.deepEqual(controls, [], "Save while running did not authorize releasing a later pause");
      assert.equal(await page.getByRole("button", { name: "Retry resuming execution" }).count(), 0);
    } else {
      await editor.waitFor();
      assert.equal(await editor.inputValue(), "Revised");
      assert.deepEqual(controls, []);
    }
    assert.deepEqual(errors, []);
  });
}

test("editing a node objective replaces the opening turn without creating a chat message", { timeout: 45_000 }, async () => {
  const attachment = '@"/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes file.txt"';
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const output = text => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const execution = (id, attempt, text) => ({ id, node: "task", status: "completed", revision: attempt, attempt, sessionId: "s", worktree: "/a", before: "", after: "", startedAt: attempt * 10, completedAt: attempt * 10 + 1, output: output(text) });
  const first = execution("first", 1, "First response"), second = execution("second", 2, "Second response");
  let current = { ...runFixture("objective-run", 3), config, planType: "graph", approved: true, paused: false, phase: "completed",
    originalGoal: "Goal", graph: { nodes: [{ id: "task", task: `Original objective ${attachment}` }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, head: "", instruction: "", error: null } },
    executions: [first, second], events: [
      { type: "started", sequence: 1, timestamp: 10, execution: first, message_sequences: [] },
      { type: "invalidated", sequence: 2, timestamp: 15, target: "task", instruction: "Follow-up", human: true },
      { type: "started", sequence: 3, timestamp: 20, execution: second, message_sequences: [2] },
    ], plan: null, base: "", feedbackCounts: {} };
  const empty = homeFixture();
  const errors = [], edits = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = current; break;
      case "snapshot_if_changed": result = { version: JSON.stringify(current), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "get_execution_output": {
        const item = current.executions.find(item => item.id === body.executionId), bytes = Buffer.from(item.output);
        const end = Math.min(body.endOffset ?? bytes.length, bytes.length);
        const start = body.tail ? Math.max(0, (body.before ?? end) - (body.limit ?? end)) : body.offset;
        const next = Math.min(end, start + (body.limit ?? end));
        result = { runId: current.runId, executionId: item.id, content: bytes.subarray(start, next).toString(), startOffset: start, nextOffset: next, totalBytes: end, complete: next === end, status: item.status }; break;
      }
      case "control": {
        assert.equal(body.action, "intervene");
        const followup = execution("after-edit", 4, "Response after edit");
        current = { ...current, ...runFixture(current.runId, 7), executions: [...current.executions, followup], events: [...current.events,
          { type: "invalidated", sequence: 6, timestamp: 35, target: "task", instruction: body.instruction, human: true },
          { type: "started", sequence: 7, timestamp: 40, execution: followup, message_sequences: [6] }] };
        result = current; break;
      }
      case "edit_node": {
        edits.push(body);
        if (edits.length === 1) return route.fulfill({ status: 400, json: { error: "Objective edit rejected" } });
        const replacement = execution("replacement", 3, "Replacement response");
        current = { ...current, ...runFixture(current.runId, 5), graph: { ...current.graph, nodes: [{ id: "task", task: body.instruction }] }, supersededExecutionIds: ["first", "second"],
          executions: [...current.executions, replacement], events: [...current.events,
            { type: "conversation_edited", retained_steer_sequences: [], sequence: 4, timestamp: 25, target: "task", nodes: ["task"], first_turn: true, instruction: body.instruction, old_instruction: body.oldText, from_execution_id: "first", from_event_sequence: 1 },
            { type: "started", sequence: 5, timestamp: 30, execution: replacement, message_sequences: [] }] };
        result = current; break;
      }
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  const open = async () => { await page.locator('[data-run-id="objective-run"]').click(); await page.locator('[data-node-id="task"]').click(); };
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" }); await open();
    await page.getByText("Second response", { exact: true }).waitFor();
    const order = await page.evaluate(() => {
      const first = document.querySelector('[data-execution-id="first"]');
      const follow = [...document.querySelectorAll('.chat-message-row.user')].find(row => row.textContent.includes('Follow-up'));
      const second = document.querySelector('[data-execution-id="second"]');
      return !!first && !!follow && !!second && !!(first.compareDocumentPosition(follow) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(follow.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert.ok(order, "each attempt follows the prompt that produced it");
    await page.locator('.node-task-tool-btn.edit').click();
    const taskEditor = page.locator('.node-task-edit-textarea');
    const task = await taskEditor.inputValue();
    assert.equal(task, `Original objective ${attachment}`, "the task editor exposes the full instruction");
    const revised = task.replace("Original", "Updated");
    await taskEditor.fill(revised);
    await page.locator('.node-task-tool-btn.save').click();
    await page.getByRole('alert').filter({ hasText: 'Objective edit rejected' }).waitFor();
    assert.equal(edits[0].instruction, revised, "keep inline references exactly once");
    assert.equal(await taskEditor.inputValue(), revised);
    assert.equal(await page.locator('.chat-message-row.user', { hasText: 'Follow-up' }).count(), 1, 'a rejected edit keeps the existing conversation');
    await taskEditor.fill("Updated objective");
    await page.locator('.node-task-tool-btn.save').click();
    await page.getByText('Replacement response', { exact: true }).waitFor();
    assert.equal(edits.length, 2);
    assert.equal(edits[1].executionId, 'first');
    assert.equal(edits[1].instruction, "Updated objective", "do not restore a reference removed from the raw task");
    assert.equal(await page.locator('.node-task-content').innerText(), 'Updated objective');
    assert.equal(await page.locator('.chat-message-row.user', { hasText: 'Updated objective' }).count(), 0);
    assert.equal(await page.locator('.chat-message-row.user', { hasText: 'Follow-up' }).count(), 0);
    assert.equal(await page.locator('.node-task-card').getByRole('group', { name: 'Version history' }).count(), 0);
    const composer = page.locator('.pane-bottom-chat textarea');
    await composer.fill('New follow-up'); await composer.press('Enter');
    await page.getByText('Response after edit', { exact: true }).waitFor();
    const editedOrder = await page.evaluate(() => {
      const first = document.querySelector('[data-execution-id="replacement"]');
      const follow = [...document.querySelectorAll('.chat-message-row.user')].find(row => row.textContent.includes('New follow-up'));
      const second = document.querySelector('[data-execution-id="after-edit"]');
      return !!first && !!follow && !!second && !!(first.compareDocumentPosition(follow) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(follow.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert.ok(editedOrder, 'the replacement attempt remains before the later follow-up and its attempt');
    await page.reload({ waitUntil: 'networkidle' }); await open();
    await page.getByText('Response after edit', { exact: true }).waitFor();
    await page.locator('.node-task-content').waitFor();
    assert.equal(await page.locator('.node-task-content').innerText(), 'Updated objective');
    assert.equal(await page.locator('.chat-message-row.user', { hasText: 'Updated objective' }).count(), 0);
    assert.equal(await page.locator('.node-task-card').getByRole('group', { name: 'Version history' }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
