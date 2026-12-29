import { homeFixture, planningActivity, runFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixturePoll, completeFrame, fixtureEpoch, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { expect } from "@playwright/test";
import { fixtureSummaries, fixtureFileChanges } from "./fixtures/current-api.mjs";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

// The Planner's live SSE stream is not the conversation record: once a turn
// ends, the workbench replays `planning/<id>/planner.jsonl`. These regressions
// pin that handoff, because a transcript window that settles too early used to
// hide the answer until a full page reload cleared the in-memory cache.

let server, browser, origin;
let onPlanStream;

const line = event => JSON.stringify(event) + "\n";
const assistant = text => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-planner-handoff",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "planner-handoff-fixtures", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url === "/api/plan_goal_stream") {
          res.setHeader("X-Pi-N-Instance", fixtureEpoch);
          let body = "";
          for await (const chunk of req) body += chunk;
          if (onPlanStream) return onPlanStream(JSON.parse(body), res);
        }
        if (req.url.startsWith("/__steer-recovery")) {
          res.setHeader("Content-Type", "text/html");
          return res.end(await vite.transformIndexHtml(req.url,
            `<html><body><div id="root"></div><script type="module" src="/scripts/fixtures/planner-steer-recovery.tsx"></script></body></html>`));
        }
        if (!req.url.startsWith("/__handoff")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url,
          `<html><body><div id="root" style="padding:32px"></div><script type="module" src="/scripts/fixtures/frontend-audit.tsx"></script></body></html>`));
      });
    } }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

async function newPage(handler) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await routeFixtureApi(context, handler);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(String(error)));
  return { context, page, errors };
}

/** One Run whose Planner follow-up commits `new-plan` and streams an answer.
 * `firstRead` simulates a transcript read that raced the writer. */
async function openFollowUp({ repository, firstRead = "ready", receipt }) {
  const config = { repository, model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  let running = { ...empty, ...runFixture("handoff-run", 1, { active: true, live: true }), config, planType: "graph", phase: "running", approved: true, planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    executions: [{ id: "done-execution", node: "worker", status: "completed", revision: 1, attempt: 1,
      startedAt: 1, completedAt: 2, sessionId: "worker-session", worktree: "/mock/handoff-worker",
      before: "", after: "head", output: "", outputBytes: 0 }],
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }] };
  const completed = { ...running, ...runFixture(running.runId, 2), planningId: "new-plan",
    events: [...running.events, { type: "graph_revised", sequence: 2, planning_id: "new-plan", timestamp: 2,
      planning: { planningId: "new-plan", status: "success", createdAt: 2 } }] };
  const outputs = { "old-plan": assistant("OLD TURN ANSWER"), "new-plan": assistant("NEW ANSWER MARKER") };
  let newPlanReads = 0;
  const submissions = [];
  let closed = false;
  let releaseOutput;
  const outputGate = new Promise(resolve => { releaseOutput = resolve; });
  onPlanStream = (_body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: running.runId, planningId: completed.planningId })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_start", message: { role: "assistant", content: [] } } })}\n\n`);
    if (receipt === "success" || receipt === "later") {
      // Simulate EOF with only the beginning of a reply visible.
      res.end(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "NEW ANSWER" } } })}\n\n`);
      return;
    }
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "NEW ANSWER MARKER" } } })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "NEW ANSWER MARKER" }] } } })}\n\n`);
    res.write(`event: complete\ndata: ${completeFrame(completed)}\n\n`);
    res.end();
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") {
      submissions.push(route.request().headers()["x-pi-n-operation"]);
      if (receipt !== "failed") return route.continue();
      // No live frame reached the browser before this revision failed.
      const planning = { planningId: "new-plan", runId: running.runId, repository, planType: "graph",
        status: "failed", createdAt: 2, error: "Planner failed after writing an answer", roles: { planner: {} } };
      running = { ...running, ...runFixture(running.runId, 2, { turnOutcome: { status: "failed", sequence: 2 } }), planningId: planning.planningId, planning,
        events: [...running.events, { type: "planner_turn_aborted", sequence: 2, timestamp: 2, planning }] };
      return route.abort();
    }
    let result;
    switch (command) {
      case "operation_status":
        assert.ok(body.operationId);
        assert.deepEqual(submissions, [body.operationId], "only query the original operation, never resend");
        if (receipt === "later") {
          const planning = { planningId: "later-plan", runId: running.runId, status: "success", createdAt: 3 };
          running = { ...completed, ...runFixture(completed.runId, 3), planningId: planning.planningId, planning,
            events: [...completed.events, { type: "graph_revised", sequence: 3, timestamp: 3, planning }] };
          outputs[planning.planningId] = assistant("LATER ANSWER");
        }
        result = { operationId: body.operationId, state: "completed", ...(receipt === "success" || receipt === "later"
          ? { outcome: { status: 200, runId: running.runId, planningId: completed.planningId, projection: "planner" } }
          : { response: { status: 409, body: { error: running.planning.error, summary: running.planning, planningId: running.planningId } } }) };
        break;
      case "bootstrap": result = { config, snapshot: empty, runs: [running.runId], conversations: fixtureSummaries([running]), repositoryInfo: { path: config.repository, name: "Handoff", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history":
        if (submissions.length && receipt === "success" && command === "snapshot") return route.abort();
        result = running; break;
      case "snapshot_if_changed": result = { version: "handoff", snapshot: running }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        if (body.planningId === "new-plan") {
          newPlanReads += 1;
          if (receipt === "success" && newPlanReads === 1) return route.abort();
          if (firstRead === "held") await outputGate;
        }
        // A race with the writer can return an empty page that still claims to be
        // terminal; the panel must not accept that as the final revision.
        const empty = body.planningId === "new-plan" && firstRead === "empty" && newPlanReads === 1;
        const content = empty ? "" : (outputs[body.planningId] ?? "");
        const bytes = Buffer.byteLength(content), from = body.offset ?? 0;
        result = { planningId: body.planningId, role: "planner", content: content.slice(from),
          startOffset: from, nextOffset: bytes, totalBytes: bytes, complete: true, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "",
        startOffset: body.offset ?? 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      default: result = {};
    }
    // Workbench startup, the stream and receipt reads use one backend epoch.
    return route.fulfill({ json: { result } });
  });
  await page.goto(origin, { waitUntil: "networkidle" });
  await page.locator('[data-run-id="handoff-run"]').click();
  await page.locator(".pane-bottom-chat").first().waitFor();
  if (firstRead === "held") {
    await page.getByText("OLD TURN ANSWER", { exact: true }).waitFor();
    await page.evaluate(() => { window.handoffHistory = document.querySelector(".planning-activity"); });
  }
  const input = page.locator(".pane-bottom-chat textarea");
  await input.fill("ASK DURING RUN");
  await input.press("Enter");
  await page.locator(".chat-bubble-user", { hasText: "ASK DURING RUN" }).waitFor();
  const close = async () => { closed = true; releaseOutput(); onPlanStream = undefined; await context.close(); };
  return { page, errors, close, releaseOutput, transcriptReads: () => newPlanReads, isClosed: () => closed };
}

