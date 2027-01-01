import { homeFixture, runFixture } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { ui } = registerFrontendAudit(import.meta.url);

const tall = (label, n) => Array.from({ length: n }, (_, i) => `${label} line ${i} — some longer text to wrap and fill vertical space in the transcript.`).join("\n");

for (const planType of ["serial", "graph"]) {
  test(`${planType}: an accepted edit follows the session bar above the composer, not the edited bubble`, { timeout: 60_000 },
    () => checkEditScroll({ planType }));
  test(`${planType}: shortening history past the reader keeps the session bar above the composer without sliding down`, { timeout: 60_000 },
    () => checkEditScroll({ planType, pastNewBottom: true }));
  test(`${planType}: editing at the bottom keeps Working and session details pinned when the reply shrinks`, { timeout: 60_000 },
    () => checkEditScroll({ planType, pinned: true }));
}
test("reduced motion follows an accepted edit without animating", { timeout: 60_000 },
  () => checkEditScroll({ planType: "serial", reduceMotion: true }));
test("opening a message editor pins the branch independently from its Save and recovery click", { timeout: 60_000 },
  () => checkEditScroll({ planType: "graph", ownership: true }));
test("scrolling while an edit is pending preserves the new reading position across the execution swap", { timeout: 60_000 },
  () => checkEditScroll({ planType: "graph", readWhilePending: true }));
test("scrolling during an edit's image conversion also cancels following its receipt", { timeout: 60_000 },
  () => checkEditScroll({ planType: "graph", readWhilePending: true, withImage: true }));

test("scrolling during a new send's image conversion keeps the same reading position", { timeout: 60_000 },
  () => checkEditScroll({ planType: "graph", newSend: true }));

async function pasteAndHold(editor) {
  await editor.evaluate(element => {
    const data = atob("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==");
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(data, c => c.charCodeAt(0))], "edit.gif", { type: "image/gif" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      if (file.name !== "edit.gif") return read.call(this, file);
      FileReader.prototype.readAsDataURL = read;
      window.finishConversion = () => read.call(this, file);
    };
  });
}

async function readEarlier(page) {
  await page.locator(".initial-query-scroll").evaluate(el => new Promise(resolve => {
    el.addEventListener("scroll", () => resolve(), { once: true });
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
    el.scrollTop -= 80;
  }));
}

