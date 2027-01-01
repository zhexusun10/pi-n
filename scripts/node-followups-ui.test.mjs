import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { completed, homeFixture, planningActivity, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixtureDeliveries } from "./fixtures/delivery.ts";
import { fixturePoll, fixtureSnapshot, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { ui } = registerFrontendAudit(import.meta.url);

// A restored transcript also carries data-run-id on each execution.
const runCard = (page, id) => page.locator(`.run-item[data-run-id="${id}"]`);

test("node follow-ups keep records expanded and continue completed nodes", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const execution = attempt => ({ id: `record-${attempt}`, node: "task", status: "completed", revision: attempt, attempt,
    sessionId: "same-session", worktree: "/a", before: "", after: "", startedAt: attempt * 1000, completedAt: attempt * 1000 + 1,
    output: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `Agent response ${attempt}` }] } }) + "\n" });
  let current = { ...runFixture("record-run", 1), config, planType: "graph", approved: true, paused: false, phase: "completed",
    originalGoal: "Continue the node", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [execution(1)], plan: null, events: [], base: "", feedbackCounts: {} };
  const empty = homeFixture();
  const gates = [deferred(), deferred()], controls = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = current; break;
      case "snapshot_if_changed": result = fixturePoll(body, current); break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "control": {
        const index = controls.length;
        controls.push(body);
        assert.equal(body.action, "intervene", "a completed node resumes execution through intervention");
        assert.equal(body.node, "task");
        assert.equal(body.runId, current.runId);
        await gates[index].promise;
        const next = execution(index + 2), sequence = current.events.length + 1;
        current = { ...current, ...runFixture(current.runId, sequence + 1), nodes: { task: { ...current.nodes.task, revision: next.revision, instruction: body.instruction } },
          executions: [...current.executions, next], events: [...current.events,
            { type: "invalidated", sequence, timestamp: next.startedAt, target: "task", nodes: ["task"], human: true, request_id: body.requestId, instruction: body.instruction },
            { type: "started", sequence: sequence + 1, timestamp: next.startedAt, execution: next, message_sequences: [sequence] }] };
        result = current; break;
      }
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const plannerDraft = "  规划草稿\n第二行  ";
  const openWindow = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(ui.origin);
    return page;
  };
  const openNode = async (page, firstVisit = false) => {
    const composer = page.locator(".pane-bottom-chat textarea");
    await runCard(page, "record-run").click();
    if (firstVisit) await composer.fill(plannerDraft);
    else assert.equal(await composer.inputValue(), plannerDraft, "the Planner keeps its own draft");
    await page.locator('[data-node-id="task"]').click();
    await page.getByText("Agent response 1", { exact: true }).waitFor();
    return composer;
  };
  try {
    const firstWindow = await openWindow();
    const firstInput = await openNode(firstWindow, true);
    assert.equal(await firstInput.inputValue(), "");
    await firstInput.fill("First follow-up");
    await firstWindow.close();

    const page = await openWindow();
    const composer = await openNode(page);
    const headers = page.locator(".session-label-toggle[aria-expanded]");
    const expansion = () => headers.evaluateAll(items => items.map(item => item.getAttribute("aria-expanded")));
    assert.equal(await headers.count(), 0, "a single execution stays open without a toggle header");
    assert.equal(await composer.getAttribute("placeholder"), "Type...", "an idle composer invites typing");
    assert.equal(await composer.inputValue(), "First follow-up", "the unsent node draft survives closing the window");
    await composer.press("Enter");
    await waitFor(() => controls.length === 1);
    await headers.first().waitFor();
    assert.deepEqual(await expansion(), ["true"], "even the optimistic waiting turn keeps the old output expanded");
    await page.getByText("Agent response 1", { exact: true }).waitFor();
    gates[0].resolve();
    await page.getByText("Agent response 2", { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea")?.value === "");
    assert.deepEqual(await expansion(), ["true", "true"], "both old and new executions default to expanded");

    await headers.nth(1).click();
    assert.deepEqual(await expansion(), ["true", "false"]);
    assert.equal(await page.locator('[data-execution-id="record-2"]').count(), 0);
    await composer.fill("Second follow-up");
    await composer.press("Enter");
    await waitFor(() => controls.length === 2);
    assert.deepEqual(await expansion(), ["true", "false"], "manual collapse survives the optimistic turn");
    gates[1].resolve();
    await page.getByText("Agent response 3", { exact: true }).waitFor();
    assert.deepEqual(await expansion(), ["true", "false", "true"], "the user's choice stays with the execution when it becomes an older attempt");
    await page.getByText("First follow-up", { exact: true }).waitFor();
    await page.getByText("Second follow-up", { exact: true }).waitFor();

    await headers.nth(2).click();
    await headers.nth(1).click();
    await page.getByText("Agent response 2", { exact: true }).waitFor();
    assert.deepEqual(await expansion(), ["true", "true", "false"], "opening one record never changes another record");
    await headers.nth(0).click();
    assert.deepEqual(await expansion(), ["false", "true", "false"], "multiple records can still be collapsed explicitly");

    await page.reload({ waitUntil: "networkidle" });
    await openNode(page);
    assert.equal(await composer.inputValue(), "", "accepted node messages do not return as drafts");
    await page.getByText("Agent response 3", { exact: true }).waitFor();
    assert.deepEqual(await expansion(), ["true", "true", "true"], "cold history also defaults all execution records to expanded");
    assert.deepEqual(controls.map(body => body.instruction), ["First follow-up", "Second follow-up"]);
    assert.deepEqual(errors, []);
  } finally { gates.forEach(gate => gate.resolve()); await context.close(); }
});