/** A settled Planner with a short tail, while only graph workers keep updating. */
async function openPagedPlanner({ graphRunning = true, stalled = false } = {}) {
  const config = { repository: "/mock/planner-fill", model: "test/model", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const planning = { planningId: "fill-plan", status: "success", createdAt: 1, runId: "fill-run", repository: config.repository, roles: { planner: {} } };
  const snapshot = { ...runFixture("fill-run", 1, graphRunning ? workerActivity : {}), config, planType: "graph", phase: graphRunning ? "running" : "completed",
    approved: true, paused: false, base: "", feedbackCounts: {}, planningId: planning.planningId, planning,
    originalGoal: "Planner fill regression", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: graphRunning ? "running" : "completed", revision: 1, instruction: "", error: null } },
    plan: { rootNodes: ["worker"], executionBatches: [["worker"]], terminals: ["worker"], warnings: [] },
    executions: [{ id: "worker-execution", node: "worker", status: graphRunning ? "running" : "completed", revision: 1,
      attempt: 1, startedAt: 1, output: "", outputBytes: 0 }],
    events: [{ type: "created", sequence: 1, planning_id: planning.planningId, planning, timestamp: 1 }] };
  const prefix = Array.from({ length: 65 }, (_, i) => assistant(`OLDER_PLANNER_ROW_${i}`)).join("");
  const bytes = Buffer.from(prefix + assistant("PLANNER_FILL_TAIL")), split = Buffer.byteLength(prefix);
  let releaseOlder, polls = 0, reads = 0;
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: homeFixture(),
        runs: [snapshot.runId], conversations: fixtureSummaries([snapshot]),
        repositoryInfo: { path: config.repository, name: "Planner fill", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": {
        polls++;
        result = { version: String(polls), snapshot: { ...snapshot, ...runFixture(snapshot.runId, polls + 1, graphRunning ? workerActivity : {}),
          executions: snapshot.executions.map(execution => ({ ...execution, outputBytes: polls })),
          events: [...snapshot.events, { type: "execution_progress", node: "worker", sequence: polls + 1, timestamp: polls + 1 }] } };
        break;
      }
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        reads++;
        if (body.before !== undefined) {
          if (stalled) await new Promise(resolve => { releaseOlder = resolve; });
          else await new Promise(resolve => setTimeout(resolve, 120));
        }
        const start = body.before !== undefined ? 0 : body.tail ? split : body.offset ?? 0;
        const end = body.before ?? bytes.length;
        result = { planningId: body.planningId, role: "planner", content: bytes.subarray(start, end).toString(),
          startOffset: start, nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, running: false }; break;
      }
      default: result = {};
    }
    try { await route.fulfill({ json: { result } }); } catch { /* a closed view cancels its reads */ }
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    window.plannerFillFrames = [];
    window.samplePlannerFill = true;
    const sample = () => {
      const scroll = document.querySelector(".initial-query-scroll");
      const row = [...(scroll?.querySelectorAll("[data-transcript-id]") ?? [])].find(el => el.textContent.includes("PLANNER_FILL_TAIL"));
      if (scroll && row) window.plannerFillFrames.push({ opacity: Number(getComputedStyle(scroll).opacity),
        top: row.getBoundingClientRect().top, filled: scroll.scrollHeight > 2000 });
      if (window.samplePlannerFill) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.locator('[data-run-id="fill-run"]').click();
  return { context, page, errors, release: () => releaseOlder?.(), polls: () => polls, reads: () => reads };
}

for (const graphRunning of [true, false]) {
  test(`settled Planner fills before fading while graph is ${graphRunning ? "running" : "completed"}`, { timeout: 30_000 }, async () => {
    const { context, page, errors, polls, reads } = await openPagedPlanner({ graphRunning });
    try {
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll")?.style.opacity === "1" &&
        getComputedStyle(document.querySelector(".initial-query-scroll")).opacity === "1");
      await page.waitForTimeout(350);
      const frames = await page.evaluate(() => { window.samplePlannerFill = false; return window.plannerFillFrames; });
      const fading = frames.filter(frame => frame.opacity > 0.01 && frame.opacity < 0.99);
      assert.ok(fading.length >= 3, "sample the reveal itself");
      assert.ok(fading.every(frame => frame.filled), `history must fill before painting: ${JSON.stringify(fading)}`);
      const tops = fading.map(frame => frame.top);
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 1.5, "the tail must not move mid-fade");
      assert.equal(await page.locator(".workbench.planning-active").count(), 0, "graph activity does not revive Planner");
      await page.evaluate(() => { window.savedPlannerElement = document.querySelector(".planning-activity"); });
      const previousPolls = polls(), previousReads = reads();
      await page.waitForTimeout(2800);
      assert.ok(polls() > previousPolls, "exercise worker snapshot updates");
      assert.equal(reads(), previousReads, "worker output does not reread settled Planner logs");
      assert.ok(await page.evaluate(() => window.savedPlannerElement === document.querySelector(".planning-activity")), "snapshot updates do not remount history");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a stalled Planner history fill still reveals the available tail", { timeout: 30_000 }, async () => {
  const { context, page, errors, release } = await openPagedPlanner({ stalled: true });
  try {
    await page.waitForFunction(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      return scroll && getComputedStyle(scroll).opacity === "1";
    }, null, { timeout: 4000 });
    assert.equal(await page.locator(".planning-activity").getAttribute("aria-busy"), "true");
    await page.getByText("PLANNER_FILL_TAIL", { exact: true }).waitFor();
    release();
    await page.waitForFunction(() => document.querySelector(".planning-activity").getAttribute("aria-busy") === "false");
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("empty failed Planner composer resumes its own turn without adding a user message", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/planner-resume", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const summary = { planningId: "failed-plan", runId: "planner-resume-run", planType: "graph", status: "failed",
    goal: "Original goal", error: "interrupted", repository: config.repository, roles: { planner: {} }, createdAt: 1 };
  const failed = { ...runFixture(summary.runId, 1, { allow: ["continuePlanner"], canContinuePlanner: true, turnOutcome: { status: "failed", sequence: 1 } }), config: { ...config, isolatedWorkspacesEnabled: true },
    planType: "graph", phase: "planning_failed", approved: false, paused: false,
    planningId: summary.planningId, planning: summary, originalGoal: "Original goal", graph: { nodes: [], edges: [] },
    nodes: {}, plan: null, executions: [], events: [{ type: "planning_failed", sequence: 1, timestamp: 1, planning: summary }], base: "", feedbackCounts: {} };
  const complete = { ...failed, ...runFixture(failed.runId, 2, { approvalSequence: 2, turnOutcome: { status: "awaiting_approval", sequence: 2 } }), phase: "awaiting_approval", planningId: "continued-plan", planning: { ...summary, planningId: "continued-plan", status: "success", error: null },
    events: [...failed.events, { type: "created", sequence: 2, timestamp: 2, planning_id: "continued-plan" }],
    originalGoal: "Original goal", graph: { nodes: [{ id: "restored", task: "task" }], edges: [] },
    nodes: { restored: { status: "waiting", revision: 1, instruction: "", error: null } } };
  let body;
  onPlanStream = (request, res) => {
    body = request;
    res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: failed.runId, planningId: complete.planningId })}\n\n`);
    res.write(`event: complete\ndata: ${completeFrame(complete)}\n\n`);
    res.end();
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), request = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: failed, runs: [failed.runId], conversations: fixtureSummaries([failed]), repositoryInfo: { path: config.repository, name: "Resume", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(request); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "snapshot": case "history": case "load_run": result = failed; break;
      case "snapshot_if_changed": result = { version: "failed", snapshot: failed }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = [summary]; break;
      case "get_planning": result = summary; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": result = { planningId: request.planningId, role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(`[data-run-id="${failed.runId}"]`).click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.waitFor();
    const before = await page.locator(".chat-bubble-user").count();
    await page.getByRole("button", { name: "Continue this agent (without adding a message)" }).click();
    await page.waitForFunction(() => document.querySelector(".pane-bottom-chat"));
    await page.waitForTimeout(300);
    assert.equal(body?.revisionRunId, failed.runId);
    assert.equal(body?.continuePlanningId, summary.planningId);
    assert.ok(!("isolateParallelNodes" in body.config) && !("strictWorkspaceIsolation" in body.config),
      "a failed first turn must not restore retired settings on resume");
    assert.equal(body?.mode, "graph");
    assert.equal(await page.locator(".chat-bubble-user").count(), before, "continuation must not create an optimistic user bubble");
    assert.deepEqual(errors, []);
  } finally { onPlanStream = undefined; await context.close(); }
});

test("follow-up in a planning_failed compile conversation stays in the same Run and graph mode", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/planner-followup", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const summary = { planningId: "failed-e001-plan", runId: "planner-followup-run", planType: "graph", status: "failed",
    goal: "Why did CI fail?", error: '[{"code":"E001","message":"Graph must contain at least one node"}]',
    repository: config.repository, roles: { planner: { durationSeconds: 12 } }, createdAt: 1 };
  const failed = { ...runFixture(summary.runId, 2, { turnOutcome: { status: "failed", sequence: 2 } }), config, planType: "graph", phase: "planning_failed", approved: false, paused: false,
    planningId: summary.planningId, planning: summary, originalGoal: "Why did CI fail?", graph: { nodes: [], edges: [] },
    nodes: {}, plan: null, executions: [],
    events: [
      { type: "planning_started", sequence: 1, timestamp: 1, goal: "Why did CI fail?", plan_type: "graph", planning: { ...summary, status: "running", error: null } },
      { type: "planning_failed", sequence: 2, timestamp: 2, planning: summary },
    ], base: "", feedbackCounts: {} };
  const complete = { ...failed, ...runFixture(failed.runId, 4, { approvalSequence: 4, turnOutcome: { status: "awaiting_approval", sequence: 4 } }), phase: "awaiting_approval", planningId: "followup-plan",
    planning: { ...summary, planningId: "followup-plan", goal: "Ignore macOS-15", status: "success", error: null, createdAt: 3 },
    originalGoal: "Why did CI fail?", graph: { nodes: [{ id: "fix-ci", task: "Drop macOS-15" }], edges: [] },
    nodes: { "fix-ci": { status: "waiting", revision: 1, instruction: "", error: null } },
    events: [
      ...failed.events,
      { type: "planning_started", sequence: 3, timestamp: 3, goal: "Why did CI fail?", plan_type: "graph",
        planning: { ...summary, planningId: "followup-plan", goal: "Ignore macOS-15", status: "running", error: null, createdAt: 3 } },
      { type: "created", sequence: 4, timestamp: 4, planning_id: "followup-plan",
        planning: { ...summary, planningId: "followup-plan", goal: "Ignore macOS-15", status: "success", error: null, createdAt: 3 } },
    ] };
  let body;
  onPlanStream = (request, res) => {
    body = request;
    res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: failed.runId, planningId: complete.planningId })}\n\n`);
    res.write(`event: complete\ndata: ${completeFrame(complete)}\n\n`);
    res.end();
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), request = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: failed, runs: [failed.runId], conversations: fixtureSummaries([failed]), repositoryInfo: { path: config.repository, name: "Followup", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(request); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "snapshot": case "history": case "load_run": result = body ? complete : failed; break;
      case "snapshot_if_changed": result = { version: body ? "complete" : "failed", snapshot: body ? complete : failed }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = [summary]; break;
      case "get_planning": result = summary; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": result = { planningId: request.planningId, role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: false }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(`[data-run-id="${failed.runId}"]`).click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.waitFor();
    await input.fill("Ignore macOS-15");
    await input.press("Enter");
    await page.locator('.task-node[data-node-id="fix-ci"]').waitFor();
    assert.equal(body?.revisionRunId, failed.runId);
    assert.equal(body?.continuePlanningId, undefined);
    assert.equal(body?.mode, "graph");
    assert.equal(body?.goal, "Ignore macOS-15");
    assert.equal(await page.locator("[data-run-id]").count(), 1, "follow-up must not create a new conversation");
    assert.deepEqual(errors, []);
  } finally { onPlanStream = undefined; await context.close(); }
});

