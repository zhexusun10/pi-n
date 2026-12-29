import { fixturePoll, completeFrame, routeFixtureApi } from "./fixtures/ui-api.mjs";
import { homeFixture, runFixture } from "./fixtures/run-snapshot.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSummaries, fixtureFileChanges } from "./fixtures/current-api.mjs";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { ui } = registerFrontendAudit(import.meta.url);

for (const [approved, inFlight] of [[false, false], [false, true], [true, false]]) {
  const race = inFlight ? " (in-flight conflict)" : "";
  test(`planner revision ${approved ? "preserves a paused runtime" : "hides approval without claiming execution"}${race}`, { timeout: 30_000 }, async () => {
    const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
    const proposal = sequence => runFixture("draft-run", sequence, {
      approvalSequence: sequence, allow: ["approve", "reject", "editGraph"],
      turnOutcome: { status: "awaiting_approval", sequence },
    });
    const draft = { ...(approved ? runFixture("draft-run", 38, { allow: ["resume"] }) : proposal(38)), config, planType: "graph",
      originalGoal: "Draft goal", graph: { nodes: [{ id: "task", task: "Draft task" }], edges: [] },
      nodes: { task: { status: "waiting", revision: 1, attempts: 0, instruction: "", error: null } },
      plan: null, executions: [], events: [{ type: "created", sequence: 38, timestamp: 8 }], approved, paused: approved,
      phase: approved ? "paused" : "awaiting_approval", base: "", feedbackCounts: {} };
    const replaceDraft = (sequence, task) => {
      draft.graph = { ...draft.graph, nodes: [{ ...draft.graph.nodes[0], task }] };
      draft.events.push({ type: "draft_edited", sequence, timestamp: sequence - 30 });
      Object.assign(draft, proposal(sequence));
    };
    const empty = homeFixture();

    const info = { path: "/a", name: "Alpha", branch: "main", head: "", clean: true };
    const gate = deferred();
    let requested = false, polls = 0, saved, approval, rejection;
    const errors = [];
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(() => {
      localStorage.setItem("pi_n_language_v1", "en");
      const fetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await fetch(...args);
        if (!String(args[0]).includes("/api/plan_goal_stream") || !response.ok) return response;
        // Model a proxy that delivers `complete` but keeps the transport open.
        return new Response(new ReadableStream({ async start(controller) {
          controller.enqueue(new TextEncoder().encode(await response.text()));
        } }), { headers: response.headers });
      };
    });
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": result = { config, snapshot: empty, runs: [draft.runId], conversations: fixtureSummaries([draft]), repositoryInfo: info, dataPath: "/mock" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = draft; break;
        case "snapshot_if_changed":
          if (requested) polls += 1;
          result = { version: `poll-${polls}`, snapshot: draft }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = catalog; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "save_graph":
          saved = body;
          if (inFlight && draft.approvalSequence === 39) replaceDraft(41, "Other editor");
          if (body.draftSequence !== draft.approvalSequence) {
            const message = "Graph changed while editing; reopen the editor and review the current draft";
            await route.fulfill({ status: 409, json: { error: message, errorInfo: { code: "CONFLICT", message, retryable: false, requestId: "stale-editor" } } });
            return;
          }
          draft.graph = body.graph;
          draft.events = [{ type: "draft_edited", sequence: 42, timestamp: 12 }];
          Object.assign(draft, proposal(42));
          result = draft;
          break;
        case "control":
          if (body.action === "reject") {
            rejection = body;
            // Another editor wins the race after Reject was clicked.
            draft.graph = { ...draft.graph, nodes: [{ ...draft.graph.nodes[0], task: "Newer proposal" }] };
            draft.events.push({ type: "draft_edited", sequence: 44, timestamp: 14 });
            Object.assign(draft, proposal(44));
            const message = "The plan changed; reload and review the current draft";
            await route.fulfill({ status: 409, json: { error: message, errorInfo: { code: "CONFLICT", message, retryable: false, requestId: "stale-reject" } } });
            return;
          }
          approval = body;
          if (inFlight && draft.approvalSequence === 42) replaceDraft(43, "Another edit");
          if (body.draftSequence !== draft.approvalSequence) {
            const message = "The plan changed; reload and review the current draft";
            await route.fulfill({ status: 409, json: { error: message, errorInfo: { code: "CONFLICT", message, retryable: false, requestId: "stale" } } });
            return;
          }
          result = { ...draft, ...runFixture(draft.runId, 45, { active: true, live: true, scheduling: true }), approved: true, phase: "running" };
          break;
        case "plan_goal_stream":
          assert.equal(body.revisionRunId, draft.runId);
          requested = true;
          await gate.promise;
          if (!approved) draft.nodes.task.status = "dirty";
          Object.assign(draft, approved ? runFixture(draft.runId, 39, { allow: ["resume"] }) : proposal(39));
          draft.events.push({ type: "graph_revised", sequence: 39, timestamp: 9 });
          await route.fulfill({ contentType: "text/event-stream", body:
            `event: complete\ndata: ${completeFrame(draft)}\n\n` });
          return;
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
      await page.locator(`[data-run-id="${draft.runId}"]`).click();
      const bottom = page.locator(".graph-bottom");
      await bottom.waitFor();
      if (!approved) await bottom.getByRole("button", { name: "Approve", exact: true }).waitFor();
      const composer = page.locator(".pane-bottom-chat textarea");
      await composer.fill("Revise this graph");
      await composer.press("Enter");
      await waitFor(() => requested);
      const checkPlanning = async () => {
        assert.equal(await bottom.getByRole("button", { name: "Approve", exact: true }).count(), 0);
        assert.equal(await bottom.getByRole("button", { name: "Reject", exact: true }).count(), 0);
        assert.equal(await bottom.locator(".progress-label > span").count(), 1,
          "the progress row carries the node count only; the phase belongs to the footer status");
        assert.match(await bottom.locator(".progress-label > span").innerText(), /^\d+ \/ \d+ nodes completed$/);
        assert.ok(!(await bottom.innerText()).includes("Running"));
        assert.ok(!(await bottom.innerText()).includes("Deterministic runtime"));
        if (approved) assert.equal(await bottom.locator(".graph-execution-control").isDisabled(), true,
          "the topology control cannot pause or resume a Planner revision");
      };
      await checkPlanning();
      // Even an old awaiting_approval poll cannot bring the buttons back mid-turn.
      if (!approved) { await waitFor(() => polls > 0); await page.waitForTimeout(100); await checkPlanning(); }
      gate.resolve();
      if (!approved) {
        // A review can invalidate a completed task. It is waiting for approval,
        // not running, and adjusting the draft must stay in the same Run.
        await bottom.getByRole("button", { name: "Approve", exact: true }).click();
        await page.getByRole("button", { name: "Adjust plan" }).click();
        const editor = page.getByRole("textbox", { name: "Graph JSON" });
        await editor.fill((await editor.inputValue()).replace("Draft task", "My unsaved text"));
        const save = page.getByRole("button", { name: "Validate and apply" });
        assert.equal(await save.isEnabled(), true);
        // A different client publishes a new revision while this editor is open.
        const other = page.locator('[data-node-id="task"] p').filter({ hasText: "Other editor" });
        if (!inFlight) { replaceDraft(41, "Other editor"); await other.waitFor(); }
        await save.click();
        await page.locator(".floating-error-text").filter({ hasText: "Graph changed while editing" }).waitFor();
        if (inFlight) assert.equal(saved.draftSequence, 39);
        else assert.equal(saved, undefined, "the editor already observed the new proposal");
        await other.waitFor();
        assert.match(await editor.inputValue(), /My unsaved text/);
        await page.keyboard.press("Escape");
        await editor.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "Edit Graph IR" }).click();
        assert.match(await editor.inputValue(), /Other editor/);
        await editor.fill((await editor.inputValue()).replace("Other editor", "Adjusted task"));
        await save.click();
        await waitFor(() => saved?.draftSequence === 41);
        assert.equal(saved.runId, draft.runId);
        assert.equal(saved.graph.nodes[0].task, "Adjusted task");
        await page.locator('[data-node-id="task"]').click();
        await page.locator(".node-task-content").getByText("Adjusted task", { exact: true }).waitFor();
        assert.equal(await page.locator(".workspace-details .working-indicator").count(), 0,
          "proposed rework is not executing before approval");
        await bottom.getByRole("button", { name: "Approve", exact: true }).click();
        const confirm = page.getByRole("button", { name: "Approve and start" });
        await confirm.waitFor();
        // The poll updates the task without changing the visible totals.
        const another = page.locator(".node-task-content").getByText("Another edit", { exact: true });
        if (!inFlight) { replaceDraft(43, "Another edit"); await another.waitFor(); }
        await confirm.click();
        await confirm.waitFor({ state: "hidden" });
        if (inFlight) {
          assert.equal(approval.action, "approve");
          assert.equal(approval.runId, draft.runId);
          assert.equal(approval.draftSequence, 42);
        } else assert.equal(approval, undefined, "the open dialog cannot approve the replacement");
        await another.waitFor();
        await bottom.getByRole("button", { name: "Reject", exact: true }).click();
        await waitFor(() => !!rejection);
        assert.equal(rejection.runId, draft.runId);
        assert.equal(rejection.draftSequence, 43);
        await page.locator(".node-task-content").getByText("Newer proposal", { exact: true }).waitFor();
        await bottom.getByRole("button", { name: "Approve", exact: true }).click();
        await confirm.click();
        await waitFor(() => approval?.draftSequence === 44);
        assert.equal(approval.action, "approve");
        assert.equal(approval.runId, draft.runId);
      } else await page.locator(".workbench.historical-settled").waitFor();
      assert.deepEqual(errors, []);
    } finally { gate.resolve(); await context.close(); }
  });
}