async function checkEditScroll({ planType, pastNewBottom = false, pinned = false, readWhilePending = false, withImage = false, newSend = false, ownership = false, reduceMotion = false }) {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 1, maxFeedback: 0, autoApprove: false };
  const output = text => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const exec = (id, attempt, text, status = "completed") => ({ id, node: "task", status, revision: attempt, attempt,
    sessionId: "s", worktree: "/a", before: "", after: "", startedAt: attempt * 1000, completedAt: status === "completed" ? attempt * 1000 + 1 : null,
    output: output(text) });
  let current = { ...runFixture("edit-scroll-run", 2), config, planType, ...(planType === "graph" && { approved: true }), paused: false, phase: "completed",
    originalGoal: "Original goal", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    nodes: { task: { status: "completed", revision: 1, instruction: "", error: null, pendingMessages: [] } },
    executions: [exec("e1", 1, tall("Response one", 40))], plan: null,
    events: planType === "serial" ? [
      { type: "direct_opened", sequence: 1, timestamp: 1 },
      { type: "started", sequence: 2, timestamp: 2, execution: { id: "e1", node: "task" }, message_sequences: [] },
    ] : [
      { type: "started", sequence: 1, timestamp: 1, execution: { id: "e1", node: "task" }, message_sequences: [] },
      { type: "invalidated", sequence: 2, timestamp: 2, target: "task", instruction: "Original goal", human: true },
    ], base: "", feedbackCounts: {} };
  const empty = homeFixture();
  const sendGate = deferred(), editGate = deferred(), errors = [];
  let controls = 0, followUpSeq = 0, branchSequence, recoverySequence;
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US",
    reducedMotion: reduceMotion || readWhilePending || ownership || newSend ? "reduce" : "no-preference" });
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
      case "snapshot_if_changed": result = { version: JSON.stringify(current), snapshot: current }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = catalog; break;
      case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
      case "control": {
        if (body.action === "resume_after_intervention") {
          assert.equal(recoverySequence, undefined, "only one resume may follow the accepted edit");
          recoverySequence = body.recoverySequence;
          const sequence = current.eventCursor + 1;
          const replacement = exec("e3", 3, tall("Edited response", 2), "running");
          result = current = { ...current, ...runFixture(current.runId, sequence, {
            live: true, active: true, activity: ["executionRunning", "nodeRunning"],
          }), phase: "running", paused: false, nodes: { task: { ...current.nodes.task, status: "running" } },
            executions: [...current.executions, replacement], events: [...current.events,
              { type: "started", sequence, timestamp: sequence, execution: replacement, message_sequences: [] }] };
          break;
        }
        controls++;
        await sendGate.promise;
        followUpSeq = current.eventCursor + 1;
        const next = exec("e2", 2, tall("Response two", pinned ? 5 : 30));
        current = { ...current, ...runFixture(current.runId, followUpSeq + 1), nodes: { task: { ...current.nodes.task, revision: 2, instruction: body.instruction } },
          executions: [...current.executions, next], events: [...current.events,
            { type: "invalidated", sequence: followUpSeq, timestamp: 3, target: "task", nodes: ["task"], human: true, request_id: body.requestId, instruction: body.instruction, images: body.images },
            { type: "started", sequence: followUpSeq + 1, timestamp: 3, execution: next, message_sequences: [followUpSeq] }] };
        result = current; break;
      }
      case "edit_node": {
        branchSequence = body.branchSequence;
        await editGate.promise;
        const seq = current.eventCursor + 1;
        // Saving a branch while paused commits the edit, not a Started event.
        // Only the explicitly permitted resume below may start its replacement.
        if (ownership) {
          result = current = { ...current, ...runFixture(current.runId, seq, { canResume: true, allow: ["resume"] }),
            supersededExecutionIds: ["e2"], events: [...current.events, {
              type: "conversation_edited", retained_steer_sequences: [], sequence: seq, timestamp: seq, target: "task", nodes: ["task"],
              instruction: body.instruction, old_instruction: body.oldText, from_execution_id: "e2",
              from_event_sequence: followUpSeq, first_turn: false,
            }] };
          break;
        }
        const replacement = exec("e3", 3, tall("Edited response", readWhilePending ? 30 : 2), "running");
        current = { ...current, ...runFixture(current.runId, seq + 1, { active: true, live: true, activity: ["executionRunning"] }), supersededExecutionIds: ["e2"],
          executions: [...current.executions.map(e => e.id === "e2" ? { ...e, status: "paused", completedAt: seq } : e), replacement],
          events: [...current.events,
            { type: "conversation_edited", retained_steer_sequences: [], sequence: seq, timestamp: seq, target: "task", nodes: ["task"], instruction: body.instruction,
              old_instruction: body.oldText, images: body.images, from_execution_id: "e2", from_event_sequence: followUpSeq, first_turn: false },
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
    if (planType === "graph") await page.locator('[data-node-id="task"]').click();
    await page.getByText("Response one line 0", { exact: false }).first().waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.click(); await composer.fill("Follow-up to edit");
    if (newSend) await pasteAndHold(composer);
    await composer.press("Enter");
    const scroller = page.locator(".initial-query-scroll");
    let reading;
    if (newSend) {
      await page.waitForFunction(() => !!window.finishConversion);
      await readEarlier(page);
      reading = await scroller.evaluate(el => el.scrollTop);
      await page.evaluate(() => window.finishConversion());
    }
    await waitFor(() => controls === 1);
    sendGate.resolve();
    await page.getByText("Response two line 0", { exact: false }).first().waitFor();
    await page.waitForTimeout(400);

    if (newSend) {
      assert.equal(await scroller.evaluate(el => el.scrollTop), reading);
      assert.equal(current.events.at(-2).images.length, 1);
      assert.deepEqual(errors, []);
      return;
    }
    const sessionGap = () => page.evaluate(() =>
      document.querySelector(".pane-bottom-chat").getBoundingClientRect().top -
      document.querySelector(".workspace-details-summary").getBoundingClientRect().bottom);
    const sentGap = await sessionGap();
    assert.ok(sentGap > 0, "the session bar is above the composer after a normal send");

    if (!pinned) {
      // Put the edited row near the top to make the old offset unreachable,
      // or near the composer to leave a real distance to scroll forward.
      await page.mouse.move(640, 450);
      await page.mouse.wheel(0, -6000);
      await page.waitForTimeout(250);
      await page.evaluate(offset => {
        const rows = [...document.querySelectorAll(".chat-message-row.user")];
        rows.find(r => r.textContent.includes("Follow-up to edit")).scrollIntoView({ block: "center" });
        document.querySelector(".initial-query-scroll").scrollTop -= offset;
      }, pastNewBottom ? -250 : planType === "serial" ? 220 : 160);
      await page.waitForTimeout(300);
    }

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
    if (pinned) {
      // WKWebView can lay out the bubble between DOM removals and insertions
      // in one React commit. Force the same bottom clamp in Chromium.
      await bubble.evaluate(row => {
        const message = row.querySelector(".chat-bubble-user");
        const scroll = row.closest(".initial-query-scroll");
        message.removeChild = function (child) {
          const removed = Node.prototype.removeChild.call(this, child);
          void scroll.scrollHeight;
          return removed;
        };
      });
    }
    await bubble.locator(".chat-message-edit-btn").click();
    const editor = page.locator(".chat-bubble-edit-textarea");
    if (pinned) {
      await editor.waitFor();
      assert.deepEqual(await position(), before, "opening the editor must not shift the bottom message");
      assert.equal(await sessionGap(), sentGap);
    }
    await editor.fill("Edited follow-up");
    if (ownership) {
      const opened = current.eventCursor;
      current = { ...current, ...runFixture(current.runId, opened + 1, { canResume: true, allow: ["resume"] }), paused: true, phase: "paused",
        nodes: { task: { ...current.nodes.task, status: "paused" } },
        events: [...current.events, { type: "paused", paused: true, sequence: opened + 1, timestamp: 5 }] };
      await page.locator('[data-node-id="task"] .status', { hasText: "Paused" }).waitFor();
      await editor.press("Enter");
      editGate.resolve();
      await waitFor(() => recoverySequence !== undefined);
      assert.equal(branchSequence, opened);
      assert.equal(recoverySequence, opened + 1);
      await page.getByText("Edited response line 0", { exact: false }).first().waitFor();
      assert.deepEqual(errors, []);
      return;
    }
    if (withImage) await pasteAndHold(editor);
    await editor.press("Enter");
    await page.getByText("Edited follow-up", { exact: true }).waitFor();
    if (withImage) await page.waitForFunction(() => !!window.finishConversion);
    else assert.deepEqual(await position(), before, "the pending preview must not jump to the old reply's footer");
    const preview = await position();
    if (readWhilePending) await readEarlier(page);
    const pending = await position();
    if (readWhilePending) assert.ok(pending.scrollTop < preview.scrollTop);
    if (withImage) await page.evaluate(() => window.finishConversion());
    // The receipt can replace the preview with a new row. A final screenshot
    // would miss a second entrance animation on that row.
    await scroller.evaluate(el => {
      window.editScroll = [];
      window.footerTops = [];
      const sample = () => {
        if (el.dataset.transcriptScrollMode === "latest") window.editScroll.push(el.scrollTop);
        window.footerTops.push(el.querySelector(".workspace-details-summary").getBoundingClientRect().top);
        const bubble = [...el.querySelectorAll(".chat-bubble-user")]
          .find(el => el.textContent === "Edited follow-up");
        const body = bubble?.closest(".chat-bubble-body");
        window.editOpacity = body ? Number(getComputedStyle(body).opacity) : 0;
        if (window.editOpacity === 1) window.editFrame = requestAnimationFrame(sample);
      };
      sample();
    });
    editGate.resolve();
    await page.getByText("Edited response line 0", { exact: false }).first().waitFor();
    await page.waitForTimeout(500);
    const { opacity, samples, end, tops } = await scroller.evaluate(el => {
      cancelAnimationFrame(window.editFrame);
      return { opacity: window.editOpacity, samples: window.editScroll, end: el.scrollTop, tops: window.footerTops };
    });
    assert.equal(opacity, 1, "the edited bubble stays visible through acceptance");
    if (pinned) {
      assert.ok(end < preview.scrollTop, "the replacement shortened the transcript");
      const drift = Math.max(...tops) - Math.min(...tops);
      assert.ok(tops.length > 1 && drift <= 1, `footer moved by ${drift}px during the edit`);
    } else if (pastNewBottom) {
      assert.ok(end < preview.scrollTop, "the preview offset is beyond the new bottom");
      assert.deepEqual(samples, [], "a shorter branch must not animate back from an artificial offset");
      assert.ok(tops.length > 1 && Math.min(...tops) >= tops.at(-1) - 1, "the session bar must not slide down through empty space");
    } else if (readWhilePending || reduceMotion) {
      assert.deepEqual(samples, [], "a reader gesture or reduced motion prevents animated follow");
    } else {
      const start = preview.scrollTop;
      assert.ok(Math.abs(samples[0] - start) <= 1, "no jump before the first animation frame");
      assert.ok(samples.some(top => top > start + 1 && top < end - 1),
        `expected a smooth scroll from ${start} to ${end}, got ${samples}`);
    }

    if (readWhilePending) {
      assert.deepEqual(await position(), pending, "the late receipt must not override a newer scroll gesture");
    } else {
      const gap = await sessionGap();
      assert.ok(Math.abs(gap - sentGap) <= 1, `expected the normal session bar gap of ${sentGap}px, got ${gap}px`);
      assert.equal(await page.locator(".initial-query-scroll").getAttribute("data-transcript-following"), "true");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}