for (const followup of [false, true]) test(`post-task review output ${followup
  ? "does not block a later answer or offer a recheck"
  : "starts after a divider instead of continuing the planned turn"}`, { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/review-divider", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3,
    autoApprove: false, postTaskReview: true };
  const initial = { planningId: "plan-initial", status: "completed", createdAt: 1, runId: "review-divider-run", totalPlanningDuration: 156.3,
    repository: config.repository, roles: { planner: { sessionId: "review-session", sessionStart: 1 } } };
  const review = { planningId: "plan-review", status: "success", createdAt: 2, runId: "review-divider-run", totalPlanningDuration: 4.9,
    repository: config.repository, roles: { planner: { sessionId: "review-session", sessionStart: 1 } } };
  const completed = { ...runFixture("review-divider-run", 3, { turnOutcome: { status: "completed", sequence: 3, notification: { sequence: 3, source: { kind: "planning", planningId: "plan-review" } } } }), config, planType: "graph", phase: "completed", approved: true,
    paused: false, base: "", feedbackCounts: {}, plan: null, executions: [],
    planningId: "plan-review", planning: review,
    originalGoal: "Review this run", graph: { nodes: [{ id: "worker", task: "Do the work" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    events: [
      { type: "created", sequence: 1, planning_id: "plan-initial", timestamp: 1, planning: initial },
      { type: "planner_review_started", sequence: 2, timestamp: 2, planning: review },
      { type: "planner_review_finished", sequence: 3, timestamp: 3, planning: review, approval_required: false },
    ] };
  const outputs = { "plan-initial": assistant("PLANNED WORK ANSWER"), "plan-review": assistant("POST TASK REVIEW ANSWER") };
  const controls = [];
  if (followup) {
    review.status = "failed";
    completed.planningId = "answer";
    completed.planning = { ...initial, planningId: "answer", status: "success", createdAt: 4, goal: "Explain the result" };
    completed.events.push({ type: "graph_revised", sequence: 4, timestamp: 4, planning: completed.planning, planning_id: "answer" });
    Object.assign(completed, runFixture(completed.runId, 5, {
      turnOutcome: { status: "completed", sequence: 4, notification: {
        sequence: 4, source: { kind: "planning", planningId: "answer" },
      } },
    }));
    outputs.answer = assistant("FOLLOW UP ANSWER");
  }
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "control": controls.push(body); result = completed; break;
      case "bootstrap": result = { config, snapshot: completed, runs: [completed.runId], conversations: fixtureSummaries([completed]),
        repositoryInfo: { path: config.repository, name: "Review divider", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = completed; break;
      case "snapshot_if_changed": result = { version: "review-divider", snapshot: completed }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const content = outputs[body.planningId] ?? "";
        const from = body.offset ?? 0, bytes = Buffer.byteLength(content);
        result = { planningId: body.planningId, role: "planner", content: content.slice(from), startOffset: from,
          nextOffset: bytes, totalBytes: bytes, complete: true, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "",
        startOffset: body.offset ?? 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="review-divider-run"]').click();
    if (followup) {
      await page.getByText("FOLLOW UP ANSWER", { exact: true }).waitFor();
      assert.equal(controls.length, 0);
      assert.equal(await page.getByRole("button", { name: "Review again", exact: true }).count(), 0);
      assert.equal(await page.getByText("Review incomplete", { exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      return;
    }
    await page.getByText("POST TASK REVIEW ANSWER", { exact: true }).waitFor();
    await page.getByText("PLANNED WORK ANSWER", { exact: true }).waitFor();
    const rows = await page.evaluate(() => [...document.querySelectorAll(".planning-activity [data-transcript-id]")]
      .map(row => row.querySelector(".transcript-divider") ? "divider" : (row.textContent || "").replace(/\s+/g, " ").trim()));
    const planned = rows.findIndex(text => text === "PLANNED WORK ANSWER");
    const divider = rows.indexOf("divider");
    const reviewRow = rows.findIndex(text => text === "POST TASK REVIEW ANSWER");
    assert.ok(planned >= 0 && divider >= 0 && reviewRow >= 0, `missing rows: ${JSON.stringify(rows)}`);
    assert.ok(planned < divider && divider < reviewRow,
      `the review must sit below a divider, not inside the planned turn: ${JSON.stringify(rows)}`);
    assert.equal(rows.filter(text => text === "divider").length, 1, "one divider per review turn");
    await expect(page.locator(".workspace-details .worked-indicator")).toHaveText("Worked for 4s");
    assert.equal(await page.locator(".planning-activity .turn-duration").count(), 0, "time belongs only in the footer");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a completed Planner follow-up keeps its answer when the live stream hands off to JSONL", { timeout: 45_000 }, async () => {
  const session = await openFollowUp({ repository: "/mock/handoff" });
  try {
    await session.page.waitForTimeout(1200);
    assert.equal(await session.page.getByText("NEW ANSWER MARKER", { exact: true }).count(), 1,
      "the completed turn must be replayed exactly once from its durable log");
    assert.equal(await session.page.getByText("OLD TURN ANSWER", { exact: true }).count(), 1,
      "earlier revisions stay in the conversation");
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a failed Planner receipt replays the saved output even when no live frames arrived", { timeout: 30_000 }, async () => {
  const session = await openFollowUp({ repository: "/mock/handoff-lost", receipt: "failed" });
  try {
    await expect(session.page.getByText("NEW ANSWER MARKER", { exact: true })).toHaveCount(1);
    await expect(session.page.getByText("OLD TURN ANSWER", { exact: true })).toHaveCount(1);
    await expect(session.page.locator(".chat-bubble-user", { hasText: "ASK DURING RUN" })).toHaveCount(1);
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a successful Planner receipt keeps partial output until its log loads despite a failed snapshot refresh", { timeout: 30_000 }, async () => {
  const session = await openFollowUp({ repository: "/mock/handoff-partial", receipt: "success", firstRead: "held" });
  try {
    await expect.poll(session.transcriptReads).toBeGreaterThan(1);
    await expect(session.page.getByText("NEW ANSWER", { exact: true })).toBeVisible();
    session.releaseOutput();
    await expect(session.page.getByText("NEW ANSWER MARKER", { exact: true })).toBeVisible();
    await expect(session.page.getByText("NEW ANSWER", { exact: true })).toHaveCount(0);
    await expect(session.page.getByText("OLD TURN ANSWER", { exact: true })).toHaveCount(1);
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a recovered Planner follow-up stays with its own answer when the same Run already has a later revision", async () => {
  const session = await openFollowUp({ repository: "/mock/handoff-later", receipt: "later" });
  try {
    const history = session.page.locator(".planning-activity");
    await expect(history.getByText("LATER ANSWER", { exact: true })).toBeVisible();
    await expect(session.page.locator(".chat-bubble-user", { hasText: "ASK DURING RUN" })).toHaveCount(1);
    const text = await history.innerText();
    assert.match(text, /OLD TURN ANSWER[\s\S]*ASK DURING RUN[\s\S]*NEW ANSWER MARKER[\s\S]*LATER ANSWER/);
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a delayed follow-up replay keeps mounted history and the live answer until its own page arrives", { timeout: 45_000 }, async () => {
  const session = await openFollowUp({ repository: "/mock/handoff-delayed", firstRead: "held" });
  try {
    for (let i = 0; i < 100 && !session.transcriptReads(); i++) await session.page.waitForTimeout(20);
    assert.ok(session.transcriptReads() > 0, "the new turn is loading its durable output");
    await session.page.locator(".planner-transcript").getByText("NEW ANSWER MARKER", { exact: true }).waitFor();
    await session.page.locator(".planning-activity").getByText("OLD TURN ANSWER", { exact: true }).waitFor();
    assert.equal(await session.page.evaluate(() => window.handoffHistory === document.querySelector(".planning-activity")), true);
    session.releaseOutput();
    await session.page.locator(".planning-activity").getByText("NEW ANSWER MARKER", { exact: true }).waitFor();
    await session.page.locator(".planner-transcript").waitFor({ state: "detached" });
    assert.equal(await session.page.getByText("NEW ANSWER MARKER", { exact: true }).count(), 1);
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a terminal transcript read that raced the writer does not hide the turn until reload", { timeout: 45_000 }, async () => {
  const session = await openFollowUp({ repository: "/mock/handoff-empty", firstRead: "empty" });
  try {
    await session.page.locator(".planning-activity").getByText("NEW ANSWER MARKER", { exact: true }).waitFor();
    assert.ok(session.transcriptReads() >= 2,
      `the empty terminal page must be retried (reads=${session.transcriptReads()})`);
    assert.deepEqual(session.errors, []);
  } finally { await session.close(); }
});

test("a steer whose durable window starts at that turn stays visible after the reply", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/steer-window", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  let planned = { ...empty, ...runFixture("steer-window-run", 1, { active: true, live: true }), config, planType: "graph", phase: "running", approved: true, planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, instruction: "", error: null } },
    events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1,
      planning: { planningId: "old-plan", status: "success", roles: {}, createdAt: 1 } }] };
  const outputs = { "old-plan": assistant("Old answer") };
  let release;
  const steerSeen = new Promise(resolve => { release = resolve; });
  onPlanStream = (_body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: planned.runId, planningId: "new-plan" })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_start", message: { role: "assistant", content: [] } } })}\n\n`);
    res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "NEW ANSWER MARKER" } } })}\n\n`);
    void steerSeen.then(() => {
      res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "NEW ANSWER MARKER" }] } } })}\n\n`);
      res.write(`event: complete\ndata: ${completeFrame(planned)}\n\n`);
      res.end();
    });
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: planned, runs: [planned.runId], conversations: fixtureSummaries([planned]), repositoryInfo: { path: config.repository, name: "Steer window", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = planned; break;
      case "snapshot_if_changed": result = { version: "steer-window", snapshot: planned }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_planning_output": {
        const content = outputs[body.planningId] ?? "";
        const bytes = Buffer.byteLength(content), from = body.offset ?? 0;
        result = { planningId: body.planningId, role: "planner", content: content.slice(from),
          startOffset: from, nextOffset: bytes, totalBytes: bytes, complete: true, running: false };
        break;
      }
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "",
        startOffset: body.offset ?? 0, nextOffset: 0, totalBytes: 0, complete: true, status: "completed" }; break;
      case "control": {
        assert.equal(body.action, "steer_planner");
        assert.equal(body.runId, planned.runId);
        assert.equal(body.planningId, "new-plan");
        assert.match(body.requestId, /^[0-9a-f-]{36}$/);
        const planning = { runId: planned.runId, planningId: body.planningId, status: "success", roles: {}, createdAt: 2 };
        const owner = { planning_id: body.planningId, request_id: body.requestId };
        planned = { ...planned, ...runFixture(planned.runId, 4), planningId: body.planningId, planning, events: [...planned.events,
          { type: "planner_steer_submitted", sequence: 2, timestamp: 2, ...owner, receipt_in_metadata: true, instruction: body.instruction },
          { type: "planner_steer_status", sequence: 3, timestamp: 3, ...owner, status: "consumed" },
          { type: "graph_revised", sequence: 4, timestamp: 4, planning, planning_id: body.planningId }] };
        // The loaded window begins at the steer: the header turn is not part of it.
        outputs[body.planningId] = line({ type: "message_end", message: { role: "user", piNPlannerSteerId: body.requestId,
          content: [{ type: "text", text: body.instruction }] } }) + assistant("NEW ANSWER MARKER");
        result = planned;
        release();
        break;
      }
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="steer-window-run"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("FOLLOW-UP");
    await input.press("Enter");
    await page.locator(".chat-bubble-user", { hasText: "FOLLOW-UP" }).waitFor();
    await page.locator(".planner-transcript").getByText("NEW ANSWER MARKER", { exact: true }).waitFor();
    await input.fill("STEER DURING REPLY");
    await input.press("Enter");
    // The live stream and the saved replay can overlap for a frame.
    await page.locator(".planning-activity").getByText("NEW ANSWER MARKER", { exact: true }).waitFor();
    await page.locator(".planner-transcript").waitFor({ state: "detached" });
    assert.equal(await page.locator(".chat-bubble-user", { hasText: "STEER DURING REPLY" }).count(), 1,
      "the steer must not be suppressed as if its turn were the conversation header");
    assert.equal(await page.locator(".chat-bubble-user", { hasText: "FOLLOW-UP" }).count(), 1);
    assert.deepEqual(errors, []);
  } finally { onPlanStream = undefined; await context.close(); }
});