for (const failed of [false, true]) test(failed
  ? "recovered Planner failure waits for the Run instead of installing a directory error"
  : "recovered planning polls activity before route discovery and opens the completed graph", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  const running = { planningId: "recovered-plan", runId: "recovered-run", repository: "/a", status: "running", planType: "undecided", createdAt: Date.now(),
    modelDuration: 0, totalPlanningDuration: 0, roles: { planner: {} } };
  const info = { path: "/a", name: "Alpha", branch: "main", head: "", clean: true };
  const active = { ...empty, ...runFixture(running.runId, 1, { active: true, live: true, activity: ["plannerRunning"] }), config, phase: "planning",
    planningId: running.planningId, planning: running };
  const bootstrap = { config, snapshot: active, runs: [active.runId], conversations: fixtureSummaries([active]), repositoryInfo: info, dataPath: "/mock" };
  const failure = { ...running, status: "failed", planType: "graph", error: "Confirmed by Run history" };
  const completed = failed ? { ...active, ...runFixture(running.runId, 2, { turnOutcome: { status: "failed", sequence: 2 } }),
    phase: "planning_failed", planning: failure, events: [{ type: "planning_failed", sequence: 2, timestamp: 2, planning: failure }] }
    : { ...empty, ...runFixture("recovered-run", 2, { approvalSequence: 2,
    turnOutcome: { status: "awaiting_approval", sequence: 2 } }), config, planType: "graph", phase: "awaiting_approval",
    events: [{ type: "created", sequence: 2, timestamp: 2 }],
    planningId: running.planningId, planning: { ...running, planType: "graph", status: "success" },
    originalGoal: "Recovered goal", graph: { nodes: [], edges: [] } };
  const line = event => JSON.stringify(event) + "\n";
  const first = line({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "Recovered goal" }] } }) +
    line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Recovered activity 中文🚀" } });
  const appended = line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n\nAutomatically appended activity" } });
  let output = "", finished = false, terminalReads = 0;
  const offsets = [], errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = bootstrap; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = [finished ? completed.planning : running]; break;
      case "get_planning": result = !finished ? running : failed ? { ...failure, error: "Directory only" } : completed.planning; break;
      case "get_planning_output": {
        assert.equal(body.planningId, running.planningId);
        assert.equal(body.role, "planner");
        offsets.push(body.offset);
        const bytes = Buffer.from(output);
        result = { planningId: running.planningId, role: "planner", content: bytes.subarray(body.offset).toString(), startOffset: body.offset,
          nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: !finished };
        break;
      }
      case "get_planning_snapshot":
        assert.equal(body.planningId, running.planningId);
        assert.equal(body.repository, "/a");
        // A failed sidecar can become visible before its SQLite transaction.
        terminalReads++;
        result = failed && terminalReads === 1 ? active : completed; break;
      case "load_run": case "history": case "snapshot": result = finished && !failed ? completed : active; break;
      case "snapshot_if_changed":
        result = finished && !failed ? fixturePoll(body, completed, "done") : fixturePoll(body, active, "active");
        break;
      case "provider_auth": result = catalog; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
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
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    await waitFor(() => offsets.length > 0);
    assert.equal(offsets[0], 0, "missing initial output must keep polling instead of settling the cache");

    output = first;
    const activity = page.getByRole("region", { name: "Planning activity" });
    await activity.getByText("Recovered activity 中文🚀", { exact: true }).waitFor();
    await activity.getByText("Recovered goal", { exact: true }).waitFor();
    output += appended;
    await activity.getByText("Automatically appended activity", { exact: true }).waitFor();
    assert.ok(offsets.includes(Buffer.byteLength(first)), "append polling resumes at the UTF-8 byte offset");
    assert.equal(await activity.getByText("Recovered activity 中文🚀", { exact: true }).count(), 1);

    finished = true;
    if (failed) {
      await page.getByText(/Confirmed by Run history/).first().waitFor();
      assert.ok(terminalReads >= 2);
      assert.equal(await page.getByText(/Directory only/).count(), 0);
    }
    await page.locator('.run-item.chosen[data-run-id="recovered-run"]').waitFor();
    await activity.getByText("Automatically appended activity", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a frontend refresh re-attaches to streaming Planner output", { timeout: 45_000 }, async () => {
  const config = { repository: "/a", model: "test/old", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const runningPlanning = { planningId: "active-plan", runId: "active-plan-run", repository: "/a", status: "running", createdAt: Date.now(),
    modelDuration: 0, totalPlanningDuration: 0, roles: { planner: {} } };
  const planningSnapshot = {
    ...runFixture("active-plan-run", 1, { active: true, live: true, activity: ["plannerRunning"] }), config, phase: "planning",
    planningId: runningPlanning.planningId, planning: runningPlanning,
    originalGoal: "Active refresh goal", graph: { nodes: [], edges: [] },
    nodes: {}, plan: null, executions: [], events: [], approved: false, paused: false, base: "", feedbackCounts: {},
  };
  const info = { path: "/a", name: "Alpha", branch: "main", head: "", clean: true };
  const bootstrap = { config, snapshot: planningSnapshot, runs: ["active-plan-run"], conversations: fixtureSummaries([planningSnapshot]), repositoryInfo: info, dataPath: "/mock" };
  const line = event => JSON.stringify(event) + "\n";
  const output = line({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "Active refresh goal" }] } }) +
    line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Streaming active plan output" } });
  const errors = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = bootstrap; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
      case "list_plannings": result = [runningPlanning]; break;
      case "get_planning": result = runningPlanning; break;
      case "get_planning_output": {
        assert.equal(body.planningId, runningPlanning.planningId);
        assert.equal(body.role, "planner");
        const bytes = Buffer.from(output);
        result = { planningId: runningPlanning.planningId, role: "planner", content: bytes.subarray(body.offset).toString(), startOffset: body.offset,
          nextOffset: bytes.length, totalBytes: bytes.length, complete: false, running: true };
        break;
      }
      case "load_run": case "history": case "snapshot": result = planningSnapshot; break;
      case "snapshot_if_changed": result = fixturePoll(body, planningSnapshot); break;
      case "provider_auth": result = catalog; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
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
    await page.goto(ui.origin, { waitUntil: "domcontentloaded" });
    // Planning activity should poll and render directly.
    const activity = page.getByRole("region", { name: "Planning activity" });
    await activity.getByText("Streaming active plan output", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
