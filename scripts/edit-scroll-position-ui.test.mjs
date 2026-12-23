import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { ui } = registerFrontendAudit(import.meta.url);

const tall = (label, n) => Array.from({ length: n }, (_, i) => `${label} line ${i} — some longer text to wrap and fill vertical space in the transcript.`).join("\n");

// Editing a sent follow-up swaps the node's execution. The outgoing transcript
// unmounts before the replacement loads, briefly collapsing the content and
// clamping scrollTop. A reader who is scrolled up must land back at the same
// position once the replacement is ready, not parked lower down the page.
test("editing a sent follow-up keeps the reader's scroll position across the execution swap", { timeout: 60_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const output = text => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const exec = (id, attempt, text, status = "completed") => ({ id, node: "task", status, revision: attempt, attempt,
    sessionId: "s", worktree: "/a", before: "", after: "", startedAt: attempt * 1000, completedAt: status === "completed" ? attempt * 1000 + 1 : null,
    output: output(text) });
  let current = { runId: "edit-scroll-run", config, planType: "graph", approved: true, paused: false, phase: "completed",
    originalGoal: "Original goal", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null, pendingMessages: [] } },
    executions: [exec("e1", 1, tall("Response one", 40))], plan: null,
    events: [
      { type: "started", sequence: 1, timestamp: 1, execution: { id: "e1", node: "task" }, message_sequences: [] },
      { type: "invalidated", sequence: 2, timestamp: 2, target: "task", instruction: "Original goal", human: true },
    ], base: "", feedbackCounts: {} };
  const empty = { ...current, runId: "", config: null, approved: false, phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [] };
  const sendGate = deferred(), editGate = deferred(), errors = [];
  let controls = 0, followUpSeq = 0;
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
      case "snapshot_if_changed": result = { version: JSON.stringify(current), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "control": {
        controls++;
        await sendGate.promise;
        followUpSeq = current.events.length + 1;
        const next = exec("e2", 2, tall("Response two", 30));
        current = { ...current, nodes: { task: { ...current.nodes.task, revision: 2, instruction: body.instruction } },
          executions: [...current.executions, next], events: [...current.events,
            { type: "invalidated", sequence: followUpSeq, timestamp: 3, target: "task", nodes: ["task"], human: true, request_id: body.requestId, instruction: body.instruction },
            { type: "started", sequence: followUpSeq + 1, timestamp: 3, execution: next, message_sequences: [followUpSeq] }] };
        result = current; break;
      }
      case "edit_node": {
        await editGate.promise;
        const seq = current.events.length + 1;
        const replacement = exec("e3", 3, tall("Edited response", 30), "running");
        current = { ...current, supersededExecutionIds: ["e2"],
          executions: [...current.executions.map(e => e.id === "e2" ? { ...e, status: "paused", completedAt: seq } : e), replacement],
          events: [...current.events,
            { type: "conversation_edited", sequence: seq, timestamp: seq, target: "task", nodes: ["task"], instruction: body.instruction,
              old_instruction: body.oldText, from_execution_id: "e2", from_event_sequence: followUpSeq, first_turn: false },
            { type: "started", sequence: seq + 1, timestamp: seq + 1, execution: replacement, message_sequences: [] }] };
        result = current; break;
      }
      default: errors.push(`Unexpected API: ${command}`); return route.fulfill({ status: 400, json: { error: command } });
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(15_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(ui.origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="edit-scroll-run"]').click();
    await page.locator('[data-node-id="task"]').click();
    await page.getByText("Response one line 0", { exact: false }).first().waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.click(); await composer.fill("Follow-up to edit"); await composer.press("Enter");
    await waitFor(() => controls === 1);
    sendGate.resolve();
    await page.getByText("Response two line 0", { exact: false }).first().waitFor();
    await page.waitForTimeout(400);

    // Read away from the bottom: an upward gesture pauses following, then the
    // follow-up bubble is centered in the viewport.
    await page.mouse.move(640, 450);
    await page.mouse.wheel(0, -6000);
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".chat-message-row.user")];
      rows.find(r => r.textContent.includes("Follow-up to edit")).scrollIntoView({ block: "center" });
    });
    await page.waitForTimeout(300);

    const position = () => page.evaluate(() => {
      const scroller = document.querySelector(".initial-query-scroll");
      const rows = [...document.querySelectorAll(".chat-message-row.user")];
      const bubble = rows.find(r => /Follow-up to edit|Edited follow-up/.test(r.textContent));
      return { scrollTop: Math.round(scroller.scrollTop), bubbleTop: Math.round(bubble.getBoundingClientRect().top) };
    });
    const before = await position();
    assert.ok(before.scrollTop > 0, "the reader is scrolled away from the top");

    const bubble = page.locator(".chat-message-row.user", { hasText: "Follow-up to edit" });
    await bubble.locator(".chat-user-message-card-wrapper").hover();
    await bubble.locator(".chat-message-edit-btn").click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    await editor.fill("Edited follow-up");
    await editor.press("Enter");
    await page.getByText("Edited follow-up", { exact: true }).waitFor();
    editGate.resolve();
    await page.getByText("Edited response line 0", { exact: false }).first().waitFor();
    await page.waitForTimeout(500);

    const after = await position();
    assert.equal(after.scrollTop, before.scrollTop, "the edit must not clamp the reader's scroll position");
    assert.equal(after.bubbleTop, before.bubbleTop, "the edited bubble stays at the same viewport position");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