function plannerConflict(route) {
  const error = "Planner attempt changed";
  return route.fulfill({ status: 409, json: { error, errorInfo: { code: "CONFLICT", status: 409, message: error,
    requestId: route.request().headers()["x-pi-n-request-id"], retryable: false } } });
}

for (const status of ["queued", "failed", "unconfirmed", "conflict", "foreign", "missing", "unknown"]) test(`a ${status} Planner steer acknowledged after navigation updates only its own draft`, async () => {
  const config = { repository: "/mock/detach", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3 };
  const runId = "detached", planningId = "plan";
  const empty = homeFixture();

  const snapshot = { ...empty, ...runFixture(runId, 1, planningActivity), config, phase: "planning", planType: "graph", planningId,
    originalGoal: "Existing Compile", graph: empty.graph,
    planning: { planningId, runId, repository: config.repository, status: "running", roles: {}, createdAt: 1, planType: "graph" },
    events: [{ type: "created", sequence: 1, timestamp: 1, planning_id: planningId }] };
  const gate = Promise.withResolvers();
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "control") {
      assert.equal(body.action, "steer_planner");
      assert.equal(body.runId, runId);
      assert.equal(body.planningId, planningId);
      assert.match(body.requestId, /^[0-9a-f-]{36}$/);
      await gate.promise;
      if (status === "unconfirmed") return route.fulfill({ json: { result: snapshot } });
      if (status === "conflict") return plannerConflict(route);
      if (status === "missing") return route.fulfill({ status: 404, json: {
        error: "Run not found", errorInfo: { code: "RUN_NOT_FOUND", status: 404, message: "Run not found" },
      } });
      const owner = { planning_id: status === "foreign" ? "other-attempt" : planningId, request_id: body.requestId };
      snapshot.events.push(
        { type: "planner_steer_submitted", sequence: 2, timestamp: 2, ...owner, receipt_in_metadata: true, instruction: body.instruction },
        { type: "planner_steer_status", sequence: 3, timestamp: 3, ...owner, status: status === "foreign" ? "failed" : status });
      Object.assign(snapshot, runFixture(runId, 3, planningActivity));
      if (status === "foreign") return route.abort("failed");
      if (status === "unknown") return route.fulfill({ status: 409, json: {
        error: "No reply", errorInfo: { code: "OPERATION_OUTCOME_UNKNOWN", status: 409, message: "No reply" },
      } });
    }
    const results = {
      bootstrap: { config, snapshot: empty, runs: [runId], conversations: fixtureSummaries([snapshot]), dataPath: "/mock" },
      snapshot, history: snapshot, control: snapshot, snapshot_if_changed: fixturePoll(body, snapshot),
      get_planning_output: { planningId, role: "planner", content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, running: true },
      get_file_changes: fixtureFileChanges(body), repository_status: { repository: config.repository, valid: true },
      list_plannings: [], provider_auth: { providers: [], models: [], warning: null },
    };
    await route.fulfill({ json: { result: results[command] ?? {} } });
  });
  try {
    await page.goto(origin);
    const card = page.locator('[data-run-id="detached"]');
    const input = page.locator(".pane-bottom-chat textarea");
    await card.click();
    const instruction = "Sent before leaving";
    await input.fill(instruction);
    const sent = page.waitForRequest(req => req.url().endsWith("/api/control"));
    await input.press("Enter");
    await sent;
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").fill("Keep this draft");
    // Return before the response, so a different composer instance owns the same draft.
    await card.click();
    await expect(input).toHaveValue(instruction);
    if (status === "conflict") await input.fill("Edited after reopening");
    const readBack = status === "foreign" || status === "unknown";
    const reply = page.waitForResponse(res => res.url().endsWith(readBack ? "/api/snapshot" : "/api/control"));
    gate.resolve();
    await (await reply).finished();
    const expected = status === "failed" || status === "missing" ? instruction : status === "conflict" ? "Edited after reopening" : "";
    await expect(input).toHaveValue(expected);
    if (status === "conflict" || status === "missing") await expect(page.locator(".planner-steer-list")).toHaveCount(0);
    if (status === "unconfirmed" || readBack) {
      await expect(page.locator(".planner-steer-list .chat-bubble-user", { hasText: instruction })).toHaveCount(1);
      await expect(page.locator(".planner-steer-list .planner-steer-state, .planner-steer-entry.unknown")).toHaveCount(0);
      await expect(page.getByRole("alert").filter({ hasText: /unknown|No reply/i })).toHaveCount(0);
      await expect(page.locator(".planner-steer-list .chat-message-queue-btn")).toHaveCount(0);
    }
    await page.reload();
    await expect(page.locator(".landing-screen textarea")).toHaveValue("Keep this draft");
    await card.click();
    await expect(input).toHaveValue(expected);
    if (status === "queued") await expect(page.locator(".chat-bubble-user", { hasText: instruction })).toHaveCount(1);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a first-launch Planner sends only to its SSE admission and blocks missing or contradictory owners", { timeout: 30_000 }, async () => {
  const config = { repository: "/mock/admission", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3 };
  const empty = homeFixture();

  const owner = { runId: "admitted", planningId: "first" };
  const controls = [], starts = [];
  const releaseObservation = Promise.withResolvers();
  const admitted = { ...empty, ...runFixture(owner.runId, 1, planningActivity), config, planType: "graph",
    phase: "planning", originalGoal: "Open Compile", planningId: owner.planningId,
    planning: { ...owner, status: "running", planType: "graph" },
    events: [{ type: "planner_workspace_selected", sequence: 1, timestamp: 1, planning_id: owner.planningId }] };
  let stream;
  onPlanStream = (body, response) => {
    starts.push(body);
    stream = response;
    stream.writeHead(200, { "Content-Type": "text/event-stream" });
    stream.flushHeaders();
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    if (command === "snapshot_if_changed" && body.runId === owner.runId && !controls.length) {
      await releaseObservation.promise;
      return route.fulfill({ json: { result: fixturePoll(body, admitted, "first") } });
    }
    if (command === "control") {
      controls.push(body);
      // A different revision takes over before the original stream ends.
      const planning = { runId: owner.runId, planningId: "second", status: "running", roles: {}, planType: "graph" };
      const result = { ...empty, config, planType: "graph", phase: "planning", originalGoal: "Open Compile",
        ...runFixture(owner.runId, 4, planningActivity), planningId: planning.planningId, planning, events: [
          ...admitted.events,
          { type: "planner_steer_submitted", planning_id: owner.planningId, sequence: 2, timestamp: 2,
            receipt_in_metadata: true, request_id: body.requestId, instruction: body.instruction },
          { type: "planner_steer_status", planning_id: owner.planningId, sequence: 3, timestamp: 3, request_id: body.requestId, status: "queued" },
          { type: "planner_workspace_selected", sequence: 4, timestamp: 4, planning }] };
      return route.fulfill({ json: { result } });
    }
    const results = {
      bootstrap: { config, snapshot: empty, runs: [], conversations: [], dataPath: "/mock" },
      extension_command: { instance: body.workbenchSessionId, commands: [] },
      snapshot_if_changed: { version: body.version ?? "", snapshot: null, busy: true },
      list_plannings: [],
      get_file_changes: fixtureFileChanges(body), repository_status: { repository: config.repository, valid: true },
      provider_auth: { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null },
    };
    return route.fulfill({ json: { result: results[command] ?? {} } });
  });
  try {
    await page.goto(origin);
    await page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true }).click();
    const landing = page.locator(".landing-screen textarea");
    await landing.fill("Open Compile");
    await landing.press("Enter");
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("Before admission");
    await input.press("Enter");
    const blocked = page.locator('.floating-error-banner[role="alert"]').getByText(
      "Planner is starting. Wait a moment before sending another message.", { exact: true });
    await expect(blocked).toBeVisible();
    await expect(input).toHaveValue("Before admission");
    assert.deepEqual(controls, []);
    await expect.poll(() => starts.length).toBe(1);
    assert.equal(starts[0].mode, "graph");
    stream.write("event: run_started\ndata: " + JSON.stringify(owner) + "\n\n");
    await page.locator('[data-run-id="admitted"]').waitFor();
    // An SSE address is not yet an observed Run. Retain the local draft,
    // but do not let the model picker or queue write to a preview.
    const model = page.locator(".pane-bottom-chat").getByTestId("composer-model-selector");
    await expect(model).toBeDisabled();
    await input.press("Control+Enter");
    await expect(input).toHaveValue("Before admission");
    assert.deepEqual(controls, []);
    releaseObservation.resolve();
    await expect(model).toBeEnabled();
    await input.press("Control+Enter");
    await expect.poll(() => controls.length).toBe(1);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    assert.deepEqual(controls[0], { ...owner, requestId: controls[0].requestId, action: "interrupt_steer_planner",
      instruction: "Before admission", streamingBehavior: "steer", compact: true, detail: "metadata" });
    assert.match(controls[0].requestId, /^[0-9a-f-]{36}$/);
    await expect(page.locator(".planner-steer-list")).toHaveCount(0);
    await input.fill("Conflicting observations");
    await input.press("Alt+s");
    await expect(blocked).toBeVisible();
    await expect(input).toHaveValue("Conflicting observations");
    await expect(model).toBeDisabled();
    assert.equal(controls.length, 1);
    assert.equal(starts.length, 1);
    assert.deepEqual(errors, []);
  } finally { releaseObservation.resolve(); onPlanStream = undefined; stream?.destroy(); await context.close(); }
});