for (const [planType, publicationPhase] of [["graph", null], ["serial", null], ["graph", "publishing"]]) {
  test(`${planType}${publicationPhase ? ` ${publicationPhase}` : ""}: queued messages batch in order and consecutive Steers stay on the live execution`, { timeout: 45_000 }, async () => {
    const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
    const output = text => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
    const first = { id: "queue-first", node: "task", status: publicationPhase ? "paused" : "completed", revision: 1, attempt: 1, sessionId: "same-session", worktree: publicationPhase ? "/private/task" : "/a", before: "", after: "", startedAt: 1, completedAt: 2, output: output("Initial queue result") };
    const publishing = { active: true, live: true, activity: ["publishing"] };
    const executing = publicationPhase ? { ...workerActivity, activity: [...workerActivity.activity, "publishing"] } : workerActivity;
    let current = { ...runFixture("queue-run", 2, publicationPhase ? publishing : {}), config, planType, ...(planType === "graph" && { approved: true }), paused: false, phase: publicationPhase ?? "completed",
      ...(publicationPhase ? { publication: { repository: "/a", heads: ["other-node-head"], status: publicationPhase, startedAt: 3 } } : {}),
      originalGoal: "Queue goal", graph: { nodes: [{ id: "task", task: "Queue task" }], edges: [] },
      nodes: { task: { status: first.status, revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
      executions: [first], plan: null,
      events: [{ type: planType === "serial" ? "direct_opened" : "created", sequence: 1, timestamp: 1 },
        { type: "started", sequence: 2, timestamp: 1, execution: first, message_sequences: [] }],
      base: "", feedbackCounts: {} };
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
        case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
        case "control": {
          actions.push(body.action);
          const sequence = current.events.length + 1;
          if (body.action === "intervene") {
            if (planType === "serial") assert.equal(body.branchSequence, current.eventCursor);
            const event = { type: "invalidated", sequence, timestamp: sequence + 2, target: "task", nodes: ["task"], human: true, request_id: body.requestId, instruction: body.instruction };
            current = { ...current, ...runFixture(current.runId, sequence, publicationPhase ? publishing : { active: true, live: true }), phase: publicationPhase ?? "running", events: [...current.events, event],
              nodes: { task: { ...current.nodes.task, status: "dirty", pendingMessages: [...current.nodes.task.pendingMessages, { sequence, instruction: body.instruction }] } } };
          } else {
            assert.equal(body.action, "steer");
            assert.equal(body.executionId, "queue-batch");
            current = { ...current, ...runFixture(current.runId, sequence + 1, executing), events: [...current.events, { type: "steered", sequence, timestamp: sequence + 2,
              node: "task", execution_id: body.executionId, request_id: body.requestId, instruction: body.instruction },
              { type: "node_steer_status", sequence: sequence + 1, timestamp: sequence + 3,
                execution_id: body.executionId, request_id: body.requestId, status: "queued" }] };
          }
          result = current; break;
        }
        default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage(); page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    const openNode = async () => {
      await runCard(page, "queue-run").click();
      if (planType === "graph") await page.locator('[data-node-id="task"]').click();
      if (publicationPhase && current.executions.length > 1) {
        const firstRecord = page.locator('.session-label-toggle[aria-expanded="false"]').filter({ hasText: "#1" });
        if (await firstRecord.count()) await firstRecord.click();
      }
      await page.getByText("Initial queue result", { exact: true }).waitFor();
    };
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" });
      await openNode();
      const composer = page.locator(".pane-bottom-chat textarea");
      const send = async text => {
        const before = actions.length;
        await composer.fill(text); await composer.press("Enter");
        await waitFor(() => actions.length === before + 1);
        await page.waitForFunction(() => {
          const input = document.querySelector(".pane-bottom-chat textarea");
          return input?.value === "" && !input.disabled;
        });
      };
      await send("Repeated queued instruction");
      await send("Repeated queued instruction");
      assert.deepEqual(actions, ["intervene", "intervene"]);
      assert.equal(current.nodes.task.pendingMessages.length, 2);
      assert.equal(await page.getByText("Repeated queued instruction", { exact: true }).count(), 2);
      const batch = { ...first, id: "queue-batch", attempt: 2, revision: 2, status: "running", startedAt: 10, completedAt: null, output: output("Combined batch response") };
      current = { ...current, ...runFixture(current.runId, 5, executing), executions: [...current.executions, batch],
        nodes: { task: { ...current.nodes.task, status: "running", pendingMessages: [] } },
        events: [...current.events, { type: "started", sequence: 5, timestamp: 10, execution: batch, message_sequences: [3, 4] }] };
      await page.getByText("Combined batch response", { exact: true }).waitFor();
      assert.equal(await page.locator('[data-execution-id="queue-batch"]').count(), 1);
      const batchOrder = await page.evaluate(() => {
        const messages = [...document.querySelectorAll(".chat-message-row.user")].filter(item => item.textContent.includes("Repeated queued instruction"));
        const execution = document.querySelector('[data-execution-id="queue-batch"]');
        return { count: messages.length, execution: !!execution,
          follows: !!execution && messages.length === 2 && !!(messages[1].compareDocumentPosition(execution) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      assert.ok(batchOrder.follows, `the shared response follows all user turns in its batch: ${JSON.stringify(batchOrder)}`);
      await send("First live Steer");
      await send("Second live Steer");
      assert.deepEqual(actions, ["intervene", "intervene", "steer", "steer"]);
      assert.equal(current.executions.length, 2, "Steers do not create another execution");
      if (publicationPhase) {
        assert.equal(current.phase, publicationPhase, "node messaging does not require publication to finish");
        assert.deepEqual(current.publication.heads, ["other-node-head"]);
      }
      assert.equal(current.nodes.task.pendingMessages.length, 0);
      await page.getByText("First live Steer", { exact: true }).waitFor();
      await page.getByText("Second live Steer", { exact: true }).waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await openNode();
      await page.getByText("Combined batch response", { exact: true }).waitFor();
      assert.equal(await page.getByText("Repeated queued instruction", { exact: true }).count(), 2);
      await page.getByText("First live Steer", { exact: true }).waitFor();
      await page.getByText("Second live Steer", { exact: true }).waitFor();
      assert.equal(await page.locator('[data-execution-id="queue-batch"]').count(), 1);
      assert.ok(await page.evaluate(() => {
        const rows = [...document.querySelectorAll(".chat-message-row.user")];
        const steers = rows.filter(row => row.textContent.includes("First live Steer") || row.textContent.includes("Second live Steer"));
        const output = document.querySelector('[data-execution-id="queue-batch"]');
        return steers.length === 2 && !!output &&
          steers.every(steer => !!(output.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING)) &&
          !!(steers[0].compareDocumentPosition(steers[1]) & Node.DOCUMENT_POSITION_FOLLOWING);
      }), "unread historical Steers stay below the loaded output until their transcript turns are available");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const planType of ["graph", "serial"]) {
  test(`${planType}: Steers clear the composer before acknowledgement and remain editable inline after reload`, { timeout: 45_000 }, async () => {
    const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
    const attachment = '@"/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes file.txt"';
    const instruction = `Consumed ${attachment} steer`;
    const earlierId = "633a2dd2-26d9-41e3-9082-8aa63452de21";
    const output = (role, text, piNRequestId) => JSON.stringify({ type: piNRequestId ? "message_start" : "message_end",
      piNRequestId, message: { role, content: [{ type: "text", text }] } }) + "\n";
    const live = { id: "steer-live", node: "task", status: "running", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null,
      output: output("assistant", "Original agent response") + output("user", instruction, earlierId) + output("assistant", "Earlier steer reply") +
        JSON.stringify({ type: "tool_execution_start", toolCallId: "retained-tool", toolName: "bash", args: { command: "echo retained" } }) + "\n" +
        JSON.stringify({ type: "tool_execution_end", toolCallId: "retained-tool", toolName: "bash", result: { content: [{ type: "text", text: "Retained tool output" }] } }) + "\n" };
    let current = { ...runFixture("edit-steer-run", 3, workerActivity), config, planType, ...(planType === "graph" && { approved: true }), paused: false, phase: "running",
      originalGoal: "Original goal", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
      nodes: { task: { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
      executions: [live], plan: null, events: [{ type: planType === "serial" ? "direct_opened" : "created", sequence: 1, timestamp: 1 },
        { type: "started", sequence: 2, timestamp: 1, execution: live, message_sequences: [] },
        { type: "steered", sequence: 3, timestamp: 2, node: "task", execution_id: live.id, request_id: earlierId, instruction }],
      base: "", feedbackCounts: {} };
    const empty = homeFixture();
    const gate = deferred(), editGate = deferred(), controls = [], edits = [], errors = [];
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
          const execution = current.executions.find(item => item.id === body.executionId);
          const bytes = Buffer.from(execution.output);
          const end = Math.min(body.endOffset ?? bytes.length, bytes.length);
          const start = body.tail ? Math.max(0, (body.before ?? end) - (body.limit ?? end)) : body.offset;
          const next = Math.min(end, start + (body.limit ?? end));
          result = { runId: current.runId, executionId: execution.id, content: bytes.subarray(start, next).toString(),
            startOffset: start, nextOffset: next, totalBytes: end, complete: next === end, status: execution.status };
          break;
        }
        case "control":
          controls.push(body);
          assert.equal(body.action, "steer");
          await gate.promise;
          current = { ...current, ...runFixture(current.runId, 5, workerActivity), events: [...current.events, { type: "steered", sequence: 4, timestamp: 3,
            node: "task", execution_id: live.id, request_id: body.requestId, instruction: body.instruction },
            { type: "node_steer_status", sequence: 5, timestamp: 4, execution_id: live.id, request_id: body.requestId, status: "queued" }] };
          result = current; break;
        case "edit_node": {
          edits.push(body);
          if (edits.length === 1) {
            await editGate.promise;
            await route.fulfill({ status: 400, json: { error: "Retry this edit" } }); return;
          }
          const sequence = current.events.length + 1;
          const replacement = { ...live, id: `steer-edited-${edits.length}`, attempt: edits.length, startedAt: sequence + 1,
            output: output("assistant", edits.length === 2 ? "Edited steer response" : "Edited earlier response") };
          current = { ...current, ...runFixture(current.runId, sequence + 1, workerActivity), supersededExecutionIds: current.executions.map(item => item.id),
            executions: [...current.executions.map(item => ({ ...item, status: "paused", completedAt: sequence, outputBytes: Buffer.byteLength(item.output) })), replacement],
            events: [...current.events,
              { type: "conversation_edited", retained_steer_sequences: edits.length === 2 ? [3] : [], sequence, timestamp: sequence, target: "task", nodes: ["task"], instruction: body.instruction,
                old_instruction: body.oldText, from_execution_id: live.id, from_event_sequence: 2, from_output_offset: body.userTurnOffset, first_turn: false },
              { type: "started", sequence: sequence + 1, timestamp: sequence + 1, execution: replacement, message_sequences: [] }] };
          result = current; break;
        }
        default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage(); page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    const open = async () => {
      await runCard(page, "edit-steer-run").click();
      if (planType === "graph") await page.locator('[data-node-id="task"]').click();
      await page.getByText("Original agent response", { exact: true }).waitFor();
    };
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" }); await open();
      const composer = page.locator(".pane-bottom-chat textarea");
      await composer.fill(instruction); await composer.press("Enter");
      await waitFor(() => controls.length === 1);
      await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea")?.value === "");
      assert.equal(current.events.length, 3, "the input clears without waiting for the backend acknowledgement");
      const pending = page.locator(".chat-message-row.user.planner-follow-up", { hasText: "Consumed steer" });
      await pending.waitFor();
      await page.waitForTimeout(100);
      assert.equal(await pending.count(), 1, "the earlier identical turn must not hide the new unread Steer");
      assert.equal(await pending.locator(".chat-message-edit-btn").count(), 0, "an unread steer cannot branch a nonexistent Pi turn");
      gate.resolve();
      await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat textarea")?.disabled);
      const { requestId } = controls[0];
      current = { ...current, ...runFixture(current.runId, 6, workerActivity), executions: [{ ...live, output: live.output + output("user", instruction, requestId) + output("assistant", "Steer reply") }],
        events: [...current.events, { type: "node_steer_status", sequence: 6, timestamp: 5, execution_id: live.id, request_id: requestId, status: "consumed" }] };
      const rows = page.locator('[data-execution-id="steer-live"] .chat-message-row.user', { hasText: "Consumed steer" });
      const inline = rows.last();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-execution-id="steer-live"] .chat-message-row.user')].filter(row => row.textContent.includes("Consumed steer")).length === 2);
      assert.equal(await pending.count(), 0, "both identical messages move inline without an extra outer bubble");
      await page.reload({ waitUntil: "networkidle" }); await open();
      await inline.locator(".chat-user-message-card-wrapper").hover();
      const earlierCopyLeft = () => rows.first().locator(".chat-message-copy-btn").evaluate(el => el.getBoundingClientRect().left);
      const copyLeft = await earlierCopyLeft();
      await inline.locator(".chat-message-edit-btn").click();
      const editor = page.locator(".chat-bubble-edit-textarea");
      const prefill = await editor.inputValue();
      assert.equal(prefill, "Consumed steer", "the attachment stays on the badge, outside the editable body");
      await editor.fill(prefill.replace("Consumed", "Replacement")); await editor.press("Enter");
      await waitFor(() => edits.length === 1);
      await page.getByText("Replacement steer", { exact: true }).waitFor();
      assert.equal(await editor.count(), 0, "show the submitted turn before its branch receipt");
      assert.equal(await earlierCopyLeft(), copyLeft, "locking inline edits must not move earlier copy buttons");
      assert.ok(await rows.first().locator(".chat-message-edit-btn").isDisabled());
      editGate.resolve();
      await page.getByRole("alert").filter({ hasText: "Retry this edit" }).waitFor();
      await page.waitForFunction(() => !document.querySelector(".chat-bubble-edit-textarea")?.disabled);
      assert.equal(await editor.inputValue(), "Replacement steer", "a rejected edit retains its draft");
      assert.ok(await rows.first().locator(".chat-message-edit-btn").isEnabled());
      await editor.press("Enter");
      await page.getByText("Edited steer response", { exact: true }).waitFor();
      await page.getByText("Consumed steer", { exact: true }).waitFor();
      await page.getByText("Original agent response", { exact: true }).waitFor();
      await page.getByText("Earlier steer reply", { exact: true }).waitFor();
      assert.equal(await page.locator('[data-execution-id="steer-live"] .tool-call-card').count(), 1);
      const ordered = await page.evaluate(() => {
        const rows = [...document.querySelectorAll(".chat-message-row")];
        const index = text => rows.findIndex(row => row.textContent.includes(text));
        return index("Consumed steer") < index("Replacement steer") && index("Replacement steer") < index("Edited steer response");
      });
      assert.ok(ordered, "earlier turns and the edited instruction precede its replacement response");
      assert.equal(edits.length, 2);
      assert.deepEqual(edits[1], { runId: current.runId, branchSequence: 6, node: "task", executionId: live.id, oldText: instruction,
        instruction: `${attachment} Replacement steer`, userTurnOffset: Buffer.byteLength(live.output), compact: true, detail: "metadata" });
      assert.equal(current.originalGoal, "Original goal");
      assert.equal(current.graph.nodes[0].task, "Original task");
      assert.equal(await page.locator(".chat-bubble-edit-textarea").count(), 0);
      // Reload the durable prefix, then edit its earlier, identically worded
      // Steer even though its execution is now superseded.
      await page.reload({ waitUntil: "networkidle" }); await open();
      await page.getByText("Earlier steer reply", { exact: true }).waitFor();
      const earlier = rows.first();
      await earlier.locator(".chat-user-message-card-wrapper").hover();
      await earlier.locator(".chat-message-edit-btn").click();
      await editor.fill("Replacement earlier steer"); await editor.press("Enter");
      await page.getByText("Edited earlier response", { exact: true }).waitFor();
      assert.equal(edits.length, 3);
      assert.equal(edits[2].executionId, live.id);
      assert.equal(edits[2].userTurnOffset, Buffer.byteLength(output("assistant", "Original agent response")));
      assert.equal(await page.getByText("Earlier steer reply", { exact: true }).count(), 0);
      assert.equal(await page.getByText("Edited steer response", { exact: true }).count(), 0);
      assert.equal(await page.locator(".tool-call-card").count(), 0);
      await page.getByText("Original agent response", { exact: true }).waitFor();
      await page.reload({ waitUntil: "networkidle" }); await open();
      await page.getByText("Edited earlier response", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { gate.resolve(); await context.close(); }
  });
}

// Hold each write until the test supplies the server's receipt. In particular
// a successful Stop, terminal drain and delivery evidence are independent.
async function stopFixture(t, { direct = false, nodes = ["task"], merger, behavior, canPause = false } = {}) {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 3, maxFeedback: 0, autoApprove: false };
  const attempt = (node, id) => ({ id, node, status: "running", revision: 1, attempt: 1, sessionId: id,
    worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null, output: "" });
  const current = { ...runFixture("pause-steer-run", 1, {
    ...workerActivity, allow: canPause ? ["pause"] : [],
    activity: merger ? [...workerActivity.activity, "mergerRunning"] : workerActivity.activity,
  }), config, planType: direct ? "serial" : "graph", ...(!direct && { approved: true }), paused: false, phase: "running",
    originalGoal: "Pause steer goal", graph: { nodes: nodes.map(id => ({ id, task: "Task " + id })), edges: [] },
    nodes: Object.fromEntries(nodes.map(id => [id, { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] }])),
    executions: nodes.map(node => attempt(node, "exec-" + node)), mergers: merger ? [{ ...attempt(merger, "merge-exec"), mergerTarget: { kind: "node", value: "task" } }] : [],
    plan: null, events: [], base: "", feedbackCounts: {} };
  const empty = homeFixture();

  const other = { ...empty, ...settledFixture("other", 1), config, planType: "graph", phase: "completed", originalGoal: "Another Run" };
  const event = (type, fields) => {
    const sequence = current.events.length + 1;
    const entry = { type, sequence, timestamp: sequence, ...fields };
    current.events.push(entry);
    current.eventCursor = current.capabilities.version = sequence;
    if (current.workbench.directRecovery) current.workbench.directRecovery.recoverySequence = sequence;
    return entry;
  };
  if (direct) {
    event("direct_opened", {});
    current.workbench.directStop = { executionId: current.executions[0].id };
  }
  for (const execution of current.executions) event("started", { execution: { ...execution }, message_sequences: [] });
  for (const execution of current.mergers) event("merger_started", { execution: { ...execution } });
  const receipt = ({ execution_id, request_id }, status) => event("node_steer_status", { execution_id, request_id, status });
  const steer = (execution, instruction, status = "queued", request_id = crypto.randomUUID(), images) => {
    const message = event("steered", { node: execution.node, execution_id: execution.id, request_id, instruction, images });
    receipt(message, status);
    return message;
  };
  const stopped = (...workers) => {
    if (workers.length === current.executions.length && !merger) Object.assign(current, { paused: true, phase: "paused" });
    event("execution_stop_requested", { execution_ids: workers.map(item => item.id) });
    if (direct) delete current.workbench.directStop;
    const live = [...current.executions, ...current.mergers].filter(item => !workers.includes(item));
    current.deliveryFacts = fixtureDeliveries(current.events, live.map(e => e.id));
    current.deliveryFacts.stoppedQueues = workers.filter(worker => current.events.some(e =>
      e.type === "steered" && e.execution_id === worker.id)).map(worker => ({
        executionId: worker.id, node: worker.node, merger: current.mergers.includes(worker),
      }));
    if (canPause) Object.assign(current, runFixture(current.runId, current.eventCursor, workerActivity));
    return current;
  };
  const withdraw = (execution, ...messages) => {
    Object.assign(execution, { status: "failed", failureKind: "user_paused", completedAt: 12 });
    if (!merger) current.nodes[execution.node].status = "paused";
    event(merger ? "merger_failed" : "failed", { execution_id: execution.id, node: execution.node, error: "Execution paused by user" });
    for (const message of messages) receipt(message, "withdrawn");
    event("steers_withdrawn", { execution_id: execution.id, message_sequences: messages.map(m => m.sequence) });
    const recoveredBy = recoveries.find(r => r.body.executionId === execution.id).body.requestId;
    event("queue_withdrawal_recorded", { node: execution.node, execution_id: execution.id, request_id: recoveredBy });
    const stoppedQueues = current.deliveryFacts.stoppedQueues.map(owner =>
      owner.executionId === execution.id ? { ...owner, recoveredBy } : owner);
    current.deliveryFacts = { ...fixtureDeliveries(current.events, []), stoppedQueues };
    if (merger) {
      // The task workers remain live after only the Merger exits.
      Object.assign(current, runFixture(current.runId, current.eventCursor, workerActivity));
    } else if (current.executions.every(worker => worker.status !== "running")) {
      Object.assign(current, runFixture(current.runId, current.eventCursor));
    }
    return { pending: false, executionId: execution.id, snapshot: current,
      messages: messages.map(({ instruction, images }) => ({ text: instruction, images })) };
  };
  const controls = [], recoveries = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  if (behavior) await context.addInitScript(value => localStorage.setItem("pi_n_streaming_behavior_v1", value), behavior);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId, other.runId], conversations: fixtureSummaries([current, other]), repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = body.runId === other.runId ? other : current; break;
      case "snapshot_if_changed": result = fixturePoll(body, body.runId === other.runId ? other : current); break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "get_merger_prompt": result = { prompt: "Merge work" }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
      case "control": case "composer_command": {
        const requests = command === "control" ? controls : recoveries;
        requests.push({ body, route, reply: result => route.fulfill({ json: { result } }) });
        return;
      }
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  const composer = page.locator(".pane-bottom-chat textarea");
  const card = runCard(page, "pause-steer-run");
  const open = () => card.click();
  const interrupt = () => page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
  const draft = value => page.waitForFunction(value => document.querySelector(".pane-bottom-chat textarea")?.value === value, value);
  // The active Run is polled in the background. Its card, not a gap in traffic,
  // marks the point at which the fixture can navigate or change the Run.
  await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
  await card.waitFor();
  return { current, page, open, interrupt, composer, draft, event, steer, receipt, stopped, withdraw, controls, recoveries, errors };
}

const proof = { type: "image", mimeType: "image/gif", name: "proof.gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" };

async function holdImageRead(page) {
  await page.locator(".prompt-box-container input[type=file]").setInputFiles({
    name: proof.name, mimeType: proof.mimeType, buffer: Buffer.from(proof.data, "base64"),
  });
  const preview = page.locator('.prompt-box-preview-img[alt="proof.gif"]');
  await preview.waitFor();
  await holdConversion(page);
  return preview;
}

async function holdConversion(page) {
  // Pause real conversion before onSubmit, not a mock of the send handler.
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsDataURL, uuid = crypto.randomUUID.bind(crypto);
    const ids = [];
    crypto.randomUUID = () => { const id = uuid(); ids.push(id); return id; };
    FileReader.prototype.readAsDataURL = function(file) {
      if (file.name !== "proof.gif") return read.call(this, file);
      FileReader.prototype.readAsDataURL = read;
      crypto.randomUUID = uuid;
      window.idsBeforeConversion = ids;
      window.convert = () => new Promise(resolve => {
        this.addEventListener("loadend", () => resolve(), { once: true });
        read.call(this, file);
      });
    };
  });
}

function watchAttempts(page, current) {
  return page.route("**/api/snapshot_if_changed", route =>
    route.fulfill({ json: { result: { version: String(current.events.length), activity: [], snapshot: fixtureSnapshot(current) } } }));
}

for (const initiallyPaused of [false, true])
test(`an image edit cannot resume a later pause observed during conversion (initially paused: ${initiallyPaused})`, { timeout: 35_000 }, async t => {
  const { current, page, open, event, controls, errors } = await stopFixture(t, { direct: true });
  const [first] = current.executions;
  Object.assign(first, { status: "completed", completedAt: 2, after: "" });
  current.nodes.task.status = "completed";
  current.phase = "completed";
  event("finished", { execution_id: first.id, head: "" });
  const settled = event("settled").sequence;
  if (initiallyPaused) {
    current.paused = true;
    current.phase = "paused";
    event("paused", { paused: true });
  }
  const seen = current.eventCursor;
  if (initiallyPaused) current.nodes.task.canResume = true;
  Object.assign(current, runFixture(current.runId, seen, initiallyPaused
    ? { direct: "resume", canResume: true, allow: ["resume"] } : { turnOutcome: completed(settled) }));
  const edits = [];
  await watchAttempts(page, current);
  await page.route("**/api/edit_node", async route => {
    const edit = route.request().postDataJSON();
    edits.push(edit);
    current.originalGoal = current.graph.nodes[0].task = edit.instruction;
    event("conversation_edited", { target: "task", nodes: ["task"], first_turn: true,
      instruction: edit.instruction, from_execution_id: first.id, retained_steer_sequences: [], images: edit.images });
    await route.fulfill({ json: { result: fixtureSnapshot(current) } });
  });
  await open();
  await page.locator(".chat-user-message-card-wrapper").first().hover();
  await page.locator(".chat-message-edit-btn").first().click();
  const editor = page.locator(".chat-bubble-edit-textarea");
  await editor.fill("Edit with an image");
  await editor.evaluate((element, image) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(image.data), c => c.charCodeAt(0))],
      image.name, { type: image.mimeType }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, proof);
  await holdConversion(page);
  await editor.press("Enter");
  await page.waitForFunction(() => !!window.convert);

  // Another turn was queued and then paused before the edit reached the server.
  Object.assign(current, { paused: true, phase: "paused", canResume: true });
  Object.assign(current.nodes.task, { status: "dirty", canResume: true });
  event("invalidated", { nodes: ["task"], target: "task", human: true, instruction: "Another turn" });
  event("paused", { paused: true });
  Object.assign(current, runFixture(current.runId, current.eventCursor, { canResume: true, direct: "resume", allow: ["resume"] }));
  await page.getByRole("button", { name: "Continue this agent (without adding a message)" }).waitFor();
  await page.evaluate(() => window.convert());
  await waitFor(() => edits.length === 1);
  assert.equal(edits[0].branchSequence, seen);
  assert.deepEqual(edits[0].images, [proof]);
  if (!initiallyPaused) {
    await editor.waitFor({ state: "hidden" });
    await page.getByText("Edit with an image", { exact: true }).first().waitFor();
    assert.deepEqual(controls, [], "a later pause cannot grant a new resume");
    assert.deepEqual(errors, []);
    return;
  }
  await waitFor(() => controls.length === 1);
  assert.equal(controls[0].body.action, "resume_after_intervention");
  assert.equal(controls[0].body.recoverySequence, seen);
  await controls[0].route.fulfill({ status: 409, json: { error: "Recovery target changed" } });
  await page.getByRole("button", { name: "Retry resuming execution" }).waitFor();
  assert.deepEqual(errors, []);
});

for (const outcome of ["accepted", "queued", "replaced", "unconfirmed"]) test(
  `a lost Direct intervention reply resumes only a confirmed new turn (${outcome})`, async t => {
    const { current, page, open, composer, draft, event, controls, errors } = await stopFixture(t, { direct: true });
    const [writer] = current.executions;
    Object.assign(writer, { status: "paused", failureKind: "user_paused", completedAt: 2 });
    Object.assign(current.nodes.task, { status: "paused", failureKind: "user_paused", canResume: true });
    event("failed", { execution_id: writer.id, node: "task", error: "Execution paused by user" });
    const seen = event("paused", { paused: true }).sequence;
    Object.assign(current, runFixture(current.runId, seen, { direct: "resume", canResume: true, allow: ["resume"] }),
      { paused: true, phase: "paused" });
    await page.route("**/api/operation_status", route => {
      const { operationId } = route.request().postDataJSON();
      return route.fulfill({ json: { result: { operationId, state: "unknown", response: null } } });
    });
    await open();
    await composer.fill("Continue with this");
    await composer.press("Enter");
    await waitFor(() => controls.length === 1);
    const [{ route, body }] = controls;
    assert.equal(body.action, "intervene");
    if (outcome === "unconfirmed") {
      await route.abort("connectionreset");
      await page.getByRole("alert").filter({ hasText: "Could not confirm whether the message was sent" }).waitFor();
      await draft("");
      assert.equal(await page.locator(".chat-message-row.user", { hasText: body.instruction }).count(), 1);
      assert.equal(controls.length, 1, "uncertainty cannot authorize a resend or resume");
      assert.deepEqual(errors, []);
      return;
    }
    const input = { instruction: body.instruction, request_id: body.requestId };
    const sent = outcome === "queued" ? event("node_messaged", { ...input, queued: true, node: "task" })
      : event("invalidated", { ...input, nodes: ["task"], target: "task", human: true });
    const pending = outcome === "replaced" ? event("invalidated", { human: true, target: "task", nodes: ["task"],
      instruction: "From another window", replaces_sequence: sent.sequence }) : sent;
    current.executionHistory = { retiredIds: [], editSequences: [], prefixes: [],
      removedInputSequences: outcome === "replaced" ? [sent.sequence] : [] };
    Object.assign(current.nodes.task, { status: "dirty", pendingMessages: [{ sequence: pending.sequence, instruction: pending.instruction }] });
    await route.abort("connectionreset");
    if (outcome === "accepted") {
      await waitFor(() => controls.length === 2);
      assert.equal(controls[1].body.action, "resume_after_intervention");
      assert.equal(controls[1].body.recoverySequence, seen);
      event("paused", { paused: false });
      Object.assign(current, runFixture(current.runId, current.eventCursor, { direct: "none" }), { paused: false, phase: "running" });
      await controls[1].reply(current);
    }
    await draft("");
    assert.equal(controls.length, outcome === "accepted" ? 2 : 1);
    await page.locator(".chat-message-row.user", { hasText: pending.instruction }).waitFor();
    assert.equal(await page.locator(".chat-message-row.user", { hasText: body.instruction }).count(), outcome === "replaced" ? 0 : 1);
    assert.deepEqual(errors, []);
  });

for (const queued of [false, true]) test(queued
  ? "Direct opening edit stays unavailable when the first attempt also claimed a queued message"
  : "Direct opening edit waits for the first attempt to settle", async t => {
  const { current, page, open, event, errors } = await stopFixture(t, { direct: true });
  const [first] = current.executions;
  if (queued) {
    current.events.pop(); // Insert a passive message before the first Started.
    const extra = event("node_messaged", { node: "task", instruction: "Additional constraint", queued: true });
    event("started", { execution: { ...first }, message_sequences: [extra.sequence] });
  }
  await watchAttempts(page, current);
  await open();
  const row = page.locator(".chat-message-row.user").first();
  await row.locator(".chat-user-message-card-wrapper").hover();
  const edit = row.locator(".chat-message-edit-btn");
  assert.equal(await edit.count(), 0, "a running opening cannot bind an edit target");
  Object.assign(first, { status: "completed", completedAt: 3, after: "" });
  current.nodes.task.status = "completed";
  current.phase = "completed";
  event("finished", { execution_id: first.id, head: "" });
  const settled = event("settled").sequence;
  Object.assign(current, runFixture(current.runId, settled, { direct: "none", turnOutcome: completed(settled) }));
  if (queued) {
    await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
    assert.equal(await page.locator(".chat-message-row.user").count(), 2);
    assert.equal(await page.locator(".chat-message-row.user .chat-message-edit-btn").count(), 0);
  } else {
    await edit.click();
    assert.equal(await page.locator(".chat-bubble-edit-textarea").inputValue(), current.originalGoal);
  }
  assert.deepEqual(errors, []);
});

test("Direct releases the composer when another window replaces the follow-up being edited", async t => {
  const { current, page, open, composer, event, controls, errors } = await stopFixture(t, { direct: true });
  const [writer] = current.executions;
  Object.assign(writer, { status: "failed", failureKind: "user_paused", completedAt: 3 });
  event("failed", { execution_id: writer.id, node: "task", error: "Execution paused by user" });
  event("paused", { paused: true });
  const queue = (instruction, previous) => {
    const input = event("invalidated", { human: true, target: "task", nodes: ["task"], instruction, replaces_sequence: previous });
    Object.assign(current, runFixture(current.runId, input.sequence, { direct: "resume", canResume: true, allow: ["resume"] }),
      { paused: true, phase: "paused" });
    current.executionHistory = { retiredIds: [], editSequences: [], prefixes: [], removedInputSequences: previous ? [previous] : [] };
    Object.assign(current.nodes.task, { status: "dirty", canResume: true, pendingMessages: [{ sequence: input.sequence, instruction }] });
    return input;
  };
  const original = queue("Queued follow-up");
  await watchAttempts(page, current);
  await open();
  await composer.fill("Unsent draft");
  const row = page.locator(".chat-message-row.user", { hasText: original.instruction });
  await row.locator(".chat-user-message-card-wrapper").hover();
  await row.locator(".chat-message-edit-btn").click();
  const editor = page.locator(".chat-bubble-edit-textarea");
  await editor.fill("Local edit");
  assert.ok(await composer.isDisabled());
  queue("Remote replacement", original.sequence);
  await page.locator(".chat-message-row.user", { hasText: "Remote replacement" }).waitFor();
  await editor.waitFor({ state: "detached" });
  assert.ok(await composer.isEnabled());
  assert.equal(await composer.inputValue(), "Unsent draft");
  assert.deepEqual(controls, []);
  assert.deepEqual(errors, []);
});

test("an idle Direct upload keeps its branch when another follow-up finishes first", { timeout: 30_000 }, async t => {
  const { current, page, open, composer, draft, event, controls, errors } = await stopFixture(t, { direct: true });
  const [first] = current.executions;
  function finish(writer) {
    Object.assign(writer, { status: "completed", completedAt: current.eventCursor + 1, after: "" });
    current.nodes.task.status = "completed";
    current.phase = "completed";
    event("finished", { execution_id: writer.id, head: "" });
    const settled = event("settled").sequence;
    Object.assign(current, runFixture(current.runId, settled, { direct: "none", turnOutcome: completed(settled) }));
  }
  finish(first);
  const seen = current.eventCursor;
  await watchAttempts(page, current);
  await open();
  await composer.fill("My follow-up");
  await holdImageRead(page);
  await composer.press("Enter");
  await page.waitForFunction(() => !!window.convert);
  const other = event("invalidated", { target: "task", nodes: ["task"], human: true,
    instruction: "From another window", request_id: crypto.randomUUID() });
  const next = { ...first, id: "second", attempt: 2, revision: 2, startedAt: other.sequence + 1 };
  current.nodes.task.revision = 2;
  current.executions.push(next);
  event("started", { execution: { ...next, status: "running", completedAt: null }, message_sequences: [other.sequence] });
  finish(next);
  await page.locator(".chat-message-row.user", { hasText: other.instruction }).waitFor();
  await page.evaluate(() => window.convert());
  const alert = page.getByRole("alert");
  await t.waitFor(async () => assert.ok(controls.length || await alert.count()), { timeout: 5000 });
  assert.equal(controls.length, 1, (await alert.allTextContents()).join(" "));
  const [{ body, route }] = controls;
  assert.deepEqual([body.action, body.branchSequence, body.executionId], ["intervene", seen, undefined]);
  assert.deepEqual(body.images, [proof]);
  // A concurrent edit after the last poll is still the backend's decision.
  await route.fulfill({ status: 409, json: { error: "Conversation branch changed" } });
  await page.getByRole("alert").filter({ hasText: "Conversation branch changed" }).waitFor();
  await draft("My follow-up");
  assert.equal(await page.locator(".prompt-box-preview-img").count(), 1);
  assert.deepEqual(errors, []);
});

test("navigation retires conversion before the retained Home composer can launch a turn", { timeout: 30_000 }, async t => {
  const { current, page, open, composer, controls, errors } = await stopFixture(t, { direct: true });
  const home = page.locator(".landing-screen textarea");
  await home.fill("Home draft");
  const preview = await holdImageRead(page);
  await home.press("Enter");
  await page.waitForFunction(() => !!window.convert);
  // Hold navigation itself: Home is still mounted, but no longer owns Send.
  let pending;
  await page.route("**/api/snapshot", route => {
    if (route.request().postDataJSON().withVersion) pending = route;
    else return route.fallback();
  });
  await open();
  await waitFor(() => !!pending);
  await page.evaluate(() => window.convert());
  await pending.fulfill({ json: { result: fixtureSnapshot(current) } });
  await composer.fill("Direct draft");
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await home.waitFor();
  assert.equal(await home.inputValue(), "Home draft");
  assert.equal(await preview.count(), 1);
  assert.equal(controls.length, 0);
  assert.deepEqual(errors, []);
});

for (const direct of [true, false]) for (const interrupt of [false, true]) for (const inFlight of [false, true]) {
  test(`${direct ? "Direct" : "Node"} ${interrupt ? "interrupt" : "ordinary"} steer pins its click through conversion and dispatch (${inFlight ? "in flight" : "before dispatch"})`, { timeout: 45_000 }, async t => {
    // The real task and the Merger share a wire name, never an execution.
    const node = direct ? "task" : "merge:task";
    const { current, page, open, composer, draft, event, controls, recoveries, errors } =
      await stopFixture(t, { behavior: "followUp", ...(direct ? { direct } : { nodes: ["task", node], merger: node }) });
    const a = current.executions.at(-1);
    await watchAttempts(page, current);
    await open();
    if (!direct) await page.locator('[data-node-id="merge:task"]').click();
    const original = "  /literal message for this attempt  ";
    await composer.fill(original);
    const preview = await holdImageRead(page);
    const send = () => interrupt ? composer.press("Alt+s") : page.locator(".pane-bottom-chat .prompt-box-send-btn").click();
    await page.locator(".pane-bottom-chat .prompt-box-send-btn").evaluate(element =>
      Promise.all(element.getAnimations().map(animation => animation.finished)));
    const checkPending = async () => {
      assert.equal(await composer.isDisabled(), true, "the submission lock is still enforced");
      assert.equal(await page.locator(".pane-bottom-chat .prompt-box-send-btn .lucide-arrow-up").count(), 1,
        "preparing attachments and waiting for the receipt both keep the send arrow");
      const styles = await page.locator(".pane-bottom-chat .prompt-box-container").evaluate(box =>
        [box, ...box.querySelectorAll(".composer-tools-trigger, .prompt-box-model-trigger, .prompt-box-send-btn")]
          .map(element => {
            const { opacity, cursor } = getComputedStyle(element);
            return { opacity, cursor };
          }));
      assert.ok(styles.every(style => style.opacity === "1" && style.cursor !== "not-allowed"),
        `a pending send must not look unavailable: ${JSON.stringify(styles)}`);
    };
    await send();
    await page.waitForFunction(() => !!window.convert);
    await checkPending();
    const replace = async (previous, id) => {
      Object.assign(previous, { status: "completed", completedAt: current.events.length + 1 });
      event("completed", { execution_id: previous.id, node });
      const next = { ...previous, id, attempt: previous.attempt + 1, status: "running", startedAt: previous.completedAt + 1, completedAt: null };
      current.executions.push(next);
      if (direct) current.workbench.directStop = { executionId: next.id };
      event("started", { execution: { ...next }, message_sequences: [] });
      await page.locator(`[data-execution-id="${id}"]`).waitFor({ state: "attached" });
      return next;
    };
    assert.equal(controls.length, 0);
    if (!inFlight) {
      await replace(a, "worker-B");
      await page.evaluate(() => window.convert());
      await page.getByRole("alert").filter({ hasText: "This action is out of date" }).waitFor();
      await draft(original);
      assert.equal(await preview.count(), 1);
      assert.equal(await page.locator(".chat-message-queue-btn").count(), 0);
      assert.deepEqual(controls, []);
      assert.deepEqual(recoveries, []);
      assert.deepEqual(errors, []);
      return;
    }
    await page.evaluate(() => window.convert());
    await waitFor(() => controls.length === 1);
    const b = await replace(a, "worker-B");
    await checkPending();
    const [first] = controls;
    assert.match(first.body.requestId, /^[0-9a-f-]{36}$/);
    assert.ok((await page.evaluate(() => window.idsBeforeConversion)).includes(first.body.requestId));
    assert.deepEqual(first.body, {
      action: interrupt ? "interrupt_steer" : "steer", runId: current.runId, node, executionId: a.id,
      requestId: first.body.requestId, instruction: original.trim(), literalSlash: true,
      streamingBehavior: interrupt ? "steer" : "followUp", images: [proof], compact: true, detail: "metadata",
    });
    await first.route.fulfill({ status: 409, json: { error: "Execution changed" } });
    await page.locator('.floating-error-banner[role="alert"]').filter({ hasText: "Execution changed" }).waitFor();
    assert.equal(await page.locator('.prompt-box-container [role="alert"]').count(), 0);
    await draft(original);
    assert.equal(await preview.count(), 1);
    assert.equal(await page.locator(".chat-message-row.user", { hasText: original.trim() }).count(), 0);
    assert.equal(await page.locator(".chat-message-queue-btn").count(), 0);

    // Only a fresh gesture may target B. An unknown result is not permission to retry on C.
    await send();
    await waitFor(() => controls.length === 2);
    const second = controls[1];
    assert.notEqual(second.body.requestId, first.body.requestId);
    assert.deepEqual(second.body, { ...first.body, executionId: b.id, requestId: second.body.requestId });
    await replace(b, "worker-C");
    await second.route.fulfill({ status: 409, json: { error: "lost receipt", errorInfo: {
      code: "OPERATION_OUTCOME_UNKNOWN", status: 409, retryable: false, message: "lost receipt" } } });
    await preview.waitFor({ state: "detached" });
    await draft("");
    assert.equal(await page.getByRole("alert").filter({ hasText: /unknown|lost receipt/i }).count(), 0);
    const retained = page.locator(".queued-steer-message", { hasText: original.trim() });
    assert.equal(await retained.count(), 1);
    assert.equal(await retained.locator(".planner-steer-state, .chat-message-edit-btn").count(), 0);
    await composer.press("Alt+s");
    assert.equal(await page.locator(".chat-message-queue-btn").count(), 0);
    assert.equal(controls.length, 2);
    assert.equal(recoveries.length, 0);
    assert.deepEqual(errors, []);
  });
}

test("a named planner task rechecks live slash input and retires its catalog on same-session retry", async t => {
  const { page, current, open, event, composer, controls, recoveries: calls, errors } =
    await stopFixture(t, { nodes: ["planner"] });
  const standalone = [];
  await page.route("**/api/extension_command", route => {
    const body = route.request().postDataJSON();
    if (body.operation === "pending_opening") return route.fallback();
    standalone.push(body);
    return route.fulfill({ json: { result: { instance: "standalone", commands: [] } } });
  });
  await watchAttempts(page, current);
  await open();
  await page.locator('[data-node-id="planner"]').click();
  await composer.fill("/");
  await waitFor(() => calls.length === 1);
  await calls[0].reply({ instance: "A", commands: [] });
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await paint();
  // A negative menu cache is not authorization to send a private prompt.
  await composer.fill("/inspect private");
  await page.locator(".pane-bottom-chat .prompt-box-send-btn").click();
  await waitFor(() => calls.length > 1 || controls.length > 0);
  assert.equal(controls.length, 0);
  const [a] = current.executions;
  Object.assign(a, { status: "completed", completedAt: 2 });
  event("completed", { execution_id: a.id, node: a.node });
  const b = { ...a, id: "B", status: "running", startedAt: 3, completedAt: null, attempt: 2 };
  current.executions.push(b);
  event("started", { execution: b, message_sequences: [] });
  await page.locator('[data-execution-id="B"]').waitFor({ state: "attached" });
  await calls[1].reply({ instance: "A", commands: [{ name: "inspect", source: "extension" }] });
  await paint();
  assert.equal(await composer.inputValue(), "/inspect private");
  assert.equal(await composer.isEnabled(), true);
  assert.deepEqual(calls.map(({ body }) => [body.operation, body.runId, body.node, body.executionId, body.planningId]),
    Array(2).fill(["catalog", current.runId, "planner", a.id, undefined]));
  assert.deepEqual(standalone, []);
  assert.equal(controls.length, 0);
  assert.deepEqual(errors, []);
});

test("queued actions recover confirmed results without briefly reporting failure or repeating the action", async t => {
  const { current, page, open, composer, draft, steer, receipt, recoveries, errors } = await stopFixture(t, { direct: true });
  const [writer] = current.executions;
  const recalled = steer(writer, "Recall me");
  const sent = steer(writer, "Send me");
  await open();
  await composer.fill("Draft");
  await page.evaluate(() => {
    window.queueAlerts = [];
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.matches?.('[role="alert"]')) window.queueAlerts.push(node.textContent);
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  const bubble = text => page.locator(".queued-steer-message", { hasText: text });
  await bubble(recalled.instruction).getByRole("button", { name: "Recall this message to the composer" }).click();
  await waitFor(() => recoveries.length === 1);
  await recoveries[0].reply(null);
  await waitFor(() => recoveries.length === 2);
  assert.deepEqual(recoveries[1].body, { ...recoveries[0].body, operation: "recover_withdrawal" });
  receipt(recalled, "withdrawn");
  await recoveries[1].reply({ snapshot: current, executionId: writer.id, messages: [{ text: recalled.instruction }] });
  await draft("Draft\n\nRecall me");

  await bubble(sent.instruction).getByRole("button", { name: "Interrupt and send this message" }).click();
  await waitFor(() => recoveries.length === 3);
  // The RPC acknowledgement precedes the durable user message_start.
  // Return two still-queued projections before publishing consumption.
  let reads = 0;
  await page.route("**/api/snapshot", route => {
    assert.equal(route.request().postDataJSON().runId, current.runId);
    if (++reads === 3) receipt(sent, "consumed");
    return route.fulfill({ json: { result: fixtureSnapshot(current) } });
  });
  await recoveries[2].reply(null);
  await page.locator(".pane-bottom-chat textarea:enabled").waitFor();
  assert.equal(reads, 3);
  assert.deepEqual(await page.evaluate(() => window.queueAlerts), []);
  assert.equal(await bubble(sent.instruction).locator(".chat-message-queue-btn").count(), 0);
  assert.equal(await composer.inputValue(), "Draft\n\nRecall me");
  assert.deepEqual(recoveries.map(r => r.body.operation), ["withdraw", "recover_withdrawal", "send_queued"]);
  assert.deepEqual(errors, []);
});

test("a rejected queued send reports the error outside the composer", { timeout: 30_000 }, async t => {
  const { current, page, open, composer, steer, recoveries, errors } = await stopFixture(t, { direct: true });
  const queued = steer(current.executions[0], "Queued instruction");
  await open();
  await composer.press("Alt+s");
  await waitFor(() => recoveries.length === 1);
  const [{ body, route }] = recoveries;
  assert.equal(body.operation, "send_queued");
  assert.equal(body.queuedMessageId, queued.request_id);
  assert.equal(await page.locator('.prompt-box-send-btn[aria-busy="true"] .lucide-arrow-up').count(), 1);
  await route.fulfill({ status: 409, json: { error: "Queue changed" } });
  await page.locator('.floating-error-banner[role="alert"]').filter({ hasText: "Queue changed" }).waitFor();
  assert.equal(await page.locator('.prompt-box-container [role="alert"]').count(), 0);
  assert.equal(await composer.isEnabled(), true);
  assert.equal(await composer.inputValue(), "");
  assert.deepEqual(errors, []);
});

test("Direct followUp does not flash Delivery unknown while awaiting its receipt", async t => {
  const { current, page, open, composer, draft, steer, event, receipt, controls, errors } =
    await stopFixture(t, { direct: true, behavior: "followUp" });
  const worker = current.executions[0];
  const delayed = steer(worker, "Earlier uncertain input", "unknown");
  await watchAttempts(page, current);
  await open();
  const card = text => page.locator(".queued-steer-message", { hasText: text });
  const earlier = card("Earlier uncertain input");
  await earlier.waitFor();
  await composer.fill("Follow up now");
  await composer.press("Enter");
  await waitFor(() => controls.length === 1);
  const [{ body, reply }] = controls;
  assert.equal(body.streamingBehavior, "followUp");
  const pending = card("Follow up now");
  await pending.waitFor();
  assert.doesNotMatch(await pending.textContent(), /Delivery unknown/);
  assert.equal(await earlier.locator(".planner-steer-state, .chat-message-queue-btn, .chat-message-edit-btn").count(), 0);
  // The control response proves submission, not Pi's later acknowledgement.
  const sent = event("steered", { node: worker.node, execution_id: worker.id,
    request_id: body.requestId, instruction: body.instruction });
  await reply(current);
  await draft("");
  assert.doesNotMatch(await pending.textContent(), /Delivery unknown/);
  receipt(sent, "queued");
  await pending.locator(".chat-message-queue-btn").first().waitFor();
  assert.doesNotMatch(await pending.textContent(), /Delivery unknown/);

  // A late receipt still belongs to the original message.
  receipt(delayed, "queued");
  await earlier.locator(".chat-message-queue-btn").first().waitFor();
  assert.equal(await earlier.count(), 1);

  // A missing receipt can neither label a message nor authorize another send.
  await composer.fill("Missing receipt");
  await composer.press("Enter");
  await waitFor(() => controls.length === 2);
  await controls[1].reply(current);
  await draft("");
  const missing = card("Missing receipt");
  await missing.waitFor();
  assert.equal(await missing.locator(".planner-steer-state, .chat-message-queue-btn, .chat-message-edit-btn").count(), 0);
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(controls.length, 2);
  assert.deepEqual(errors, []);
});

test("a lost steer response returns only a proven rejection to the exact submitted draft", async t => {
  const { current, page, open, composer, steer, controls, recoveries, errors } =
    await stopFixture(t, { nodes: ["planner"] });
  const lookups = [];
  await page.route("**/api/operation_status", route => {
    const { operationId } = route.request().postDataJSON();
    lookups.push(operationId);
    return route.fulfill({ json: { result: { operationId, state: "unknown", response: null } } });
  });
  await open();
  await page.locator('[data-node-id="planner"]').click();
  const original = "  preserve\nthis draft  ";
  await composer.fill(original);
  const preview = await holdImageRead(page);
  await composer.press("Enter");
  await page.waitForFunction(() => !!window.convert);
  await page.evaluate(() => window.convert());
  await waitFor(() => controls.length === 1);
  const [first] = controls;
  assert.equal(first.body.executionId, "exec-planner");
  assert.equal(first.body.planningId, undefined);
  assert.deepEqual(first.body.images, [proof]);
  steer(current.executions[0], original.trim(), "failed", first.body.requestId, [proof]);
  await first.route.abort();
  const busy = page.locator('.pane-bottom-chat .prompt-box-send-btn[aria-busy="true"]');
  await busy.waitFor({ state: "detached" });
  assert.equal(await composer.inputValue(), original);
  assert.equal(await preview.count(), 1);
  await composer.press("Control+Enter");
  await waitFor(() => controls.length === 2);
  const second = controls[1];
  assert.notEqual(second.body.requestId, first.body.requestId);
  assert.equal(second.body.action, "interrupt_steer");
  assert.deepEqual(second.body.images, [proof]);
  steer(current.executions[0], original.trim(), "queued", second.body.requestId, [proof]);
  await second.route.abort();
  await busy.waitFor({ state: "detached" });
  assert.equal(await composer.inputValue(), "");
  assert.equal(await preview.count(), 0);
  assert.equal(controls.length, 2);
  assert.deepEqual(lookups, controls.map(({ route }) => route.request().headers()["x-pi-n-operation"]));
  assert.equal(recoveries.length, 0);
  assert.deepEqual(errors, []);
});

for (const merger of [false, true]) for (const inFlight of [false, true]) {
  test(`a live ${merger ? "Merger" : "Direct"} click cannot become a continuation when the writer settles (${inFlight ? "in flight" : "before dispatch"})`, { timeout: 30_000 }, async t => {
    const { current, page, open, composer, draft, event, controls, errors } = await stopFixture(t, merger
      ? { nodes: ["task", "merge:task"], merger: "merge:task" } : { direct: true });
    const [a] = merger ? current.mergers : current.executions;
    await watchAttempts(page, current);
    await open();
    if (merger) await page.locator('.task-node[data-card-id="merger:task"]').click();
    await composer.fill("For the live writer");
    const preview = await holdImageRead(page);
    await composer.press("Control+Enter");
    await page.waitForFunction(() => !!window.convert);
    if (inFlight) {
      await page.evaluate(() => window.convert());
      await waitFor(() => controls.length === 1);
    }
    Object.assign(a, { status: "failed", completedAt: 12 });
    if (!merger) current.nodes[a.node].status = "failed";
    event(merger ? "merger_failed" : "failed", { execution_id: a.id, node: a.node, error: "settled" });
    Object.assign(current, runFixture(current.runId, current.eventCursor, merger ? workerActivity : {
      turnOutcome: { status: "failed", sequence: current.eventCursor },
    }));
    if (merger && inFlight) {
      // The backend must decide whether the named Merger may continue
      // alongside this publication. A history edit lock is not that decision.
      current.phase = "publishing";
      current.activityFacts.publishing = true;
      Object.assign(current.workbench, { blocksEdits: true, publication: "publishing" });
    }
    await page.locator('.pane-bottom-chat textarea[placeholder="Type..."]').waitFor();
    if (inFlight) {
      const [send] = controls;
      assert.deepEqual([send.body.action, send.body.node, send.body.executionId], ["interrupt_steer", a.node, a.id]);
      await send.route.fulfill({ status: 409, json: { error: "Writer settled" } });
      await page.getByRole("alert").filter({ hasText: "Writer settled" }).waitFor();
    } else {
      await page.evaluate(() => window.convert());
      await page.getByRole("alert").filter({ hasText: "This action is out of date" }).waitFor();
      assert.deepEqual(controls, []);
    }
    await draft("For the live writer");
    assert.equal(await preview.count(), 1);
    await composer.press("Enter");
    await waitFor(() => controls.length === (inFlight ? 2 : 1));
    const next = controls.at(-1);
    assert.deepEqual([next.body.action, next.body.node, next.body.executionId],
      [merger ? "continue_merger" : "intervene", a.node, merger ? a.id : undefined]);
    assert.equal(next.body.streamingBehavior, undefined);
    assert.deepEqual(next.body.images, [proof]);
    await next.route.fulfill({ status: 409, json: { error: "Explicit retry rejected" } });
    await draft("For the live writer");
    assert.deepEqual(errors, []);
  });
}

for (const planner of [false, true]) {
  test(`a pending ${planner ? "Planner revision" : "task message"} never upgrades to a newly active steer`, { timeout: 30_000 }, async t => {
    const { current, page, open, composer, event, controls, errors } = await stopFixture(t, { nodes: ["other", "planner"] });
    const a = current.executions.at(-1);
    Object.assign(a, { status: "completed", completedAt: 2 });
    current.nodes[a.node].status = "completed";
    event("completed", { execution_id: a.id, node: a.node });
    await watchAttempts(page, current);
    await page.route("**/api/get_planning_output", route => route.fulfill({ json: { result: {
      planningId: "revision", role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: true,
    } } }));
    await open();
    if (!planner) await page.locator('[data-node-id="planner"]').click();
    await composer.fill("Idle input");
    const preview = await holdImageRead(page);
    await composer.press("Enter");
    await page.waitForFunction(() => !!window.convert);
    if (planner) {
      const planning = { runId: current.runId, planningId: "revision", status: "running", roles: {}, planType: "graph", createdAt: 3 };
      Object.assign(current, { planningId: planning.planningId, planning });
      event("planner_workspace_selected", { planning });
      Object.assign(current, runFixture(current.runId, current.eventCursor, { ...planningActivity,
        activity: [...workerActivity.activity, "plannerRunning"] }));
    } else {
      const next = { ...a, id: "next", status: "running", startedAt: 3, completedAt: null };
      current.executions.push(next);
      current.nodes[a.node].status = "running";
      event("started", { execution: next, message_sequences: [] });
      Object.assign(current, runFixture(current.runId, current.eventCursor, workerActivity));
    }
    await page.locator('.pane-bottom-chat textarea[placeholder="Steer..."]').waitFor();
    await page.evaluate(() => window.convert());
    await page.locator('.pane-bottom-chat .prompt-box-send-btn[aria-busy="true"]').waitFor({ state: "detached" });
    assert.equal(await composer.inputValue(), "Idle input");
    assert.equal(await preview.count(), 1);
    assert.equal(controls.length, 0);
    assert.deepEqual(errors, []);
  });
}

test("pausing a node returns an unread steer to the composer and removes its card", { timeout: 45_000 }, async t => {
  const { current, page, open, interrupt, composer, draft, steer, receipt, stopped, withdraw, controls, recoveries, errors } = await stopFixture(t);
  const [live] = current.executions;
  steer(live, "Previous steer", "accepted");
  const late = steer(live, "Consumed while stopping");
  steer(live, "Uncertain steer", "unknown");
  await open();
  await page.locator('[data-node-id="task"]').click();
  await composer.fill("Unread steer instruction");
  await composer.press("Enter");
  const card = text => page.locator('.chat-message-row.user', { hasText: text });
  await card("Unread steer instruction").waitFor();
  await waitFor(() => controls.length === 1);
  const [send] = controls;
  // No interrupt may race the unacknowledged Steer.
  const sending = page.getByRole("button", { name: "Sending…", exact: true });
  assert.equal(await sending.isDisabled(), true);
  assert.equal(await sending.getAttribute("aria-busy"), "true");
  assert.equal(await page.getByRole("button", { name: "Click to interrupt execution" }).count(), 0);
  await sending.evaluate(element => element.click());
  assert.equal(controls.length, 1);
  assert.equal(send.body.action, "steer");
  assert.equal(send.body.node, live.node);
  assert.equal(send.body.executionId, live.id);
  assert.match(send.body.requestId, /^[0-9a-f-]{36}$/);
  const queued = steer(live, send.body.instruction, "queued", send.body.requestId);
  await send.reply(current);
  await interrupt();
  await waitFor(() => controls.length === 2);
  const stop = controls[1];
  assert.deepEqual([stop.body.action, stop.body.node, stop.body.executionId], ["stop", live.node, live.id]);
  assert.equal(await composer.inputValue(), "");
  assert.equal(recoveries.length, 0, "Stop dispatch does not authorize recovery");
  await stop.reply(stopped(live));
  await waitFor(() => recoveries.length === 1);
  await recoveries[0].reply({ pending: true });
  await waitFor(() => recoveries.length === 2);
  assert.equal(await card("Unread steer instruction").count(), 1, "a stop request is not a withdrawal");
  assert.equal(await composer.inputValue(), "");
  receipt(late, "consumed");
  const result = withdraw(live, queued);
  await recoveries[1].route.abort("connectionreset");
  await waitFor(() => recoveries.length === 3);
  const { body } = recoveries[0];
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  assert.notEqual(body.requestId, queued.request_id);
  assert.deepEqual([body.operation, body.detail, body.runId, body.node, body.executionId],
    ["recover_stopped", "metadata", current.runId, live.node, live.id]);
  assert.ok(recoveries.every(check => check.body.requestId === body.requestId));
  await recoveries[2].reply(result);
  await draft("Unread steer instruction");
  assert.equal(await card("Unread steer instruction").count(), 0);
  assert.equal(await card("Consumed while stopping").count(), 1, "a late receipt survives even with no transcript row");
  assert.doesNotMatch(await card("Consumed while stopping").textContent(), /Delivery unknown/);
  for (const title of ["Previous steer", "Uncertain steer"]) {
    assert.equal(await card(title).count(), 1);
    assert.equal(await card(title).locator(".planner-steer-state, .chat-message-queue-btn, .chat-message-edit-btn").count(), 0);
  }
  assert.equal(controls.length, 2, "no automatic resend");
  assert.deepEqual(errors, []);
});

for (const resume of ["success", "rejected"]) test(`Direct keeps a follow-up in place after composer Stop (resume: ${resume})`, { timeout: 30_000 }, async t => {
  const { current, page, open, interrupt, composer, event, stopped, controls, errors } = await stopFixture(t, { direct: true });
  const [writer] = current.executions;
  writer.output = JSON.stringify({ type: "message_end", message: { role: "assistant",
    content: [{ type: "text", text: "Partial answer before Stop.\n\n".repeat(40) }] } }) + "\n";
  writer.outputBytes = Buffer.byteLength(writer.output);
  if (resume === "success") await page.emulateMedia({ reducedMotion: "no-preference" });
  await open();
  await page.locator(".conversation-ready .chat-message-assistant").first().waitFor();
  await interrupt();
  await waitFor(() => controls.length === 1);
  assert.equal(controls[0].body.action, "stop");
  event("paused", { paused: true });
  event("stop_requested", {});
  stopped(writer);
  Object.assign(writer, { status: "paused", failureKind: "user_paused", completedAt: 2 });
  Object.assign(current.nodes.task, { status: "paused", canResume: true });
  const seen = event("failed", { node: "task", execution_id: writer.id, error: "Execution paused by user" }).sequence;
  Object.assign(current, runFixture(current.runId, seen, { direct: "resume", canResume: true, allow: ["resume"] }));
  await controls[0].reply(current);
  await page.locator(".workspace-details > .worked-indicator").waitFor();
  await composer.fill("Continue after Stop");
  await composer.press("Enter");
  await waitFor(() => controls.length === 2);
  const send = controls[1];
  assert.equal(send.body.action, "intervene");
  const bubble = page.locator(".planner-follow-up .chat-bubble-body", { hasText: send.body.instruction });
  const layout = () => bubble.evaluate(el => {
    const scroll = el.closest(".initial-query-scroll");
    return { bottom: Math.round(el.getBoundingClientRect().bottom), scrollTop: scroll.scrollTop,
      working: !!scroll.querySelector(".workspace-details[data-working]") };
  });
  const pending = await layout();
  assert.ok(pending.scrollTop > 0 && pending.working, "the long conversation is pinned and Working");
  const sent = event("invalidated", { target: "task", nodes: ["task"], human: true,
    request_id: send.body.requestId, instruction: send.body.instruction });
  Object.assign(current.nodes.task, { status: "dirty", revision: 2,
    pendingMessages: [{ sequence: sent.sequence, instruction: sent.instruction }] });
  await send.reply(current);
  await waitFor(() => controls.length === 3);
  assert.equal(controls[2].body.action, "resume_after_intervention");
  // The saved message is still paused. Hold the resume response across a paint.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.deepEqual(await layout(), pending, "saving must not collapse the pending reply or flash Worked");
  if (resume === "rejected") {
    await controls[2].route.fulfill({ status: 409, json: { error: "Recovery target changed" } });
    await page.getByRole("button", { name: "Retry resuming execution" }).waitFor();
    assert.equal((await layout()).working, false, "a refused resume must release the pending reply");
    assert.deepEqual(errors, []);
    return;
  }
  const resumed = event("paused", { paused: false });
  Object.assign(current, runFixture(current.runId, resumed.sequence, { active: true, live: true, direct: "none",
    workbench: { directStop: { directStartIndex: 1, directStartSequence: resumed.sequence } } }),
    { paused: false, phase: "running" });
  Object.assign(current.nodes.task, { pendingWork: "dispatch", canResume: false });
  await controls[2].reply(current);
  await page.getByRole("button", { name: "Click to interrupt execution" }).waitFor();
  assert.deepEqual(await layout(), pending, "resuming must not move the bubble");
  assert.deepEqual(errors, []);
});

test("Direct Stop uses the projected replacement slot while the previous execution drains", async t => {
  const { current, page, open, interrupt, event, controls, recoveries, errors } = await stopFixture(t, { direct: true });
  const [old] = current.executions;
  event("execution_stop_requested", { execution_ids: [old.id] });
  const edit = event("conversation_edited", { target: "task", nodes: ["task"], first_turn: true,
    instruction: "Edited opening", old_instruction: current.originalGoal, from_execution_id: old.id,
    from_event_sequence: 2, retained_steer_sequences: [] });
  current.originalGoal = current.graph.nodes[0].task = edit.instruction;
  current.supersededExecutionIds = [old.id];
  current.activityFacts.nodeRunning = false;
  Object.assign(current.nodes.task, { status: "dirty", revision: 2, pendingWork: "dispatch" });
  current.workbench.directStop = { directStartIndex: 1, directStartSequence: edit.sequence };
  await open();
  await page.locator(".chat-bubble-user").filter({ hasText: edit.instruction }).waitFor();
  await interrupt();
  await waitFor(() => controls.length === 1);
  const [{ body, reply }] = controls;
  assert.deepEqual([body.action, body.runId, body.directStartIndex, body.directStartSequence],
    ["stop", current.runId, 1, edit.sequence]);
  assert.ok(!body.node && !body.executionId);
  current.paused = current.stopRequested = true;
  current.phase = "paused";
  delete current.nodes.task.pendingWork;
  delete current.workbench.directStop;
  event("paused", { paused: true });
  event("stop_requested", {});
  await reply(current);
  await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).waitFor({ state: "hidden" });
  assert.deepEqual(recoveries, []);
  assert.deepEqual(errors, []);
});

test("Direct Stop rejection leaves the queue alone; a delayed receipt follows its Run with duplicate text and images", { timeout: 45_000 }, async t => {
  const { current, page, open, interrupt, composer, draft, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { direct: true });
  const [live] = current.executions;
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  steer(live, "Unconfirmed plain text");
  const first = steer(live, "Duplicate", "queued", crypto.randomUUID(), [image]);
  const second = steer(live, "Duplicate", "queued", crypto.randomUUID(), [image]);
  await open();
  await composer.fill("before");
  await interrupt();
  await waitFor(() => controls.length === 1);
  await controls[0].route.fulfill({ status: 409, json: { error: "Rejected Stop" } });
  await page.getByRole("alert").filter({ hasText: "Rejected Stop" }).waitFor();
  assert.equal(recoveries.length, 0);
  assert.equal(await composer.inputValue(), "before");
  const plain = page.locator(".queued-steer-message", { hasText: "Unconfirmed plain text" });
  assert.equal(await plain.count(), 1);
  assert.equal(await page.locator(".queued-steer-message", { hasText: "Duplicate" }).count(), 2);
  await interrupt();
  await waitFor(() => controls.length === 2);
  assert.deepEqual(controls.map(({ body }) => [body.action, body.node, body.executionId]),
    [["stop", undefined, live.id], ["stop", undefined, live.id]]);
  await controls[1].reply(stopped(live));
  await waitFor(() => recoveries.length === 1);
  assert.deepEqual([recoveries[0].body.node, recoveries[0].body.executionId], ["task", live.id]);
  await composer.fill("typed while waiting");
  await runCard(page, "other").click();
  await page.locator(".chat-messages-stream", { hasText: "Another Run" }).waitFor();
  await composer.fill("other draft");
  await recoveries[0].reply(withdraw(live, first, second));
  await page.waitForFunction(() => Object.entries(localStorage).some(([key, value]) =>
    key.endsWith("pi_n_composer_drafts:pause-steer-run") && value.includes("Duplicate")));
  assert.equal(await composer.inputValue(), "other draft");
  assert.equal(await page.locator(".run-item.chosen").getAttribute("data-run-id"), "other");
  await open();
  await draft("typed while waiting\n\nDuplicate\n\nDuplicate");
  assert.equal(await page.locator(".prompt-box-preview-img").count(), 2);
  assert.equal(await plain.count(), 1, "a queued request outside the withdrawal remains visible");
  assert.equal(await plain.locator(".planner-steer-state, .chat-message-queue-btn").count(), 0);
  await page.reload({ waitUntil: "networkidle" });
  await open();
  await plain.waitFor();
  assert.equal(recoveries.length, 1, "returning to historical Stop evidence must not initiate recovery");
  assert.deepEqual(errors, []);
});

test("Direct Stop returns one draft after a confirmed Stop loses its projection", { timeout: 30_000 }, async t => {
  const { current, open, interrupt, composer, draft, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { direct: true });
  const [worker] = current.executions;
  const queued = steer(worker, "Unread before Stop");
  await open();
  await composer.fill("new typing");
  await interrupt();
  await waitFor(() => controls.length === 1);
  // The command committed, but its response cannot be used as a projection.
  await controls[0].reply({ ...stopped(worker), phase: "invalid" });
  await waitFor(() => recoveries.length === 1);
  assert.equal(recoveries[0].body.executionId, worker.id);
  await recoveries[0].reply(withdraw(worker, queued));
  await draft("new typing\n\nUnread before Stop");
  assert.deepEqual(controls.map(c => c.body.action), ["stop"]);
  assert.deepEqual(errors, []);
});

test("Direct Stop returns one draft when recovery overtakes a detached send reply", { timeout: 30_000 }, async t => {
  const { current, page, open, interrupt, composer, draft, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { direct: true });
  const [worker] = current.executions;
  await open();
  const text = "Unread on return";
  await composer.fill(text);
  await composer.press("Enter");
  await waitFor(() => controls.length === 1);
  const [send] = controls;
  const queued = steer(worker, text, "queued", send.body.requestId);
  const sent = structuredClone(current);
  // The Run has accepted the send, but its HTTP reply is still held.
  await runCard(page, "other").click();
  await page.locator(".chat-messages-stream", { hasText: "Another Run" }).waitFor();
  await open();
  await page.locator(".queued-steer-message", { hasText: text }).waitFor();
  assert.equal(await composer.inputValue(), "", "reopening cannot resubmit the unacknowledged draft");
  await interrupt();
  await waitFor(() => controls.length === 2);
  await controls[1].reply(stopped(worker));
  await waitFor(() => recoveries.length === 1);
  await recoveries[0].reply(withdraw(worker, queued));
  await page.locator(".queued-steer-message", { hasText: text }).waitFor({ state: "detached" });
  await draft(text);
  const reply = page.waitForResponse(r => r.url().endsWith("/control"));
  await send.reply(sent);
  await (await reply).finished();
  await draft(text);
  assert.deepEqual(controls.map(c => c.body.action), ["steer", "stop"]);
  assert.deepEqual(errors, []);
});

test("a late Stop draft cannot cross a revision before the next Direct execution starts", async t => {
  const { current, page, open, interrupt, composer, event, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { direct: true });
  const [worker] = current.executions;
  const queued = steer(worker, "old pending input");
  await watchAttempts(page, current);
  await open();
  await interrupt();
  await waitFor(() => controls.length === 1);
  await controls[0].reply(stopped(worker));
  await waitFor(() => recoveries.length === 1);
  const late = structuredClone(withdraw(worker, queued));
  // Another view revises the task. No new execution exists to fence the reply.
  const replacement = event("invalidated", { nodes: ["task"], target: "task", human: true, instruction: "Revised task" });
  current.deliveryFacts.stoppedQueues = [];
  Object.assign(current.nodes.task, { revision: 2, status: "dirty",
    pendingMessages: [{ sequence: replacement.sequence, instruction: replacement.instruction }] });
  await page.getByText("Revised task", { exact: true }).waitFor();
  await composer.fill("keep new draft");
  const response = page.waitForResponse(r => r.url().endsWith("/composer_command"));
  await recoveries[0].reply(late);
  await (await response).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await composer.inputValue(), "keep new draft");
  assert.equal(recoveries.length, 1);
  assert.deepEqual(errors, []);
});

test("topology Pause confirms only workers with queue input and never writes into Planner", { timeout: 45_000 }, async t => {
  const { current, page, open, composer, draft, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { canPause: true, nodes: ["task", "merger", "empty"] });
  const [a, b, empty] = current.executions;
  const one = steer(a, "one"), two = steer(b, "two");
  await open();
  await composer.fill("Planner draft");
  await page.locator(".graph-execution-control").click();
  await waitFor(() => controls.length === 1);
  assert.equal(controls[0].body.action, "pause");
  assert.equal(recoveries.length, 0);
  await controls[0].reply(stopped(a, b, empty));
  await waitFor(() => recoveries.length === 2);
  assert.deepEqual(recoveries.map(r => r.body.node).sort(), ["merger", "task"]);
  assert.equal(new Set(recoveries.map(r => r.body.requestId)).size, 2);
  await page.locator('[data-node-id="task"]').click();
  await composer.fill("new task draft");
  await recoveries.find(r => r.body.executionId === b.id).reply(withdraw(b, two));
  await recoveries.find(r => r.body.executionId === a.id).reply(withdraw(a, one));
  await draft("new task draft\n\none");
  await page.locator('[data-node-id="merger"]').click();
  await draft("two");
  await page.locator(".back-to-query-btn").click();
  await draft("Planner draft");
  assert.equal(recoveries.length, 2);
  assert.deepEqual(errors, []);
});

test("Merger Stop uses its literal wire node and original attempt composer, not the selected worker", { timeout: 45_000 }, async t => {
  const { current, page, open, interrupt, composer, draft, steer, stopped, withdraw, controls, recoveries, errors } =
    await stopFixture(t, { nodes: ["task", "merge:task"], merger: "merge:task" });
  const [merger] = current.mergers;
  const queued = steer(merger, "merger only");
  steer(current.executions[1], "worker only");
  const card = page.locator('.task-node[data-card-id="merger:task"]');
  await open();
  await card.click();
  await composer.fill("original");
  await interrupt();
  await waitFor(() => controls.length === 1);
  const [stop] = controls;
  assert.deepEqual([stop.body.action, stop.body.node, stop.body.executionId], ["stop_merger", merger.node, merger.id]);
  await page.locator('[data-node-id="merge:task"]').click();
  await composer.fill("worker");
  await stop.reply(stopped(merger));
  await waitFor(() => recoveries.length === 1);
  assert.deepEqual([recoveries[0].body.node, recoveries[0].body.executionId], [merger.node, merger.id]);
  await recoveries[0].reply(withdraw(merger, queued));
  await card.click();
  await draft("original\n\nmerger only");
  await page.locator('[data-node-id="merge:task"]').click();
  await draft("worker");
  assert.equal(recoveries.length, 1);
  assert.deepEqual(errors, []);
});

test("a partially loaded transcript never rolls back a repeated consumed steer", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const firstId = "933d5d05-4039-41d6-9ae6-e4cb5713d831";
  const lastId = "a51ea1a8-95ac-4b1f-a822-143da6caeafc";
  const line = (role, text, piNRequestId) => JSON.stringify({ type: piNRequestId ? "message_start" : "message_end",
    piNRequestId, message: { role, content: [{ type: "text", text }] } }) + "\n";
  const output = line("assistant", "Opening answer") + line("user", "again", firstId) +
    // Keep the tail boundary between identical turns without laying out 750k unbroken glyphs.
    ["first", "second", "third"].map(index => JSON.stringify({ type: "message_end", padding: "x".repeat(250_000),
      message: { role: "assistant", content: [{ type: "text", text: `${index} ${"Line of history.\n\n".repeat(60)}` }] },
    }) + "\n").join("") +
    line("user", "again", lastId) + line("assistant", "Tail visible reply");
  const bytes = Buffer.from(output);
  const steerOffsets = {
    [firstId]: bytes.indexOf(line("user", "again", firstId)),
    [lastId]: bytes.indexOf(line("user", "again", lastId)),
  };
  const live = { id: "live-exec", node: "task", status: "running", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null, output: "", outputBytes: bytes.length };
  let current = { ...runFixture("tail-steer-run", 3, workerActivity), deliveryFacts: { rows: [{ submission: 2 }, { submission: 3 }], withdrawnSequences: [], stoppedQueues: [] }, config, planType: "graph", approved: true, paused: false, phase: "running",
    originalGoal: "Tail steer goal", graph: { nodes: [{ id: "task", task: "Tail steer task" }], edges: [] },
    nodes: { task: { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
    executions: [live], plan: null, base: "", feedbackCounts: {},
    events: [{ type: "started", sequence: 1, timestamp: 1, execution: live, message_sequences: [] },
      { type: "steered", sequence: 2, timestamp: 2, node: "task", execution_id: live.id, request_id: firstId, instruction: "again" },
      { type: "steered", sequence: 3, timestamp: 3, node: "task", execution_id: live.id, request_id: lastId, instruction: "again" }] };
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
      case "get_execution_output": {
        // The initial read is a tail page that starts after the first identical
        // user turn. Its ID remains indexed outside the visible page.
        const end = Math.min(body.endOffset ?? bytes.length, bytes.length);
        const next = body.tail ? Math.min(body.before ?? end, end) : Math.min(end, body.offset + (body.limit ?? 262144));
        const start = body.tail ? Math.max(0, next - (body.limit ?? 262144)) : body.offset;
        result = { runId: current.runId, executionId: live.id, content: bytes.subarray(start, next).toString(),
          startOffset: start, nextOffset: next, totalBytes: end, complete: next === end, status: current.executions[0].status,
          steerOffsets, steerOffsetsAuthoritative: true };
        break;
      }
      case "control":
        actions.push({ action: body.action, node: body.node });
        if (body.action === "stop") {
          current = { ...current, ...runFixture(current.runId, 4), paused: true, phase: "paused",
            nodes: { task: { ...current.nodes.task, status: "paused" } },
            executions: [{ ...live, status: "paused", completedAt: 5 }] };
        }
        result = current; break;
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await runCard(page, "tail-steer-run").click();
    await page.locator('[data-node-id="task"]').click();
    await page.getByText("Tail visible reply", { exact: true }).waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-execution-id="live-exec"] .chat-message-row.user', { hasText: "again" }).count(), 1,
      "the tail page renders the one consumed turn it loaded");
    const outside = page.locator('.chat-message-row.user.planner-follow-up', { hasText: "again" });
    assert.equal(await outside.count(), 1, "only the earlier request outside the window keeps its card");
    assert.equal(await outside.locator(".queued-steer-message").count(), 0, "a consumed turn is not queued");
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".pane-bottom-chat textarea").inputValue(), "",
      "a partially loaded transcript never returns a consumed steer to the composer");
    assert.deepEqual(actions, [{ action: "stop", node: "task" }]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("late node sends and edits cannot overwrite another workspace or its composer draft", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const base = { plan: null, events: [], paused: false, phase: "completed", base: "", feedbackCounts: {} };
  const snapshots = {
    a: { ...base, ...settledFixture("a", 2), config, planType: "serial", originalGoal: "Alpha original", graph: { nodes: [{ id: "task", task: "Alpha original" }], edges: [] },
      nodes: { task: { status: "completed", revision: 1, head: null, instruction: "", error: null } },
      executions: [{ id: "exec-a", node: "task", status: "completed", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: "", output: "", startedAt: 1, completedAt: 2 }] },
    b: { ...base, ...settledFixture("b", 1), approved: true, config: { ...config, repository: "/b" }, planType: "graph", originalGoal: "Beta original", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] },
  };
  const empty = homeFixture();
  const info = path => ({ path, name: path === "/a" ? "Alpha" : "Beta", branch: "main", head: "", clean: true });
  const bootstrap = { config, snapshot: empty, runs: ["a", "b"], conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo: info("/a"), dataPath: "/mock" };
  const sendGate = deferred(), editGate = deferred();
  let controls = 0, edits = 0, sendReplied = false, editReplied = false;
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  const errors = [];
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([
      { path: "/a", id: "/a", name: "Alpha", branch: "main", clean: true, lastOpened: 2 },
      { path: "/b", id: "/b", name: "Beta", branch: "main", clean: true, lastOpened: 1 },
    ]));
  });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = bootstrap; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, Object.values(snapshots)); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = snapshots[body.runId]; break;
      case "snapshot_if_changed": result = fixturePoll(body, snapshots[body.runId]); break;
      case "detect_repository": result = info(body.path || body.repository); break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "control":
        controls += 1;
        assert.equal(body.runId, "a");
        if (controls === 1) { await route.fulfill({ status: 400, json: { error: "Intervention rejected" } }); return; }
        await sendGate.promise;
        result = { ...snapshots.a, ...runFixture("a", 3, { active: true, live: true }), phase: "running" };
        sendReplied = true;
        break;
      case "edit_node":
        edits += 1;
        assert.equal(body.runId, "a");
        await editGate.promise;
        result = { ...snapshots.a, ...runFixture("a", 3, { active: true, live: true }), originalGoal: "Edited Alpha", graph: snapshots.a.graph, phase: "running" };
        editReplied = true;
        break;
      default:
        errors.push(`Unexpected API: ${command}`);
        await route.fulfill({ status: 400, json: { error: `Unexpected API: ${command}` } }); return;
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await runCard(page, "a").click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha original" }).waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("Retryable follow-up");
    await composer.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Intervention rejected" }).waitFor();
    assert.equal(await composer.inputValue(), "Retryable follow-up");
    assert.ok(!(await page.locator(".chat-messages-stream").innerText()).includes("Retryable follow-up"));
    await page.reload();
    await runCard(page, "a").click();
    assert.equal(await composer.inputValue(), "Retryable follow-up", "a rejected send remains a draft after reload");
    await composer.press("Enter");
    await waitFor(() => controls === 2);
    // Switching workspaces lands on home; the Beta conversation is opened explicitly.
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    await runCard(page, "b").click();
    await page.locator(".chat-messages-stream", { hasText: "Beta original" }).waitFor();
    await composer.fill("Beta draft");
    sendGate.resolve();
    await waitFor(() => sendReplied);
    await page.waitForTimeout(100);
    assert.equal(await composer.inputValue(), "Beta draft");
    assert.equal(await page.locator(".run-item.chosen").getAttribute("data-run-id"), "b");
    assert.ok(!(await page.locator(".chat-messages-stream").innerText()).includes("Alpha"));
    await page.locator(".project-workspace-item", { hasText: "Alpha" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    await runCard(page, "a").click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha original" }).waitFor();
    await page.locator(".chat-user-message-card-wrapper").first().hover();
    await page.locator(".chat-message-edit-btn").first().click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    await editor.fill("Edited Alpha");
    await editor.press("Enter");
    await waitFor(() => edits === 1);
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    await runCard(page, "b").click();
    await page.locator(".chat-messages-stream", { hasText: "Beta original" }).waitFor();
    await composer.fill("Beta next draft");
    editGate.resolve();
    await waitFor(() => editReplied);
    await page.waitForTimeout(100);
    assert.equal(await composer.inputValue(), "Beta next draft");
    assert.equal(await page.locator(".run-item.chosen").getAttribute("data-run-id"), "b");
    assert.ok(!(await page.locator(".chat-messages-stream").innerText()).includes("Edited Alpha"));
    assert.deepEqual(errors, []);
  } finally { sendGate.resolve(); editGate.resolve(); await context.close(); }
});

