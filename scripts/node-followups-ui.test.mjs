import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { ui } = registerFrontendAudit(import.meta.url);

test("node follow-ups keep records expanded and completed nodes continue instead of leaving notes", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const execution = attempt => ({ id: `record-${attempt}`, node: "task", status: "completed", revision: attempt, attempt,
    sessionId: "same-session", worktree: "/a", before: "", after: "", startedAt: attempt * 1000, completedAt: attempt * 1000 + 1,
    output: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `Agent response ${attempt}` }] } }) + "\n" });
  let current = { runId: "record-run", config, planType: "graph", approved: true, paused: false, phase: "completed",
    originalGoal: "Continue the node", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [execution(1)], plan: null, events: [], base: "", feedbackCounts: {} };
  const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] };
  const gates = [deferred(), deferred()], controls = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [current.runId], conversations: fixtureSummaries([current]), repositoryInfo: { path: "/a", name: "Alpha", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "history": case "snapshot": result = current; break;
      case "snapshot_if_changed": result = { version: "fixed", snapshot: null }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "control": {
        const index = controls.length;
        controls.push(body);
        assert.equal(body.action, "intervene", "a completed node resumes execution, not message_node record-only delivery");
        assert.equal(body.node, "task");
        assert.equal(body.runId, current.runId);
        await gates[index].promise;
        const next = execution(index + 2), sequence = current.events.length + 1;
        current = { ...current, nodes: { task: { ...current.nodes.task, revision: next.revision, instruction: body.instruction } },
          executions: [...current.executions, next], events: [...current.events,
            { type: "invalidated", sequence, timestamp: next.startedAt, target: "task", nodes: ["task"], human: true, instruction: body.instruction },
            { type: "started", sequence: sequence + 1, timestamp: next.startedAt, execution: next }] };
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
    await page.locator('[data-run-id="record-run"]').click();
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
    let current = { runId: "queue-run", config, planType, approved: true, paused: false, phase: publicationPhase ?? "completed",
      ...(publicationPhase ? { publication: { repository: "/a", heads: ["other-node-head"], status: publicationPhase, startedAt: 3 } } : {}),
      originalGoal: "Queue goal", graph: { nodes: [{ id: "task", task: "Queue task" }], edges: [] },
      nodes: { task: { status: first.status, revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
      executions: [first], plan: null,
      events: [{ type: "started", sequence: 1, timestamp: 1, execution: first, message_sequences: [] }],
      base: "", feedbackCounts: {} };
    const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] };
    const actions = [], errors = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await context.route("**/api/*", async route => {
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
            const event = { type: "invalidated", sequence, timestamp: sequence + 2, target: "task", nodes: ["task"], human: true, instruction: body.instruction };
            current = { ...current, phase: publicationPhase ?? "running", events: [...current.events, event],
              nodes: { task: { ...current.nodes.task, status: "dirty", pendingMessages: [...current.nodes.task.pendingMessages, { sequence, instruction: body.instruction }] } } };
          } else {
            assert.equal(body.action, "steer");
            assert.equal(body.executionId, "queue-batch");
            current = { ...current, events: [...current.events, { type: "steered", sequence, timestamp: sequence + 2,
              node: "task", execution_id: body.executionId, instruction: body.instruction }] };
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
      await page.locator('[data-run-id="queue-run"]').click();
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
      current = { ...current, executions: [...current.executions, batch],
        nodes: { task: { ...current.nodes.task, status: "running", pendingMessages: [] } },
        events: [...current.events, { type: "started", sequence: 4, timestamp: 10, execution: batch, message_sequences: [2, 3] }] };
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
    const output = (role, text) => JSON.stringify({ type: "message_end", message: { role, content: [{ type: "text", text }] } }) + "\n";
    const live = { id: "steer-live", node: "task", status: "running", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null,
      output: output("assistant", "Original agent response") + output("user", "Consumed steer") + output("assistant", "Earlier steer reply") +
        JSON.stringify({ type: "tool_execution_start", toolCallId: "retained-tool", toolName: "bash", args: { command: "echo retained" } }) + "\n" +
        JSON.stringify({ type: "tool_execution_end", toolCallId: "retained-tool", toolName: "bash", result: { content: [{ type: "text", text: "Retained tool output" }] } }) + "\n" };
    let current = { runId: "edit-steer-run", config, planType, approved: true, paused: false, phase: "running",
      originalGoal: "Original goal", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
      nodes: { task: { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
      executions: [live], plan: null, events: [{ type: "started", sequence: 1, timestamp: 1, execution: live, message_sequences: [] },
        { type: "steered", sequence: 2, timestamp: 2, node: "task", execution_id: live.id, instruction: "Consumed steer" }],
      base: "", feedbackCounts: {} };
    const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] };
    const gate = deferred(), editGate = deferred(), controls = [], edits = [], errors = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await context.route("**/api/*", async route => {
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
          current = { ...current, events: [...current.events, { type: "steered", sequence: 3, timestamp: 3,
            node: "task", execution_id: live.id, instruction: body.instruction }] };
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
          current = { ...current, supersededExecutionIds: current.executions.map(item => item.id),
            executions: [...current.executions.map(item => ({ ...item, status: "paused", completedAt: sequence, outputBytes: Buffer.byteLength(item.output) })), replacement],
            events: [...current.events,
              { type: "conversation_edited", sequence, timestamp: sequence, target: "task", nodes: ["task"], instruction: body.instruction,
                old_instruction: body.oldText, from_execution_id: live.id, from_event_sequence: 1, from_output_offset: body.userTurnOffset, first_turn: false },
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
      await page.locator('[data-run-id="edit-steer-run"]').click();
      if (planType === "graph") await page.locator('[data-node-id="task"]').click();
      await page.getByText("Original agent response", { exact: true }).waitFor();
    };
    try {
      await page.goto(ui.origin, { waitUntil: "networkidle" }); await open();
      const composer = page.locator(".pane-bottom-chat textarea");
      await composer.fill("Consumed steer"); await composer.press("Enter");
      await waitFor(() => controls.length === 1);
      await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea")?.value === "");
      assert.equal(current.events.length, 2, "the input clears without waiting for the backend acknowledgement");
      const pending = page.locator(".chat-message-row.user.planner-follow-up", { hasText: "Consumed steer" });
      await pending.waitFor();
      await page.waitForTimeout(100);
      assert.equal(await pending.count(), 1, "the earlier identical turn must not hide the new unread Steer");
      assert.equal(await pending.locator(".chat-message-edit-btn").count(), 0, "an unread steer cannot branch a nonexistent Pi turn");
      gate.resolve();
      await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat textarea")?.disabled);
      current = { ...current, executions: [{ ...live, output: live.output + output("user", "Consumed steer") + output("assistant", "Steer reply") }] };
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
      await editor.fill("Replacement steer"); await editor.press("Enter");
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
      assert.deepEqual(edits[1], { runId: current.runId, node: "task", executionId: live.id, oldText: "Consumed steer", instruction: "Replacement steer", userTurnOffset: Buffer.byteLength(live.output), compact: true, detail: "metadata" });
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

test("pausing a node returns an unread steer to the composer and removes its card", { timeout: 45_000 }, async () => {
  const gate = deferred();
  let steerReceived = false;
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const live = { id: "live-exec", node: "task", status: "running", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null, output: "" };
  let current = { runId: "pause-steer-run", config, planType: "graph", approved: true, paused: false, phase: "running",
    originalGoal: "Pause steer goal", graph: { nodes: [{ id: "task", task: "Pause steer task" }], edges: [] },
    nodes: { task: { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
    executions: [live], plan: null,
    events: [{ type: "started", sequence: 1, timestamp: 1, execution: live, message_sequences: [] },
      { type: "steered", sequence: 2, timestamp: 2, node: "task", execution_id: live.id, request_id: "prior", instruction: "Previous steer" },
      { type: "node_steer_status", sequence: 3, timestamp: 3, execution_id: live.id, request_id: "prior", status: "accepted" }],
    base: "", feedbackCounts: {} };
  const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] };
  const actions = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await context.route("**/api/*", async route => {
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
      case "get_execution_output": result = { runId: current.runId, executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, status: current.executions.find(item => item.id === body.executionId)?.status }; break;
      case "control": {
        if (body.action === "steer") {
          steerReceived = true;
          await gate.promise;
        }
        actions.push({ action: body.action, node: body.node });
        if (body.action === "steer") {
          const sequence = current.events.length + 1;
          current = { ...current, events: [...current.events, { type: "steered", sequence, timestamp: sequence + 2, node: "task", execution_id: body.executionId, instruction: body.instruction }] };
        } else if (body.action === "stop") {
          current = { ...current, paused: true, phase: "paused", events: [...current.events,
            { type: "execution_stop_requested", sequence: current.events.length + 1, timestamp: 7, execution_ids: [live.id] }],
            nodes: { task: { ...current.nodes.task, status: "paused" } },
            executions: current.executions.map(item => item.id === "live-exec" ? { ...item, status: "paused", completedAt: 5 } : item) };
        }
        result = current; break;
      }
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="pause-steer-run"]').click();
    await page.locator('[data-node-id="task"]').click();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("Unread steer instruction");
    await composer.press("Enter");
    await page.locator('.chat-message-row.user', { hasText: "Unread steer instruction" }).waitFor();
    await waitFor(() => steerReceived);
    assert.deepEqual(actions, [], "the optimistic card is visible before acknowledgement");
    // The pending send now uses a disabled progress affordance, rather than
    // repainting the same button as Stop before the request settles. It still
    // must not allow an interrupt to race the unacknowledged Steer.
    const sending = page.getByRole("button", { name: "Sending…", exact: true });
    assert.equal(await sending.isDisabled(), true, "the send must settle before interruption");
    assert.equal(await sending.getAttribute("aria-busy"), "true");
    assert.equal(await page.getByRole("button", { name: "Click to interrupt execution" }).count(), 0);
    await sending.evaluate(element => element.click());
    assert.deepEqual(actions, []);
    gate.resolve();
    await waitFor(() => actions.length === 1);
    assert.deepEqual(actions, [{ action: "steer", node: "task" }]);
    await page.getByRole("button", { name: "Click to interrupt execution", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea")?.value === "Unread steer instruction");
    assert.equal(await page.locator('.chat-message-row.user', { hasText: "Unread steer instruction" }).count(), 0,
      "the unread steer card is removed");
    const prior = page.locator('.chat-message-row.user', { hasText: "Previous steer" });
    assert.match(await prior.textContent({ timeout: 2000 }), /Delivery unknown/,
      "an accepted steer without consumption evidence stays visible after the execution stops");
    assert.deepEqual(actions, [{ action: "steer", node: "task" }, { action: "stop", node: "task" }]);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a partially loaded transcript never rolls back a repeated consumed steer", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const line = (role, text) => JSON.stringify({ type: "message_end", message: { role, content: [{ type: "text", text }] } }) + "\n";
  const output = line("assistant", "Opening answer") + line("user", "again") +
    // Keep the tail boundary between identical turns without laying out 750k unbroken glyphs.
    ["first", "second", "third"].map(index => JSON.stringify({ type: "message_end", padding: "x".repeat(250_000),
      message: { role: "assistant", content: [{ type: "text", text: `${index} ${"Line of history.\n\n".repeat(60)}` }] },
    }) + "\n").join("") +
    line("user", "again") + line("assistant", "Tail visible reply");
  const bytes = Buffer.from(output);
  const live = { id: "live-exec", node: "task", status: "running", revision: 1, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: null, startedAt: 1, completedAt: null, output: "", outputBytes: bytes.length };
  let current = { runId: "tail-steer-run", config, planType: "graph", approved: true, paused: false, phase: "running",
    originalGoal: "Tail steer goal", graph: { nodes: [{ id: "task", task: "Tail steer task" }], edges: [] },
    nodes: { task: { status: "running", revision: 1, head: "", instruction: "", error: null, pendingMessages: [] } },
    executions: [live], plan: null, base: "", feedbackCounts: {},
    events: [{ type: "started", sequence: 1, timestamp: 1, execution: live, message_sequences: [] },
      { type: "steered", sequence: 2, timestamp: 2, node: "task", execution_id: live.id, instruction: "again" },
      { type: "steered", sequence: 3, timestamp: 3, node: "task", execution_id: live.id, instruction: "again" }] };
  const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], events: [] };
  const actions = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await context.route("**/api/*", async route => {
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
        // user turn, so the window cannot prove it was consumed.
        const end = Math.min(body.endOffset ?? bytes.length, bytes.length);
        const next = body.tail ? Math.min(body.before ?? end, end) : Math.min(end, body.offset + (body.limit ?? 262144));
        const start = body.tail ? Math.max(0, next - (body.limit ?? 262144)) : body.offset;
        result = { runId: current.runId, executionId: live.id, content: bytes.subarray(start, next).toString(),
          startOffset: start, nextOffset: next, totalBytes: end, complete: next === end, status: current.executions[0].status };
        break;
      }
      case "control":
        actions.push({ action: body.action, node: body.node });
        if (body.action === "stop") {
          current = { ...current, paused: true, phase: "paused",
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
    await page.locator('[data-run-id="tail-steer-run"]').click();
    await page.locator('[data-node-id="task"]').click();
    await page.getByText("Tail visible reply", { exact: true }).waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-execution-id="live-exec"] .chat-message-row.user', { hasText: "again" }).count(), 1,
      "the tail page renders the one consumed turn it loaded");
    assert.equal(await page.locator('.chat-message-row.user.planner-follow-up', { hasText: "again" }).count(), 0,
      "a repeated turn already inline does not grow a duplicate card");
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
  const base = { plan: null, events: [], approved: true, paused: false, phase: "completed", base: "", feedbackCounts: {} };
  const snapshots = {
    a: { ...base, runId: "a", config, planType: "serial", originalGoal: "Alpha original", graph: { nodes: [{ id: "task", task: "Alpha original" }], edges: [] },
      nodes: { task: { status: "completed", revision: 0, head: null, instruction: "", error: null } },
      executions: [{ id: "exec-a", node: "task", status: "completed", revision: 0, attempt: 1, sessionId: "s", worktree: "/a", before: "", after: "", output: "", startedAt: 1, completedAt: 2 }] },
    b: { ...base, runId: "b", config: { ...config, repository: "/b" }, planType: "graph", originalGoal: "Beta original", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] },
  };
  const empty = { ...snapshots.b, runId: "", originalGoal: "", graph: { nodes: [], edges: [] }, approved: false, phase: "draft", config: null };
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
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = bootstrap; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "get_execution_output": result = fixtureExecutionPage(body, Object.values(snapshots)); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = snapshots[body.runId]; break;
      case "snapshot_if_changed": result = { version: "fixed", snapshot: null }; break;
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
        result = { ...snapshots.a, phase: "running" };
        sendReplied = true;
        break;
      case "edit_node":
        edits += 1;
        assert.equal(body.runId, "a");
        await editGate.promise;
        result = { ...snapshots.a, originalGoal: "Edited Alpha", graph: snapshots.a.graph, phase: "running" };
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
    await page.locator('[data-run-id="a"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha original" }).waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("Retryable follow-up");
    await composer.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Intervention rejected" }).waitFor();
    assert.equal(await composer.inputValue(), "Retryable follow-up");
    assert.ok(!(await page.locator(".chat-messages-stream").innerText()).includes("Retryable follow-up"));
    await page.reload();
    await page.locator('[data-run-id="a"]').click();
    assert.equal(await composer.inputValue(), "Retryable follow-up", "a rejected send remains a draft after reload");
    await composer.press("Enter");
    await waitFor(() => controls === 2);
    // Switching workspaces lands on home; the Beta conversation is opened explicitly.
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    await page.locator('[data-run-id="b"]').click();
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
    await page.locator('[data-run-id="a"]').click();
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
    await page.locator('[data-run-id="b"]').click();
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

for (const kind of ["publication", "node"]) {
  test(`appending to a settled ${kind} merger keeps its continuation output below the appended message`, { timeout: 45_000 }, async () => {
    const config = { repository: "/a", model: "mock/model", thinkingLevel: "low", maxParallel: 2, maxFeedback: 3, autoApprove: true };
    const output = text => `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
    const mergerNode = kind === "publication" ? "merger" : "merge:task";
    const cardSelector = kind === "publication" ? '.task-node[data-card-id="merger:publication"]' : '.task-node[data-card-id="merger:task"]';
    const initialStatus = "failed";
    const first = {
      id: `${kind}-merger-1`, node: mergerNode, revision: 1, attempt: 1, sessionId: `${kind}-session`,
      worktree: "/a", before: "base", after: null,
      status: initialStatus, startedAt: 1, completedAt: 2, output: output("Initial merger output"),
    };
    const taskExec = {
      id: "task-exec-1", node: "task", revision: 1, attempt: 1, sessionId: "task-session",
      worktree: "/a", before: "base", after: "task-head", status: "completed", startedAt: 0, completedAt: 1, output: output("Task done"),
    };
    const empty = {
      runId: "", config, planType: "graph", phase: "idle", approved: false, paused: false, base: "",
      originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], mergers: [], events: [], feedbackCounts: {},
    };
    let current = {
      runId: `${kind}-merger-order-run`, config, planType: "graph",
      phase: kind === "publication" ? "publication_failed" : "needs_attention",
      approved: true, paused: false, base: "base",
      originalGoal: "Resolve conflicts", graph: { nodes: [{ id: "task", task: "Do task" }], edges: [] },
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
    await context.route("**/api/*", async route => {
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
        case "composer_command": {
          assert.equal(body.operation, "withdraw");
          const queued = current.events.findLast(event => event.type === "steered" && event.instruction === "Edited merger instruction");
          assert.ok(queued?.request_id);
          current = { ...current, events: [...current.events, { type: "steers_withdrawn", sequence: current.events.length + 1,
            timestamp: 13, execution_id: queued.execution_id, message_sequences: [queued.sequence] }] };
          result = { snapshot: current, messages: [{ text: queued.instruction }] };
          break;
        }
        case "provider_auth": result = catalog; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "get_execution_output": result = fixtureExecutionPage(body, [current]); break;
        case "control": {
          actions.push({ action: body.action, executionId: body.executionId, node: body.node });
          const sequence = current.events.length + 1;
          if (body.action === "continue_merger") {
            await continueGate.promise;
            const second = {
              id: `${kind}-merger-2`, node: mergerNode, revision: 1, attempt: 2, sessionId: first.sessionId,
              worktree: "/a", before: "head-1", after: null, status: "running", startedAt: 10, completedAt: null,
              output: output("Continuation merger output"),
            };
            current = {
              ...current, phase: "running",
              mergers: [...current.mergers, second],
              events: [
                ...current.events,
                { type: "merger_started", sequence, timestamp: 10, execution: second },
                { type: "steered", sequence: sequence + 1, timestamp: 11, node: mergerNode, execution_id: second.id, instruction: body.instruction },
              ],
            };
          } else {
            assert.equal(body.action, "steer");
            assert.equal(body.executionId, `${kind}-merger-2`);
            assert.match(body.requestId ?? "", /^[0-9a-f-]{36}$/, "every live send, including an edited turn, supplies its own identity");
            const consumed = `${JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: body.instruction }] } })}\n`;
            current = {
              ...current,
              mergers: current.mergers.map(merger => merger.id === body.executionId && body.instruction === "Steer running continuation"
                ? { ...merger, output: merger.output + consumed } : merger),
              events: [...current.events, { type: "steered", sequence, timestamp: 12, node: mergerNode, execution_id: body.executionId,
                instruction: body.instruction, request_id: body.requestId }],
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
      await page.locator(`[data-run-id="${current.runId}"]`).click();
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
      // version card must share that fresh ID so Alt+Q removes only the new turn.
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