for (const interrupt of [false, true]) for (const inFlight of [false, true])
test(`Planner ${interrupt ? "interrupt" : "ordinary"} steer keeps its click owner across delayed conversion and transport (${inFlight ? "in flight" : "before dispatch"})`, { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/queue-race", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3 };
  const runId = "queue-race";
  const empty = homeFixture();

  const running = (planningId, sequence, events = []) => {
    const planning = { runId, planningId, status: "running", roles: {}, createdAt: sequence, planType: "graph", repository: config.repository };
    return { ...empty, ...runFixture(runId, sequence, planningActivity), config, planType: "graph", originalGoal: "Existing Compile", phase: "planning", planningId, planning,
      events: [...events, { type: "planner_workspace_selected", sequence, timestamp: sequence, planning }] };
  };
  let current = running("A", 1);
  // An active Planner can still receive input during a disjoint write-back.
  // Only history edits are fenced by blocksEdits.
  if (inFlight) current = { ...current, approved: true, phase: "publishing",
    ...runFixture(runId, 1, { ...planningActivity, activity: ["plannerRunning", "publishing"],
      workbench: { blocksEdits: true, publication: "publishing" } }) };
  const controls = [], launches = [], conflict = Promise.withResolvers(), replay = Promise.withResolvers();
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") { launches.push(body); return route.abort(); }
    if (command === "control") {
      controls.push(body);
      if (controls.length === 1) { await conflict.promise; return plannerConflict(route); }
      await replay.promise;
      // The replay and its mandatory refresh both project C, but B owns the receipt.
      return route.fulfill({ headers: { "x-pi-n-replayed": "1" }, json: { result: current } });
    }
    const output = assistant("VIEWING " + body.planningId), size = Buffer.byteLength(output);
    const results = {
      bootstrap: { config, snapshot: empty, runs: [runId], conversations: fixtureSummaries([current]), dataPath: "/mock" },
      snapshot: current, history: current, snapshot_if_changed: { version: current.planningId, snapshot: current },
      get_planning_output: { planningId: body.planningId, role: "planner", content: body.offset ? "" : output,
        startOffset: body.offset ?? 0, nextOffset: size, totalBytes: size, complete: true, running: true },
      get_file_changes: fixtureFileChanges(body), repository_status: { repository: config.repository, valid: true },
      list_plannings: [], provider_auth: { providers: [], models: [], warning: null },
    };
    await route.fulfill({ json: { result: results[command] ?? {} } });
  });
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_streaming_behavior_v1", "followUp"));
    await page.goto(origin);
    await page.locator('[data-run-id="queue-race"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    const view = id => page.locator(".planning-activity").getByText("VIEWING " + id, { exact: true }).waitFor();
    await view("A");
    const original = "  Only this attempt  ";
    const data = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    await input.fill(original);
    await page.locator(".pane-bottom-chat input[type=file]").setInputFiles({
      name: "proof.gif", mimeType: "image/gif", buffer: Buffer.from(data, "base64"),
    });
    const preview = page.locator('.prompt-box-preview-img[alt="proof.gif"]');
    await expect(preview).toHaveCount(1);
    // Delay the real image conversion, not the submit callback. Record which
    // UUIDs existed before the first read, independently of HTTP correlation.
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL, uuid = crypto.randomUUID.bind(crypto);
      const issued = [];
      crypto.randomUUID = () => { const id = uuid(); issued.push(id); return id; };
      FileReader.prototype.readAsDataURL = function(file) {
        if (file.name !== "proof.gif") return read.call(this, file);
        FileReader.prototype.readAsDataURL = read;
        crypto.randomUUID = uuid;
        window.idsAtRead = issued;
        window.convert = () => read.call(this, file);
      };
    });
    const send = () => interrupt ? input.press("Alt+s") : page.locator(".pane-bottom-chat .prompt-box-send-btn").click();
    await send();
    await page.waitForFunction(() => !!window.convert);
    if (inFlight) {
      await page.evaluate(() => window.convert());
      await expect.poll(() => controls.length).toBe(1);
    }
    current = running("B", 2, current.events);
    await view("B");
    if (!inFlight) {
      assert.equal(controls.length, 0);
      await page.evaluate(() => window.convert());
      await expect(page.locator(".floating-error-banner")).toContainText("This action is out of date");
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue(original);
      await expect(preview).toHaveCount(1);
      await expect(page.locator(".planner-steer-list")).toHaveCount(0);
      assert.deepEqual(controls, []);
      assert.deepEqual(launches, []);
      assert.deepEqual(errors, []);
      return;
    }
    conflict.resolve();
    await expect(page.locator(".floating-error-banner")).toContainText("Planner attempt changed");
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue(original);
    await expect(preview).toHaveCount(1);
    await expect(page.locator(".planner-steer-list")).toHaveCount(0);
    assert.equal(controls.length, 1);
    const first = controls[0];
    assert.match(first.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok((await page.evaluate(() => window.idsAtRead)).includes(first.requestId));
    assert.deepEqual(first, { action: interrupt ? "interrupt_steer_planner" : "steer_planner", runId, planningId: "A",
      requestId: first.requestId, instruction: original.trim(), streamingBehavior: interrupt ? "steer" : "followUp",
      images: [{ type: "image", mimeType: "image/gif", name: "proof.gif", data }], compact: true, detail: "metadata" });

    // A new explicit submission is the only thing allowed to address B.
    await send();
    await expect.poll(() => controls.length).toBe(2);
    await expect(page.locator(".planner-steer-entry.submitting")).toHaveCount(1);
    const second = controls[1];
    assert.notEqual(second.requestId, first.requestId);
    assert.deepEqual(second, { ...first, planningId: "B", requestId: second.requestId });
    current = running("C", 5, [...current.events,
      { type: "planner_steer_submitted", sequence: 3, timestamp: 3, planning_id: "B", request_id: second.requestId,
        receipt_in_metadata: true, instruction: second.instruction, images: second.images },
      { type: "planner_steer_status", sequence: 4, timestamp: 4, planning_id: "B", request_id: second.requestId, status: "queued" }]);
    await view("C");
    await expect(page.locator(".planner-steer-list")).toHaveCount(0);
    replay.resolve();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await expect(preview).toHaveCount(0);
    await expect(page.locator(".chat-bubble-user", { hasText: original.trim() })).toHaveCount(0);
    await expect(page.locator(".floating-error-banner")).toHaveCount(0);
    assert.equal(controls.length, 2);
    assert.deepEqual(launches, []);
    assert.deepEqual(errors, []);
  } finally { conflict.resolve(); replay.resolve(); await context.close(); }
});