for (const scenario of ["publication", "node", "failed-handoff"]) {
  const handoff = scenario === "failed-handoff";
  const kind = handoff ? "publication" : scenario;
  test(`appending to a settled ${scenario} merger keeps its continuation output below the appended message`, { timeout: 45_000 }, async () => {
    const config = { repository: "/a", model: "mock/model", thinkingLevel: "low", maxParallel: 2, maxFeedback: 3, autoApprove: true };
    const output = text => `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
    const mergerNode = kind === "publication" ? "merger" : "merge:task";
    const cardSelector = kind === "publication" ? '.task-node[data-card-id="merger:publication"]' : '.task-node[data-card-id="merger:task"]';
    const initialStatus = "failed";
    const first = {
      id: `${kind}-merger-1`, node: mergerNode,
      mergerTarget: kind === "publication" ? { kind: "publication" } : { kind: "node", value: "task" },
      revision: 1, attempt: 1, sessionId: `${kind}-session`,
      worktree: "/a", before: "base", after: null,
      status: initialStatus, startedAt: 1, completedAt: 2, output: output("Initial merger output"),
    };
    const taskExec = {
      id: "task-exec-1", node: "task", revision: 1, attempt: 1, sessionId: "task-session",
      worktree: "/a", before: "base", after: "task-head", status: "completed", startedAt: 0, completedAt: 1, output: output("Task done"),
    };
    const empty = homeFixture();

    const graph = { nodes: [{ id: "task", task: "Do task" }], edges: [] };
    const workbench = { graphView: fixtureGraphView(graph, {
      publication: kind === "publication" ? { producers: ["task"], consumers: [], handoff } : undefined,
    }) };
    const mergerActivity = { active: true, live: true, activity: ["mergerRunning"], workbench };
    let current = {
      ...runFixture(`${kind}-merger-order-run`, 4, { workbench, turnOutcome: { status: "failed", sequence: 4 } }), config, planType: "graph",
      phase: kind === "publication" ? "publication_failed" : "needs_attention",
      approved: true, paused: handoff, base: "base",
      originalGoal: "Resolve conflicts", graph,
      nodes: { task: { status: kind === "publication" ? "completed" : "blocked", revision: 1, instruction: "", error: null } },
      executions: [taskExec],
      mergers: [first],
      events: [
        { type: "created", sequence: 1, timestamp: 1, goal: "Resolve conflicts", graph: { nodes: [{ id: "task", task: "Do task" }], edges: [] }, config },
        { type: "approved", sequence: 2, timestamp: 1, base: "base" },
        { type: "merger_started", sequence: 3, timestamp: 1, execution: first },
        { type: "merger_failed", sequence: 4, timestamp: 2, execution_id: first.id, error: "conflict", output_bytes: first.output.length },
      ],
      feedbackCounts: {},
      ...(kind === "publication" ? { publication: { status: "failed", target: "main" } } : {}),
    };
    const actions = [], errors = [];
    const continueGate = deferred();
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
        case "get_merger_prompt": result = { prompt: "Merge the completed work." }; break;
        case "operation_status": result = { state: "unknown" }; break;
        case "composer_command": {
          assert.equal(body.operation, "withdraw");
          const queued = current.events.findLast(event => event.type === "steered" && event.instruction === "Edited merger instruction");
          assert.ok(queued?.request_id);
          current = { ...current, ...runFixture(current.runId, current.eventCursor + 2, mergerActivity), events: [...current.events,
            { type: "node_steer_status", sequence: current.events.length + 1, timestamp: 13,
              execution_id: queued.execution_id, request_id: queued.request_id, status: "withdrawn" },
            { type: "steers_withdrawn", sequence: current.events.length + 2,
              timestamp: 13, execution_id: queued.execution_id, message_sequences: [queued.sequence] }] };
          assert.equal(body.executionId, queued.execution_id);
          result = { snapshot: current, executionId: queued.execution_id, messages: [{ text: queued.instruction }] };
          break;
        }
        case "provider_auth": result = catalog; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
        case "control": {
          actions.push({ action: body.action, executionId: body.executionId, node: body.node });
          const sequence = current.events.length + 1;
          if (handoff && body.action === "resume_after_intervention") {
            return route.fulfill({ status: 400, json: {
              error: "Publication has its own lifecycle; wait for it to finish or retry failed publication",
            } });
          }
          if (body.action === "continue_merger") {
            await continueGate.promise;
            const second = {
              id: `${kind}-merger-2`, node: mergerNode, mergerTarget: first.mergerTarget, revision: 1, attempt: 2, sessionId: first.sessionId,
              worktree: "/a", before: "head-1", after: null, status: "running", startedAt: 10, completedAt: null,
              output: output("Continuation merger output"),
            };
            current = {
              // Starting a repair leaves the failed publication paused until retry_publication.
              ...current, ...runFixture(current.runId, sequence + 1, mergerActivity), phase: handoff ? "publication_failed" : "running",
              mergers: [...current.mergers, second],
              events: [
                ...current.events,
                { type: "merger_started", sequence, timestamp: 10, execution: second },
                { type: "merger_continued", sequence: sequence + 1, timestamp: 11, node: mergerNode,
                  execution_id: second.id, instruction: body.instruction, previous_execution_id: first.id, request_id: body.requestId },
              ],
            };
            // A lost reply must not duplicate a durable opening.
            if (kind === "node") return route.abort("connectionreset");
          } else {
            assert.equal(body.action, "steer");
            assert.equal(body.executionId, `${kind}-merger-2`);
            assert.match(body.requestId ?? "", /^[0-9a-f-]{36}$/, "every live send, including an edited turn, supplies its own identity");
            const consumed = `${JSON.stringify({ type: "message_start", piNRequestId: body.requestId,
              message: { role: "user", content: [{ type: "text", text: body.instruction }] } })}\n`;
            current = {
              ...current, ...runFixture(current.runId, sequence + 1, mergerActivity),
              mergers: current.mergers.map(merger => merger.id === body.executionId && body.instruction === "Steer running continuation"
                ? { ...merger, output: merger.output + consumed } : merger),
              events: [...current.events, { type: "steered", sequence, timestamp: 12, node: mergerNode, execution_id: body.executionId,
                instruction: body.instruction, request_id: body.requestId },
                { type: "node_steer_status", sequence: sequence + 1, timestamp: 12, execution_id: body.executionId,
                  request_id: body.requestId, status: body.instruction === "Steer running continuation" ? "consumed" : "queued" }],
            };
          }
          result = current;
          break;
        }
        default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage(); page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(String(error)));
    const showInitialOutput = async () => {
      // A failed predecessor defaults to collapsed after a continuation starts.
      // This test inspects ordering, so explicitly open that retained history.
      const expand = page.locator('.session-label-toggle[aria-expanded="false"]').filter({ hasText: "#1" });
      if (await expand.count()) await expand.click();
      await page.getByText("Initial merger output", { exact: true }).waitFor();
    };
    const openMerger = async () => {
      await runCard(page, current.runId).click();
      await page.locator(cardSelector).click();
      await showInitialOutput();
    };
    const assertOrder = async (texts, message) => {
      const ordered = await page.evaluate(texts => {
        const nodes = texts.map(text => [...document.querySelectorAll(".chat-messages-stream *")]
          .find(el => el.childElementCount === 0 && el.textContent?.trim() === text));
        if (nodes.some(node => !node)) return { ok: false, found: nodes.map(n => !!n) };
        for (let i = 0; i < nodes.length - 1; i++) {
          if (!(nodes[i].compareDocumentPosition(nodes[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING)) {
            return { ok: false, failedAt: i };
          }
        }
        return { ok: true };
      }, texts);
      assert.ok(ordered.ok, `${message}: ${JSON.stringify(ordered)}`);
    };
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" });
      await openMerger();
      const composer = page.locator(".pane-bottom-chat textarea");
      await composer.fill("Follow-up merger instruction");
      await composer.press("Enter");
      // Optimistic turn must stay below the initial merger output before the RPC resolves.
      await page.getByText("Follow-up merger instruction", { exact: true }).waitFor();
      await showInitialOutput();
      await assertOrder(["Initial merger output", "Follow-up merger instruction"], "optimistic follow-up stays below initial merger output");

      continueGate.resolve();
      await page.getByText("Continuation merger output", { exact: true }).waitFor();
      await showInitialOutput();
      await assertOrder(
        ["Initial merger output", "Follow-up merger instruction", "Continuation merger output"],
        "continuation merger output renders below the appended follow-up message",
      );

      if (handoff) {
        assert.deepEqual(actions.map(item => item.action), ["continue_merger"]);
      }
      assert.equal(await page.getByText("Follow-up merger instruction", { exact: true }).count(), 1);
      assert.equal(await page.locator(".queued-steer-message").count(), 0);
      assert.equal(await page.getByRole("alert").count(), 0);

      // Steering the running continuation merger appends below its existing output.
      await composer.fill("Steer running continuation");
      await composer.press("Enter");
      await page.getByText("Steer running continuation", { exact: true }).waitFor();
      await assertOrder(
        ["Initial merger output", "Follow-up merger instruction", "Continuation merger output", "Steer running continuation"],
        "live steer on continuation merger sits below its output",
      );

      await waitFor(() => actions.length >= 2);
      assert.deepEqual(actions, [
        { action: "continue_merger", executionId: first.id, node: mergerNode },
        { action: "steer", executionId: `${kind}-merger-2`, node: mergerNode },
      ]);

      // Reloading preserves the exact turn order from durable events.
      await page.reload({ waitUntil: "networkidle" });
      await openMerger();
      await page.getByText("Continuation merger output", { exact: true }).waitFor();
      await page.getByText("Steer running continuation", { exact: true }).waitFor();
      await assertOrder(
        ["Initial merger output", "Follow-up merger instruction", "Continuation merger output", "Steer running continuation"],
        "reload preserves merger continuation and steer ordering",
      );
      // Editing a consumed turn of a live Merger sends a new steer. Its local
      // card must share that fresh ID so Alt+Q removes only the new turn.
      const consumedRow = page.locator(".chat-message-row.user", { hasText: "Steer running continuation" });
      await consumedRow.locator(".chat-bubble-user").hover();
      await consumedRow.locator(".chat-message-edit-btn").click();
      const editor = page.locator(".chat-bubble-edit-textarea");
      await editor.fill("Edited merger instruction");
      await editor.press("Enter");
      await editor.waitFor({ state: "hidden" });
      // While submitting, the editor previews the new text in the original row.
      // Wait for the receipt to restore that row before checking the new steer.
      await page.getByText("Steer running continuation", { exact: true }).waitFor();
      await page.getByText("Edited merger instruction", { exact: true }).waitFor();
      const sends = current.events.filter(event => event.type === "steered" && event.request_id);
      assert.equal(new Set(sends.map(event => event.request_id)).size, 2);
      await composer.press("Alt+q");
      await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea")?.value === "Edited merger instruction");
      assert.equal(await page.locator(".chat-bubble-user", { hasText: "Edited merger instruction" }).count(), 0);
      assert.equal(await page.locator(".chat-bubble-user", { hasText: "Steer running continuation" }).count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      continueGate.resolve();
      await context.close();
    }
  });
}