test("Planner shows generated tools immediately and moves a queued steer only when Pi consumes it", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/steer-live", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const initial = { ...runFixture("steer-live-run", 1, { approvalSequence: 1, turnOutcome: { status: "awaiting_approval", sequence: 1 } }), config, planType: "graph", phase: "awaiting_approval", approved: false, planningId: "old-plan",
    originalGoal: "Original goal", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "waiting", revision: 1, instruction: "", error: null } },
    plan: null, executions: [], events: [{ type: "created", sequence: 1, planning_id: "old-plan", timestamp: 1 }],
    paused: false, base: "", feedbackCounts: {} };
  let snapshot = initial, stream, requestId;
  const sentQueued = [];
  const emit = event => stream.write(`event: planner\ndata: ${JSON.stringify({ event })}\n\n`);
  onPlanStream = (_body, res) => {
    stream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: initial.runId, planningId: "new-plan" })}\n\n`);
    res.write(`event: route_decision\ndata: ${JSON.stringify({ planType: "graph" })}\n\n`);
    emit({ type: "message_start", message: { role: "assistant", content: [] } });
    emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "tool-one", toolName: "bash" } });
  };
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: initial, runs: [initial.runId], conversations: fixtureSummaries([initial]), repositoryInfo: { path: config.repository, name: "Steer", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": result = { version: String(snapshot.events.length), snapshot }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": case "list_files": case "list_skills": result = command === "list_plannings" ? [] : command === "list_files" ? { files: [] } : { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }],
        models: [{ provider: "test", id: "model", name: "Model", available: true, api: "mock", contextWindow: 1000,
          thinkingLevels: ["medium", "high"], thinkingLevelFallbacks: {} }], warning: null }; break;
      case "composer_models":
        snapshot = { ...snapshot, ...runFixture(snapshot.runId, 5, planningActivity),
          events: [...snapshot.events, { type: "conversation_models_updated", sequence: 5, timestamp: 5, nodes: [] }],
          modelConfig: { ...config, roleModels: { planner: body.settings } } };
        result = snapshot; break;
      case "composer_command":
        if (body.operation === "send_queued") sentQueued.push([body.runId, body.node, body.queuedMessageId, body.planningId]);
        result = ["withdraw", "send_queued"].includes(body.operation) ? { snapshot, planningId: "new-plan", messages: [] } : { instance: "live", commands: [] }; break;
      case "get_planning_output": {
        const text = assistant("OLD ANSWER"), from = body.offset ?? 0;
        result = { planningId: body.planningId, role: "planner", content: text.slice(from), startOffset: from,
          nextOffset: Buffer.byteLength(text), totalBytes: Buffer.byteLength(text), complete: true, running: false };
        break;
      }
      case "control": {
        assert.equal(body.action, "steer_planner");
        requestId = body.requestId;
        assert.match(requestId, /^[0-9a-f-]{36}$/);
        assert.equal(body.runId, initial.runId);
        assert.equal(body.planningId, "new-plan", "the committed old graph does not own the live revision");
        snapshot = { ...initial, ...runFixture(initial.runId, 3, planningActivity), planningId: "new-plan",
          planning: { runId: initial.runId, planningId: "new-plan", status: "running", roles: {}, createdAt: 2 },
          events: [...initial.events,
            { type: "planner_steer_submitted", sequence: 2, timestamp: 2, planning_id: "new-plan", receipt_in_metadata: true, request_id: requestId, instruction: body.instruction },
            { type: "planner_steer_status", sequence: 3, timestamp: 3, planning_id: "new-plan", request_id: requestId, status: "queued" }] };
        result = snapshot; break;
      }
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="steer-live-run"]').click();
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("FOLLOW UP"); await input.press("Enter");
    await page.getByText("Preparing call…", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-testid="tool-call-card"]').count(), 1);
    await input.fill("STEER WHILE TOOL RUNS"); await input.press("Enter");
    const tools = page.locator(".planner-steer-list .chat-bubble-tools");
    await expect(tools.locator(".chat-message-queue-status")).toHaveText("Queued");
    await expect(tools.locator(".chat-message-queue-btn")).toHaveCount(2);
    for (const arrow of await tools.locator(".chat-message-queue-btn").all()) await expect(arrow).toHaveCSS("opacity", "1");
    await expect(page.locator(".planner-steer-list .planner-steer-state")).toHaveCount(0);
    assert.equal(await page.locator(".planner-transcript .chat-bubble-user", { hasText: "STEER WHILE TOOL RUNS" }).count(), 0,
      "submission does not insert an unread message into the transcript");
    emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0,
      toolCall: { id: "tool-one", name: "bash", arguments: { command: "sleep 10" } } } });
    await page.getByText("Waiting to run…", { exact: true }).waitFor();
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "tool-one", name: "bash", arguments: { command: "sleep 10" } }] } });
    emit({ type: "tool_execution_start", toolCallId: "tool-one", toolName: "bash", args: { command: "sleep 10" } });
    await page.getByText("Running...", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-testid="tool-call-card"]').count(), 1);
    await input.press("Alt+s");
    await expect.poll(() => sentQueued).toEqual([[initial.runId, undefined, requestId, "new-plan"]]);
    emit({ type: "tool_execution_end", toolCallId: "tool-one", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "done" }], details: { exitCode: 0 } } });
    await page.getByText("Running...", { exact: true }).waitFor({ state: "detached" });
    const workingTop = () => page.locator(".working-indicator-inner").evaluate(el => el.getBoundingClientRect().top);
    const queuedTop = await workingTop();
    const delivered = { role: "user", piNPlannerSteerId: requestId, content: [{ type: "text", text: "STEER WHILE TOOL RUNS" }] };
    emit({ type: "message_start", piNRequestId: requestId, message: delivered });
    emit({ type: "message_end", piNRequestId: requestId, message: delivered });
    await page.locator(".planner-transcript .chat-bubble-user", { hasText: "STEER WHILE TOOL RUNS" }).waitFor();
    assert.equal(await page.locator(".chat-bubble-user", { hasText: "STEER WHILE TOOL RUNS" }).count(), 1);
    assert.equal(await page.locator(".planner-steer-list").count(), 0);
    assert.equal(await workingTop(), queuedTop, "moving a queued Planner steer inline must not shift Working");
    assert.equal(await page.getByText(/pi-n-steer-id/).count(), 0);
    // Durable command replies still carry the previous committed graph. They
    // must not erase nodes previewed by the ongoing Planner SSE stream.
    emit({ type: "tool_execution_start", toolCallId: "preview-node", toolName: "edit_graph",
      args: { nodes: [{ id: "preview", task: "Live draft task" }] } });
    emit({ type: "tool_execution_end", toolCallId: "preview-node", toolName: "edit_graph", isError: false,
      result: { content: [{ type: "text", text: 'Successfully created node "preview".' }], details: {} } });
    const graph = { nodes: [...initial.graph.nodes, { id: "preview", task: "Live draft task" }], edges: [] };
    const graphView = fixtureGraphView(graph, { layers: [["worker", "preview"]] });
    stream.write(`event: graph_preview\ndata: ${JSON.stringify({ graph, graphView, eventCursor: 4 })}\n\n`);
    const preview = page.locator('.graph-canvas .react-flow__node[data-id="preview"]');
    await preview.waitFor();
    await input.fill("/thinking high"); await input.press("Escape"); await input.press("Enter");
    await page.locator('.prompt-command-notice[role="status"]').waitFor();
    assert.equal(snapshot.modelConfig.roleModels.planner.thinkingLevel, "high");
    assert.equal(await preview.count(), 1, "model selection preserves the uncommitted graph");
    await input.press("Alt+q");
    await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat textarea").disabled);
    assert.equal(await preview.count(), 1, "queue withdrawal preserves the uncommitted graph");
    assert.deepEqual(errors, []);
  } finally { stream?.destroy(); onPlanStream = undefined; await context.close(); }
});

test("recovered Planner keeps repeated queued steers separate without stale controls after interruption", { timeout: 45_000 }, async () => {
  const id = "12345678-1234-4234-8234-123456789abc";
  const delivered = line({ type: "message_start", piNRequestId: id, message: { role: "user", piNPlannerSteerId: id,
    content: [{ type: "text", text: "REPEATED INSTRUCTION" }] } });
  let output = Buffer.from([
    line({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "ORIGINAL GOAL" }] } }),
    line({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "ORIGINAL GOAL" }] } }),
    line({ type: "tool_execution_start", toolCallId: "tool", toolName: "bash", args: { command: "long" } }),
    line({ type: "queue_update", steering: ["REPEATED INSTRUCTION"] }),
    delivered,
  ].join(""));
  let running = true;
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
    const from = body.offset ?? 0;
    return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content: output.subarray(from).toString(),
      startOffset: from, nextOffset: output.length, totalBytes: output.length, complete: true, running } } });
  });
  try {
    await page.goto(`${origin}/__steer-recovery`, { waitUntil: "domcontentloaded" });
    const queued = page.locator(".planner-steer-list .chat-message-queue-status");
    await expect(queued).toHaveText("Queued");
    await page.waitForFunction(() => document.querySelectorAll('.chat-bubble-user').length >= 3);
    assert.equal(await page.locator(".chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).count(), 2,
      "one consumed and one identical unread steer retain distinct identities");
    assert.equal(await page.locator(".planner-steer-list .chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).count(), 1);
    running = false;
    await page.goto(`${origin}/__steer-recovery?running=false`, { waitUntil: "domcontentloaded" });
    await page.locator(".planner-steer-list .chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).waitFor();
    await expect(page.locator(".planner-steer-list .planner-steer-state, .planner-steer-list .chat-message-queue-btn")).toHaveCount(0);
    await page.waitForFunction(() => document.querySelectorAll('.chat-bubble-user').length >= 3);
    assert.equal(await page.locator(".chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).count(), 2);
    assert.equal(await page.locator(".planner-steer-list .chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).count(), 1);
    // A paged window that begins with a steer identical to the goal must not
    // mistake that marked turn for the separately rendered header.
    output = Buffer.from(delivered);
    running = true;
    await page.goto(`${origin}/__steer-recovery?sameGoal=true`, { waitUntil: "domcontentloaded" });
    await expect(queued).toHaveText("Queued");
    await page.locator(".planning-activity .chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).waitFor();
    assert.equal(await page.locator(".planning-activity .chat-bubble-user", { hasText: "REPEATED INSTRUCTION" }).count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first-turn Planner handoff fills behind the live stream so a progress-only tail never flashes the user prompt", { timeout: 45_000 }, async () => {
  const goal = "LONG_OPENING_PROMPT_MARKER\n" + Array.from({ length: 18 }, (_, i) => `- Requirement line ${i}`).join("\n");
  const config = { repository: "/mock/handoff-tail", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: true };
  const empty = homeFixture();

  const planning = { planningId: "tail-plan", status: "success", createdAt: 2, runId: "tail-run", repository: config.repository, goal, roles: { planner: {} } };
  const done = { ...empty, ...runFixture("tail-run", 1, workerActivity), config, planType: "graph", phase: "running", approved: true, planningId: "tail-plan", planning,
    originalGoal: goal, graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] },
    nodes: { worker: { status: "running", revision: 1, instruction: "", error: null } },
    plan: { rootNodes: ["worker"], executionBatches: [["worker"]], terminals: ["worker"], warnings: [] },
    executions: [{ id: "ex", node: "worker", status: "running", revision: 1, attempt: 1, startedAt: 1, output: "", outputBytes: 0 }],
    events: [{ type: "created", sequence: 1, planning_id: "tail-plan", planning, timestamp: 1 }] };
  const rows = Array.from({ length: 30 }, (_, i) => `PLANNER_ROW_${i}: ` + "detail ".repeat(18));
  const olderBody = line({ type: "message_end", message: { role: "user", content: [{ type: "text", text: goal }] } }) +
    rows.map(text => assistant(text)).join("");
  const metadataTail = line({ type: "pi_n_context_usage", tokens: 1000, window: 500000 }) +
    line({ type: "agent_settled", aborted: false });
  const olderBytes = Buffer.from(olderBody), tailBytes = Buffer.from(metadataTail);
  const totalBytes = olderBytes.length + tailBytes.length;
  onPlanStream = (_body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
    res.write(`event: run_started\ndata: ${JSON.stringify({ runId: done.runId, planningId: done.planningId })}\n\n`);
    for (const text of rows) {
      res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_start", message: { role: "assistant", content: [] } } })}\n\n`);
      res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } } })}\n\n`);
      res.write(`event: planner\ndata: ${JSON.stringify({ event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } } })}\n\n`);
    }
    setTimeout(() => {
      res.write(`event: complete\ndata: ${completeFrame(done)}\n\n`);
      res.end();
    }, 300);
  };
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "plan_goal_stream") return route.continue();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [], conversations: [], repositoryInfo: { path: config.repository, name: "Tail", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = done; break;
      case "snapshot_if_changed": result = { version: "tail", snapshot: done }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = [planning]; break;
      case "get_planning": result = planning; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [], warning: null }; break;
      case "get_execution_output": result = { runId: body.runId, executionId: body.executionId, content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true, status: "running" }; break;
      case "get_planning_output": {
        if (body.before !== undefined) {
          await new Promise(resolve => setTimeout(resolve, 120));
          result = { planningId: body.planningId, role: "planner", content: olderBody,
            startOffset: 0, nextOffset: olderBytes.length, totalBytes, complete: false, running: false };
        } else if (body.tail) {
          result = { planningId: body.planningId, role: "planner", content: metadataTail,
            startOffset: olderBytes.length, nextOffset: totalBytes, totalBytes, complete: true, running: false };
        } else {
          // Terminal rechecks resume from the byte cursor, rather than replaying
          // the initial tail as a non-contiguous forward page.
          const bytes = Buffer.concat([olderBytes, tailBytes]);
          const startOffset = Math.min(body.offset ?? 0, totalBytes);
          result = { planningId: body.planningId, role: "planner", content: bytes.subarray(startOffset).toString(),
            startOffset, nextOffset: totalBytes, totalBytes, complete: true, running: false };
        }
        break;
      }
      default: result = {};
    }
    return route.fulfill({ json: { result } });
  });
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      window.promptVisibleDuringHandoff = 0;
      window.sawLiveOffscreen = false;
      window.samplingHandoff = true;
      const sample = () => {
        const scroll = document.querySelector(".initial-query-scroll");
        const prompt = document.querySelector(".chat-bubble-user");
        if (scroll && prompt && getComputedStyle(scroll).opacity === "1") {
          const sr = scroll.getBoundingClientRect(), pr = prompt.getBoundingClientRect();
          const overlap = Math.max(0, Math.min(pr.bottom, sr.bottom) - Math.max(pr.top, sr.top));
          if (overlap === 0 && document.querySelector(".planner-transcript")) window.sawLiveOffscreen = true;
          if (window.sawLiveOffscreen && overlap > 0) window.promptVisibleDuringHandoff += 1;
        }
        if (window.samplingHandoff) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true }).click();
    const input = page.locator(".landing-screen textarea");
    await input.fill(goal);
    await input.press("Enter");
    await page.locator(".planning-activity").getByText(rows.at(-1), { exact: true }).waitFor();
    await page.locator(".planner-transcript").waitFor({ state: "detached" });
    await page.waitForTimeout(250);
    const { sawLiveOffscreen, promptVisibleDuringHandoff } = await page.evaluate(() => {
      window.samplingHandoff = false;
      return { sawLiveOffscreen: window.sawLiveOffscreen, promptVisibleDuringHandoff: window.promptVisibleDuringHandoff };
    });
    assert.equal(sawLiveOffscreen, true, "live stream should scroll the opening prompt off-screen before completion");
    assert.equal(promptVisibleDuringHandoff, 0, "the opening prompt must not flash back into view during handoff");
    assert.deepEqual(errors, []);
  } finally { onPlanStream = undefined; await context.close(); }
});
