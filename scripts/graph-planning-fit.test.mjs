import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { homeFixture, runFixture } from "./fixtures/run-snapshot.ts";
import { completeFrame, fixtureEpoch, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureFileChanges } from "./fixtures/current-api.mjs";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

let server, browser, origin;
let planningResponse;
before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-graph-planning-fit",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "graph-planning-fixture", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url === "/api/plan_goal_stream") {
          res.setHeader("X-Pi-N-Instance", fixtureEpoch);
          for await (const _chunk of req) { /* Drain the request before streaming. */ }
          planningResponse = res;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write(": planning\n\n");
          return;
        }
        if (req.url !== "/__graph-planning") return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url,
          '<html><body><div id="root"></div><script type="module" src="/scripts/fixtures/graph-planning.tsx"></script></body></html>'));
      });
    } }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { planningResponse?.destroy(); await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

test("actual App: node results render before Planner completion; edges rearrange a visible, centered graph", { timeout: 45_000 }, async () => {
  const config = { repository: "/mock/live-graph", model: "test/model", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const empty = homeFixture();

  const goal = "Build a live topology";
  const runId = "live-graph";
  let snapshot = empty, textTimer, allowSnapshotPoll = true, providerAuthRequests = 0;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "no-preference" });
  await context.addInitScript(config => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: config.repository, path: config.repository, name: "Live graph", lastOpened: 1 }]));
  }, config);
  const errors = [];
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "plan_goal_stream") return route.continue();
    const body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: empty, runs: [], conversations: [], repositoryInfo: { path: config.repository, name: "Live graph", branch: "main", head: "", clean: true }, dataPath: "/mock" }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "extension_command": result = { instance: "standalone", commands: [] }; break;
      case "load_run": case "snapshot": case "history": result = snapshot; break;
      case "snapshot_if_changed": result = allowSnapshotPoll && snapshot.runId
        ? { version: String(snapshot.eventCursor), snapshot }
        : { version: body.version ?? "", snapshot: null, busy: true }; break;
      case "repository_status": result = { repository: config.repository, valid: true, error: null }; break;
      case "list_plannings": result = []; break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "provider_auth": providerAuthRequests++; result = { providers: [{ id: "test", name: "Test", configured: true, methods: [] }], models: [] }; break;
      default: errors.push(`Unexpected API: ${command}`); result = null;
    }
    try { await route.fulfill({ json: { result } }); } catch { /* A superseded poll can be aborted. */ }
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  const send = (type, data) => planningResponse.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const planner = event => send("planner", { event, raw: JSON.stringify(event) + "\n" });
  const startTool = (id, args) => planner({ type: "tool_execution_start", toolCallId: id, toolName: "edit_graph", args });
  // Tool results drive transcript cards. Only a sidecar preview supplies the
  // candidate graph and its layout, even when hooks complete out of order.
  let previewCursor = 0;
  const preview = (nodes, edges, layers) => {
    const graph = { nodes, edges };
    previewCursor = Math.max(previewCursor, snapshot.eventCursor) + 1;
    const projection = { graph, graphView: fixtureGraphView(graph, { layers }), eventCursor: previewCursor };
    send("graph_preview", projection);
    return projection;
  };
  const endTool = (id, isError = false) => planner({
    type: "tool_execution_end", toolCallId: id, toolName: "edit_graph", isError,
    result: {
      content: [{ type: "text", text: isError ? "Cannot apply this graph edit. The graph is unchanged." : "Successfully applied graph edit." }],
      details: {}, ...(isError ? { isError: true } : {}),
    },
  });
  const tool = (id, args, isError = false) => { startTool(id, args); endTool(id, isError); };
  const nodes = ["a", "b", "c"].map(name => ({ id: name, task: `Task ${name}` }));
  const edges = [{ from: "a", to: "b", feedback: false }, { from: "b", to: "c", feedback: false }];
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    const input = page.locator(".landing-screen textarea");
    await page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true }).click();
    await input.fill(goal); await input.press("Enter");
    for (let i = 0; !planningResponse && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(planningResponse, "Planner stream started");
    assert.equal(providerAuthRequests, 1, "Provider/Auth catalog is prefetched once in the background; the first Graph send starts independently");
    snapshot = { ...empty, ...runFixture(runId, 1, { active: true, live: true }), config, phase: "planning", planType: "graph",
      originalGoal: goal, graph: empty.graph, events: [{ sequence: 1, timestamp: 1, type: "planning_started", plan_type: "graph" }] };
    send("run_started", { runId });
    send("route_decision", { planType: "graph" });
    planner({ type: "message_start", message: { role: "assistant", content: [] } });
    textTimer = setInterval(() => planner({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Still planning. " } }), 50);

    // A rejected first mutation must not open an empty topology pane.
    tool("rejected-first", { nodes: [{ id: "ghost", task: "Invalid edit" }] }, true);
    await page.locator(".tool-call-card.error").first().waitFor();
    assert.equal(await page.locator(".graph-pane").count(), 0, "a failed node call does not open the pane");

    startTool("node-a", { nodes: [{ id: "a", task: "Task a" }] });
    // Only an accepted mutation opens the pane; a pending node call would
    // otherwise show an empty topology that may still fail validation.
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".graph-pane").count(), 0, "a pending node call does not open the pane");
    endTool("node-a");
    await page.locator(".tool-call-card.success").first().waitFor();
    // A successful edit can open the pane. Its raw arguments cannot create
    // a card until the authoritative preview arrives.
    await page.waitForFunction(() => {
      const pane = document.querySelector(".graph-pane");
      return pane && +getComputedStyle(pane).opacity > 0.99;
    });
    assert.equal(await page.locator(".react-flow__node").count(), 0, "an acknowledgement cannot supply the first graph");
    preview(nodes.slice(0, 1), [], [["a"]]);
    await assertFitted(page, [["a"]]);
    tool("node-bc", { nodes: nodes.slice(1) });
    await assertFitted(page, [["a"]]);
    preview(nodes, [], [["a", "b", "c"]]);
    await assertFitted(page, [["a", "b", "c"]]);
    assert.equal(planningResponse.writableEnded, false, "cards appear while the response is still open");
    assert.equal(await page.getByRole("button", { name: "Approve", exact: true }).count(), 0, "preview is not approval");

    await page.evaluate(() => {
      window.graphFrames = [];
      window.sampleGraph = true;
      const sample = () => {
        const flow = document.querySelector(".graph-canvas .react-flow");
        const elements = [...(flow?.querySelectorAll(".react-flow__node") ?? [])];
        if (flow && elements.length) {
          const rects = elements.map(node => node.getBoundingClientRect()), canvas = flow.getBoundingClientRect();
          const left = Math.min(...rects.map(r => r.left)), right = Math.max(...rects.map(r => r.right));
          const top = Math.min(...rects.map(r => r.top)), bottom = Math.max(...rects.map(r => r.bottom));
          window.graphFrames.push({ centerError: Math.max(Math.abs((left + right - canvas.left - canvas.right) / 2),
            Math.abs((top + bottom - canvas.top - canvas.bottom) / 2)),
            visible: elements.every(node => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })),
            opacity: [getComputedStyle(flow).opacity, getComputedStyle(flow.closest(".graph-pane")).opacity],
            hidden: elements.filter(node => !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
              .map(node => ({ id: node.dataset.id, visibility: getComputedStyle(node).visibility })),
            positions: rects.map(r => [r.left, r.top]) });
        }
        if (window.sampleGraph) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    tool("edges", { nodes: [{ id: "c", task: "Task c" }], edges });
    preview(nodes, edges, [["a"], ["b"], ["c"]]);
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    assert.equal(await page.locator(".react-flow__edge-path").count(), 2, "accepted edges render during planning");
    const frames = await page.evaluate(() => { window.sampleGraph = false; return window.graphFrames; });
    assert.ok(frames.every(frame => frame.visible), `edge rearrangement never hides existing cards: ${JSON.stringify(frames.filter(frame => !frame.visible).slice(0, 3))}`);
    assert.ok(frames.every(frame => frame.centerError < 8), `rearrangement stays centered: ${Math.max(...frames.map(f => f.centerError))}px`);
    assert.ok(new Set(frames.map(frame => JSON.stringify(frame.positions))).size > 3, "cards move through intermediate layouts, not a final-layout jump");
    assert.equal(planningResponse.writableEnded, false, "edge layout does not wait for Planner completion");

    // Redundant direct edges succeed with auto-removal and never enter the live preview.
    const successesBeforeRedundant = await page.locator(".tool-call-card.success").count();
    startTool("auto-pruned-redundant-edge", { edges: [{ from: "a", to: "c" }] });
    planner({ type: "tool_execution_end", toolCallId: "auto-pruned-redundant-edge", toolName: "edit_graph", isError: false,
      result: { content: [{ type: "text", text: "Edit succeeded; redundant direct dependency was automatically removed.\nAuto-removed 1 redundant direct dependency (already provided by indirect path):\na → c (via a → b → c)" }],
        details: { notes: ["Auto-removed 1 redundant direct dependency (already provided by indirect path):", "a → c (via a → b → c)"] } } });
    preview(nodes, edges, [["a"], ["b"], ["c"]]);
    await page.waitForFunction(count => document.querySelectorAll(".tool-call-card.success").length > count, successesBeforeRedundant);
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    assert.equal(await page.locator(".react-flow__edge-path").count(), 2, "Auto-removed redundant edges never enter the live preview");

    // A business tool's JSON is not a compiler response and cannot set layout.
    const successfulTools = await page.locator(".tool-call-card.success").count();
    planner({ type: "tool_execution_start", toolCallId: "business-plan", toolName: "bash", args: { command: "inspect business plan" } });
    planner({ type: "tool_execution_end", toolCallId: "business-plan", toolName: "bash", isError: false,
      result: { content: [{ type: "text", text: JSON.stringify({ plan: {
        executionBatches: [["c"], ["b"], ["a"]], rootNodes: ["c"], terminals: ["a"], warnings: [],
      } }) }], details: { exitCode: 0 } } });
    await page.waitForFunction(count => document.querySelectorAll(".tool-call-card.success").length > count, successfulTools);
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    assert.equal(await page.locator(".react-flow__edge-path").count(), 2, "Business output cannot change graph topology");

    // Result hooks may finish out of order even when graph writes are sequential.
    // TaskNode renders the task in the card body, not the heading (node ID).
    const taskBody = '.react-flow__node[data-id="a"] .task-node > p';
    const successesBeforeReordered = await page.locator(".tool-call-card.success").count();
    const errorsBeforeReordered = await page.locator(".tool-call-card.error").count();
    startTool("failed-before-updates", { nodes: [{ id: "rejected-in-batch" }] });
    startTool("older-task", { nodes: [{ id: "a", task: "ORDERED_OLD_TASK" }] });
    startTool("newer-task", { nodes: [{ id: "a", task: "ORDERED_NEW_TASK" }] });
    const older = preview([{ id: "a", task: "ORDERED_OLD_TASK" }, ...nodes.slice(1)], edges, [["a"], ["b"], ["c"]]);
    preview([{ id: "a", task: "ORDERED_NEW_TASK" }, ...nodes.slice(1)], edges, [["a"], ["b"], ["c"]]);
    endTool("newer-task");
    endTool("older-task");
    send("graph_preview", older);
    endTool("failed-before-updates", true);
    await page.waitForFunction(([successes, errors, body]) =>
      document.querySelectorAll(".tool-call-card.success").length >= successes + 2
      && document.querySelectorAll(".tool-call-card.error").length >= errors + 1
      && document.querySelector(body)?.textContent === "ORDERED_NEW_TASK",
    [successesBeforeReordered, errorsBeforeReordered, taskBody]);
    assert.equal(await page.locator(taskBody).textContent(), "ORDERED_NEW_TASK",
      "Late results (including a failed predecessor) must not hide or overwrite newer successful graph changes");
    assert.equal(await page.locator('.react-flow__node[data-id="rejected-in-batch"]').count(), 0);
    tool("restore-task", { nodes: [{ id: "a", task: "Task a" }] });
    preview(nodes, edges, [["a"], ["b"], ["c"]]);

    // Pi's validator coerces these raw arguments before execute, but SSE keeps
    // their original values. The live preview must match the accepted graph.
    tool("coerced-delete", { nodes: [{ id: "b", delete: "TRUE" }] });
    preview([nodes[0], nodes[2]], [], [["a", "c"]]);
    await assertFitted(page, [["a", "c"]]);
    assert.equal(await page.locator('.react-flow__node[data-id="b"]').count(), 0);
    assert.equal(await page.locator(".react-flow__edge-path").count(), 0);
    tool("restore-b", { nodes: [{ id: "b", task: "Task b" }], edges });
    preview(nodes, edges, [["a"], ["b"], ["c"]]);
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    tool("coerced-id", { nodes: [{ id: null, task: "Literal null identity" }], edges: [{ from: "c", to: null }] });
    preview([...nodes, { id: "null", task: "Literal null identity" }],
      [...edges, { from: "c", to: "null", feedback: false }], [["a"], ["b"], ["c"], ["null"]]);
    await assertFitted(page, [["a"], ["b"], ["c"], ["null"]]);
    tool("remove-coerced-id", { nodes: [{ id: null, delete: "1" }] });
    preview(nodes, edges, [["a"], ["b"], ["c"]]);
    await assertFitted(page, [["a"], ["b"], ["c"]]);

    tool("rejected", { nodes: [{ id: "phantom", task: "Invalid edit" }], edges: [{ from: "phantom", to: "missing" }] }, true);
    await page.waitForTimeout(850); // At least one durable empty-graph poll must not erase the preview.
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    assert.equal(await page.locator('.react-flow__node[data-id="phantom"]').count(), 0);
    clearInterval(textTimer);
    // Leave room for preview events omitted from this compact snapshot.
    snapshot = { ...snapshot, ...runFixture(runId, 20, { allow: ["approve"], approvalSequence: 20, turnOutcome: { status: "awaiting_approval", sequence: 20 } }), phase: "awaiting_approval", originalGoal: goal, graph: { nodes, edges },
      events: [...snapshot.events, { type: "created", sequence: 20, timestamp: 2 }],
      nodes: Object.fromEntries(nodes.map(node => [node.id, { status: "waiting" }])),
      plan: { executionBatches: [["a"], ["b"], ["c"]], rootNodes: ["a"], terminals: ["c"], warnings: [] } };
    planningResponse.end(`event: complete\ndata: ${completeFrame(snapshot)}\n\n`);
    await page.getByRole("button", { name: "Approve", exact: true }).waitFor();
    await assertFitted(page, [["a"], ["b"], ["c"]]);

    // Revise an unapproved draft whose saved plan still contains the old chain.
    // Polling that plan must not pin a live edge edit to obsolete execution batches.
    planningResponse = undefined;
    const followUp = page.locator(".pane-bottom-chat textarea");
    await followUp.fill("Remove the dependencies"); await followUp.press("Enter");
    for (let i = 0; !planningResponse && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(planningResponse, "revision stream started");
    send("run_started", { runId });
    tool("remove-edges", { edges: edges.map(edge => ({ ...edge, delete: true })) });
    await assertFitted(page, [["a"], ["b"], ["c"]]);
    preview(nodes, [], [["a", "b", "c"]]);
    await assertFitted(page, [["a", "b", "c"]]);
    await page.waitForTimeout(850);
    await assertFitted(page, [["a", "b", "c"]]);
    assert.equal(await page.locator(".react-flow__edge-path").count(), 0);
    snapshot = { ...snapshot, ...runFixture(runId, 30, { allow: ["approve"], approvalSequence: 30,
      turnOutcome: { status: "awaiting_approval", sequence: 30 } }),
      events: [...snapshot.events, { type: "graph_revised", sequence: 30, timestamp: 3 }],
      graph: { ...snapshot.graph, edges: [] },
      plan: { executionBatches: [["a", "b", "c"]], rootNodes: ["a", "b", "c"], terminals: ["a", "b", "c"], warnings: [] } };
    planningResponse.end(`event: complete\ndata: ${completeFrame(snapshot)}\n\n`);
    await assertFitted(page, [["a", "b", "c"]]);

    // A revision of an approved graph that is not executing must preview its
    // cards while the Planner stream is still open. Holding the whole approved
    // graph until completion hides accepted node edits for the entire turn.
    snapshot = { ...snapshot, ...runFixture(runId, 40, { turnOutcome: { status: "completed", sequence: 40 } }),
      events: [...snapshot.events, { type: "settled", sequence: 40, timestamp: 4 }], approved: true, phase: "completed" };
    await page.waitForFunction(() => {
      const labels = [...document.querySelectorAll("button")].map(button => button.textContent?.trim());
      return labels.includes("Pause") && !labels.includes("Approve");
    });
    // Only the explicit post-failure read may restore the graph; a durable poll
    // with an unchanged version must not be able to mask a lingering preview.
    allowSnapshotPoll = false;
    planningResponse = undefined;
    await followUp.fill("Add a verification node"); await followUp.press("Enter");
    for (let i = 0; !planningResponse && i < 100; i++) await page.waitForTimeout(20);
    assert.ok(planningResponse, "approved revision stream started");
    send("run_started", { runId });
    tool("add-d", { nodes: { id: "d", task: "Task d" } });
    const revised = [...nodes, { id: "d", task: "Task d" }];
    preview(revised, [], [["a", "b", "c", "d"]]);
    await assertFitted(page, [["a", "b", "c", "d"]]);
    assert.equal(planningResponse.writableEnded, false, "approved revision previews before Planner completion");
    // Work can start after the turn's snapshot: once the run is live, further
    // tool results must not replace the committed topology.
    snapshot = { ...snapshot, ...runFixture(runId, 50, { active: true, live: true, activity: ["nodeRunning"] }), phase: "running",
      nodes: { ...snapshot.nodes, a: { ...snapshot.nodes.a, status: "running" } } };
    const livePoll = page.waitForResponse(async response => {
      if (!response.url().endsWith("/snapshot_if_changed")) return false;
      try { return !!(await response.json()).result?.snapshot; } catch { return false; }
    });
    allowSnapshotPoll = true;
    await livePoll;
    await page.waitForTimeout(100);
    allowSnapshotPoll = false;
    tool("add-e", { nodes: { id: "e", task: "Task e" } });
    preview([...revised, { id: "e", task: "Task e" }], [], [["a", "b", "c", "d", "e"]]);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.react-flow__node[data-id="e"]').count(), 0,
      "a revision must not preview over work that started after it began");
    // A failed approved revision never commits: replace the preview with the
    // durable graph instead of leaving it until an unrelated snapshot changes.
    planningResponse.end(`event: error\ndata: ${JSON.stringify({ error: "Revision rejected" })}\n\n`);
    await page.waitForFunction(() => !document.querySelector('.react-flow__node[data-id="d"]'));
    await assertFitted(page, [["a", "b", "c"]]);
    assert.deepEqual(errors, []);
  } finally {
    clearInterval(textTimer); planningResponse?.destroy(); planningResponse = undefined;
    await context.close();
  }
});

const viewport = page => page.locator(".react-flow__viewport").evaluate(element => {
  const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
  return { x: matrix.e, y: matrix.f, zoom: matrix.a };
});

async function assertFitted(page, rows) {
  await page.evaluate(() => { window.lastFitSample = null; });
  await page.waitForFunction(rows => {
    const flow = document.querySelector(".graph-canvas .react-flow");
    if (!flow || +getComputedStyle(flow).opacity < 1 || +getComputedStyle(flow.closest(".graph-pane")).opacity < 0.99) return false;
    const elements = [...flow.querySelectorAll(".react-flow__node")];
    if (elements.length !== rows.flat().length || elements.some(node => !node.checkVisibility({ checkVisibilityCSS: true }))) return false;
    const rects = new Map(elements.map(node => [node.dataset.id, node.getBoundingClientRect()]));
    if (rows.flat().some(id => !rects.has(id))) return false;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].some(id => Math.abs(rects.get(id).top - rects.get(rows[i][0]).top) > 2)) return false;
      if (i && rects.get(rows[i][0]).top <= rects.get(rows[i - 1][0]).bottom) return false;
    }
    const bounds = [...rects.values()];
    const canvas = flow.getBoundingClientRect();
    const left = Math.min(...bounds.map(rect => rect.left)), right = Math.max(...bounds.map(rect => rect.right));
    const top = Math.min(...bounds.map(rect => rect.top)), bottom = Math.max(...bounds.map(rect => rect.bottom));
    if (left < canvas.left - 1 || right > canvas.right + 1 || top < canvas.top - 1 || bottom > canvas.bottom + 1 ||
        Math.abs((left + right - canvas.left - canvas.right) / 2) > 2 ||
        Math.abs((top + bottom - canvas.top - canvas.bottom) / 2) > 2) return false;
    const transform = getComputedStyle(flow.querySelector(".react-flow__viewport")).transform;
    if (window.lastFitSample?.transform !== transform) window.lastFitSample = { transform, since: performance.now() };
    return performance.now() - window.lastFitSample.since > 150;
  }, rows, { timeout: 10_000 });
  const automatic = await viewport(page);
  await page.locator(".react-flow__controls-fitview").click();
  await page.waitForTimeout(100);
  const manual = await viewport(page);
  assert.ok(Math.abs(automatic.x - manual.x) < 1 && Math.abs(automatic.y - manual.y) < 1 && Math.abs(automatic.zoom - manual.zoom) < 0.001,
    `automatic fit matches the Fit View button: ${JSON.stringify({ automatic, manual })}`);
}

async function waitForSettledGraph(page, count) {
  await page.evaluate(() => { window.lastGraphSample = null; });
  await page.waitForFunction(count => {
    const flow = document.querySelector(".graph-canvas .react-flow");
    const nodes = [...(flow?.querySelectorAll(".react-flow__node") ?? [])];
    if (!flow || +getComputedStyle(flow).opacity < 1 || nodes.length !== count ||
        nodes.some(node => !node.checkVisibility({ checkVisibilityCSS: true }))) return false;
    const sample = JSON.stringify([getComputedStyle(flow.querySelector(".react-flow__viewport")).transform,
      ...nodes.map(node => node.getBoundingClientRect().toJSON())]);
    if (window.lastGraphSample?.sample !== sample) window.lastGraphSample = { sample, since: performance.now() };
    return performance.now() - window.lastGraphSample.since > 200;
  }, count, { timeout: 10_000 });
}

async function assertFocused(page, ids) {
  await page.waitForFunction(ids => {
    const flow = document.querySelector(".graph-canvas .react-flow");
    const nodes = ids.map(id => flow?.querySelector(`.react-flow__node[data-id="${id}"]`));
    if (!flow || nodes.some(node => !node)) return false;
    const canvas = flow.getBoundingClientRect(), rects = nodes.map(node => node.getBoundingClientRect());
    const left = Math.min(...rects.map(rect => rect.left)), right = Math.max(...rects.map(rect => rect.right));
    const top = Math.min(...rects.map(rect => rect.top)), bottom = Math.max(...rects.map(rect => rect.bottom));
    return left >= canvas.left - 1 && right <= canvas.right + 1 && top >= canvas.top - 1 && bottom <= canvas.bottom + 1 &&
      Math.abs((left + right - canvas.left - canvas.right) / 2) < 2 &&
      Math.abs((top + bottom - canvas.top - canvas.bottom) / 2) < 2;
  }, ids, { timeout: 5000 });
  assert.ok(Math.abs((await viewport(page)).zoom - 0.3) < 0.001, "large graphs retain the whole-graph minimum zoom");
}

function assertSameViewport(actual, expected) {
  assert.ok(Math.abs(actual.x - expected.x) < 1 && Math.abs(actual.y - expected.y) < 1 && Math.abs(actual.zoom - expected.zoom) < 0.001,
    `expected the same viewport: ${JSON.stringify({ actual, expected })}`);
}

function mockGraphFixtureApi(context, errors, resolveExtra = () => null) {
  return routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "list_files": result = { files: [] }; break;
      case "list_skills": result = { skills: [] }; break;
      case "repository_status":
        result = { repository: body.repository, valid: true, error: null, ...(body.includeBranch && { branchStatus: null }) };
        break;
      default: result = await resolveExtra(command, body);
    }
    if (result === null) errors.push(`Unexpected API: ${command}`);
    await route.fulfill({ json: { result } });
  });
}

test("shared targets show distinct incoming arrows before hover and keep individual hover targets", { timeout: 25_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    const parents = ["a", "b", "c", "d", "e"];
    const targets = ["u", "v", "w", "x", "y", "z"];
    await page.evaluate(({ parents, targets }) => window.graphFixture.update({
      runId: "shared-path", phase: "awaiting_approval", originalGoal: "Preview dependencies",
      graph: {
        nodes: [...parents, ...targets].map(id => ({ id, task: id })),
        edges: parents.flatMap(from => targets.map(to => ({ from, to, feedback: false }))),
      },
    }, false), { parents, targets });
    await waitForSettledGraph(page, 11);
    const paths = page.locator(".react-flow__edge-path");
    assert.equal(await paths.count(), 30);
    const arrivals = await paths.evaluateAll(paths => paths.map(path => {
      const [from, , to] = JSON.parse(path.closest(".react-flow__edge").dataset.id);
      const { x, y } = path.getPointAtLength(path.getTotalLength());
      return { from, to, x, y, stroke: getComputedStyle(path).stroke };
    }));
    assert.equal(new Set(arrivals.map(edge => edge.stroke)).size, 1, "routing preserves the default dependency color");
    for (const target of targets) {
      const inputs = arrivals.filter(edge => edge.to === target).sort((a, b) => a.x - b.x);
      assert.deepEqual(inputs.map(edge => edge.from), parents);
      assert.ok(inputs.every((edge, i) => !i || edge.x - inputs[i - 1].x >= 24), "each parent gets a separate arrowhead");
      assert.equal(new Set(inputs.map(edge => edge.y)).size, 1);
    }
    await page.locator('.task-node[data-node-id="x"]').hover();
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge.chain-edge").length === 5);
    assert.equal(await page.locator(".react-flow__edge.chain-muted").count(), 25);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("seven incoming arrows stay centered with four detours and an aligned parent", { timeout: 25_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, reducedMotion: "reduce" });
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(() => {
      const roots = ["a", "b", "c", "d", "seed"];
      const near = ["left", "middle", "right"];
      window.graphFixture.update({
        runId: "centered-inputs", phase: "awaiting_approval", originalGoal: "Mixed fan-in",
        graph: {
          nodes: [...roots, ...near, "join"].map(id => ({ id, task: id })),
          edges: [
            ...near.map(to => ({ from: "seed", to, feedback: false })),
            ...[...roots.slice(0, 4), ...near].map(from => ({ from, to: "join", feedback: false })),
          ],
        },
      }, false);
    });
    await waitForSettledGraph(page, 9);
    const offsets = await page.evaluate(() => {
      const card = document.querySelector('.task-node[data-node-id="join"]').getBoundingClientRect();
      return [...document.querySelectorAll(".react-flow__edge-path")]
        .filter(path => JSON.parse(path.closest(".react-flow__edge").dataset.id)[2] === "join")
        .map(path => path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM()).x - card.left - card.width / 2)
        .sort((a, b) => a - b);
    });
    assert.equal(offsets.length, 7);
    assert.ok(offsets.every((x, i) => Math.abs(x + offsets[6 - i]) < 1), `asymmetric arrowheads: ${offsets}`);
    assert.ok(offsets.every((x, i) => !i || x - offsets[i - 1] > 5));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("crossing dependency tracks do not draw a direct connection between unrelated cards", { timeout: 25_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(() => window.graphFixture.update({
      runId: "crossing-paths", phase: "awaiting_approval", originalGoal: "Crossing tracks",
      graph: {
        nodes: ["a", "b", "c", "w", "x", "y"].map(id => ({ id, task: id })),
        edges: ["ax", "ay", "bw", "by", "cw", "cx"].map(([from, to]) => ({ from, to, feedback: false })),
      },
    }, false));
    await waitForSettledGraph(page, 6);
    const paths = page.locator(".react-flow__edge-path");
    assert.equal(await paths.count(), 6);
    const connected = await paths.evaluateAll(paths => {
      const edge = (source, target) => paths.find(path =>
        path.closest(".react-flow__edge").dataset.id === JSON.stringify([source, "dep", target]));
      const from = edge("b", "w").getPointAtLength(0);
      const incoming = edge("a", "x");
      const to = incoming.getPointAtLength(incoming.getTotalLength());
      if (Math.abs(from.x - to.x) > 1) return false;
      for (let y = from.y + 1; y < to.y; y++) {
        if (!paths.some(path => path.isPointInStroke({ x: from.x, y }))) return false;
      }
      return true;
    });
    assert.equal(connected, false, "b and x have no direct dependency");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("long graph node summaries fill the card without moving the footer", { timeout: 25_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(() => window.graphFixture.update({
      runId: "node-summaries", phase: "awaiting_approval",
      originalGoal: "Preview tasks", graph: { edges: [], nodes: [
        { id: "short", task: "Update the docs." },
        { id: "long", task: "Document the new behavior with examples and explain the defaults. ".repeat(8) },
      ] },
    }, false));
    await waitForSettledGraph(page, 2);
    const geometry = id => page.locator(`.task-node[data-node-id="${id}"]`).evaluate(card => {
      const summary = card.querySelector("p"), footer = card.querySelector(".node-footer");
      const lineHeight = parseFloat(getComputedStyle(summary).lineHeight);
      return { height: card.offsetHeight, lines: Math.round(summary.clientHeight / lineHeight),
        gap: footer.offsetTop - summary.offsetTop - summary.offsetHeight, lineHeight, footerTop: footer.offsetTop };
    });
    const short = await geometry("short"), long = await geometry("long");
    assert.equal(long.lines, 4, "long summaries use a fourth line before truncating");
    assert.ok(long.gap > 0 && long.gap < long.lineHeight, "the summary ends just above the status divider");
    assert.equal(long.height, short.height, "a longer summary does not resize a single-line-title card");
    assert.equal(long.footerTop, short.footerTop, "the footer stays aligned across cards");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const language of ["en", "zh"]) {
  test(`Merger rows use task spacing and replace bypass connections (${language})`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, reducedMotion: "reduce" });
    await context.addInitScript(language => localStorage.setItem("pi_n_language_v1", language), language);
    const errors = [];
    await mockGraphFixtureApi(context, errors);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    const graph = { nodes: ["a", "b", "join", "tail"].map(id => ({ id, task: `Task ${id}` })),
      edges: [{ from: "a", to: "join", feedback: false }, { from: "b", to: "join", feedback: false },
        { from: "join", to: "tail", feedback: false }] };
    const mergers = [["publish", "merger", "completed", { kind: "publication" }],
      ["join-helper", "merge:join", "running", { kind: "node", value: "join" }]]
      .map(([id, node, status, mergerTarget]) => ({ id, node, status, mergerTarget, revision: 1, attempt: 1, sessionId: id,
        worktree: "/mock", before: "base", after: null, output: "", outputBytes: 0, startedAt: 1, completedAt: status === "completed" ? 2 : null }));
    try {
      await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
      await page.waitForFunction(() => !!window.graphFixture);
      await page.evaluate(patch => window.graphFixture.update(patch, false), {
        runId: "merger-spacing", originalGoal: "Merge completed branches", phase: "running", approved: true, graph, mergers,
        nodes: Object.fromEntries(graph.nodes.map(({ id }) => [id, { status: ["a", "b"].includes(id) ? "completed" : "waiting",
          revision: 1, head: id === "a" ? "ha" : id === "b" ? "hb" : null, instruction: "", error: null }])),
        batchHandoff: { recoveryExecutionIds: [], consumers: ["join"] },
        publicationView: { producers: ["a", "b"], consumers: ["join"], handoff: true },
        publication: { repository: "/mock", heads: ["ha", "hb"], status: "completed", head: "hc", error: null, startedAt: 1, completedAt: 2 },
      });
      await waitForSettledGraph(page, 6);
      const rows = await page.evaluate(() => ["a", "merger:publication", "merger:join", "join", "tail"].map(id => {
        const card = document.querySelector(`.task-node[data-card-id="${id}"]`);
        const rect = card.getBoundingClientRect();
        return { width: rect.width, top: rect.top, bottom: rect.bottom, center: (rect.top + rect.bottom) / 2 };
      }));
      const pitch = rows[1].center - rows[0].center;
      for (let index = 1; index < rows.length; index++) {
        assert.ok(Math.abs(rows[index].width - rows[0].width) < 1, "tasks and Mergers share card width");
        assert.ok(rows[index].top > rows[index - 1].bottom, "adjacent cards never overlap");
        assert.ok(Math.abs(rows[index].center - rows[index - 1].center - pitch) < 1, "every row uses the same spacing");
      }
      const edgeIds = () => page.locator(".react-flow__edge").evaluateAll(edges => edges.map(edge => edge.dataset.id).sort());
      assert.deepEqual(await edgeIds(), ["publication:a->merger", "publication:b->merger", "merger:join->join",
        JSON.stringify(["merger:publication", "dep", "merger:join"]), JSON.stringify(["join", "dep", "tail"])].sort());
      await page.evaluate(() => window.graphFixture.update({ mergers: [] }, false));
      await waitForSettledGraph(page, 4);
      assert.deepEqual(await edgeIds(), graph.edges.map(edge => JSON.stringify([edge.from, "dep", edge.to])).sort());
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("publication Merger waits for its recorded objective instead of showing the global goal", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  let releasePrompt, markRequested;
  const gate = new Promise(resolve => { releasePrompt = resolve; });
  const requested = new Promise(resolve => { markRequested = resolve; });
  const errors = [];
  await mockGraphFixtureApi(context, errors, async (command, body) => {
    if (command === "get_merger_prompt") {
      markRequested();
      await gate;
      return { prompt: "DOWNSTREAM_QA_WORKSPACE_OBJECTIVE" };
    }
    if (command === "get_execution_output") {
      return { runId: body.runId, executionId: body.executionId, content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: true, status: "completed" };
    }
    return null;
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(() => window.graphFixture.update({
      runId: "handoff-objective", phase: "running", approved: true,
      originalGoal: "GLOBAL_USER_REQUEST_ONLY_FOR_FINAL_PUBLICATION", graph: {
        nodes: [{ id: "producer", task: "Implement the branch" }, { id: "qa", task: "Integrate and verify" }],
        edges: [{ from: "producer", to: "qa", feedback: false }] },
      nodes: { producer: { status: "completed", revision: 1, head: "parent", instruction: "", error: null },
        qa: { status: "waiting", revision: 1, head: null, instruction: "", error: null } },
      publicationView: { producers: ["producer"], consumers: ["qa"], handoff: true },
      mergers: [{ id: "historical-handoff", node: "merger", mergerTarget: { kind: "publication" }, revision: 1, attempt: 1, sessionId: "historical-handoff",
        status: "completed", worktree: "/mock", before: "parent", after: "merged", output: "", outputBytes: 0, startedAt: 1, completedAt: 2 }],
    }, false));
    await waitForSettledGraph(page, 3);
    await page.locator('.react-flow__node[data-id="merger:publication"]').click();
    await requested;
    const task = page.locator(".node-task-card");
    await task.waitFor();
    assert.ok(!(await task.innerText()).includes("GLOBAL_USER_REQUEST_ONLY_FOR_FINAL_PUBLICATION"));
    releasePrompt();
    await task.getByText("DOWNSTREAM_QA_WORKSPACE_OBJECTIVE", { exact: true }).waitFor();
    assert.ok(!(await task.innerText()).includes("GLOBAL_USER_REQUEST_ONLY_FOR_FINAL_PUBLICATION"));
    assert.deepEqual(errors, []);
  } finally { releasePrompt(); await context.close(); }
});

test("literal task IDs and colliding Merger cards open separate conversations", { timeout: 35_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "MERGER_LOG" }] } }) + "\n";
  await mockGraphFixtureApi(context, errors, (command, body) => {
    if (command === "get_merger_prompt") return { runId: body.runId, executionId: body.executionId, prompt: `PROMPT_${body.executionId}` };
    if (command === "get_execution_output") {
      return { runId: body.runId, executionId: body.executionId, content: output, startOffset: 0,
        nextOffset: Buffer.byteLength(output), totalBytes: Buffer.byteLength(output), complete: true, status: "failed" };
    }
    return null;
  });
  const page = await context.newPage();
  page.on("pageerror", error => { errors.push(String(error)); console.error(error.stack); });
  const taskIds = ["join", "publication", "merger:join", "merger:publication", "merger"];
  const graph = { nodes: taskIds.map(id => ({ id, task: `TASK_${id}` })),
    edges: [{ from: "join", to: "publication", feedback: false }] };
  const mergers = [["join-helper", "merge:join", { kind: "node", value: "join" }],
    ["publication-helper", "merge:publication", { kind: "node", value: "publication" }],
    ["publish-helper", "merger", { kind: "publication" }]]
    .map(([id, node, mergerTarget]) => ({ id, node, mergerTarget, status: "failed", revision: 1, attempt: 1, sessionId: id,
      worktree: "/mock", before: "", after: null, output: "", outputBytes: Buffer.byteLength(output), startedAt: 1, completedAt: 2 }));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(patch => window.graphFixture.update(patch, false), { runId: "literal-identities", phase: "completed", approved: true,
      originalGoal: "Literal identities", graph, mergers,
      publicationView: { producers: ["publication"], consumers: [], handoff: false }, nodes: Object.fromEntries(taskIds.map(id => [id, { status: "waiting", revision: 1, head: null, instruction: "", error: null }])) });
    await waitForSettledGraph(page, 8);
    await page.getByRole("button", { name: "Fit View", exact: true }).click();
    const renderedIds = await page.locator(".react-flow__node").evaluateAll(nodes => nodes.map(node => node.dataset.id));
    assert.equal(new Set(renderedIds).size, renderedIds.length);
    for (const id of ["merger:join", "merger:publication"]) {
      await page.locator(`.react-flow__node[data-id="${id}"]`).click();
      await page.locator(".node-task-card").getByText(`TASK_${id}`, { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Edit task directive", exact: true }).count(), 1);
      await page.locator(".back-to-query-btn").click();
    }
    for (const [executionId, cardId] of [["join-helper", "merger:join#"], ["publication-helper", "merger:publication##"], ["publish-helper", "merger:publication#"]]) {
      await page.locator(`.react-flow__node[data-id="${cardId}"]`).click();
      await page.locator(".node-task-card").getByText(`PROMPT_${executionId}`, { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Edit task directive", exact: true }).count(), 0);
      await page.locator(".back-to-query-btn").click();
    }
    const literalAndHelper = page.locator(".react-flow__node").filter({ has: page.getByText("merger", { exact: true }) });
    assert.equal(await literalAndHelper.count(), 4, "literal task label and all helper labels are rendered");
    assert.equal(await page.locator('.task-node[data-node-id="merger"]').count(), 1);
    await page.locator('.task-node[data-node-id="merger"]').click();
    await page.locator(".node-task-card").getByText("TASK_merger", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Edit task directive", exact: true }).count(), 1);
    await page.locator(".back-to-query-btn").click();
    const helper = page.locator('.react-flow__node[data-id="merger:join#"]');
    assert.equal(await helper.locator('.task-node[data-node-kind="merger"] .node-heading strong').innerText(), "merger");
    await helper.click();
    await page.locator(".node-task-card").getByText("PROMPT_join-helper", { exact: true }).waitFor();
    // Adding a task may reclaim a helper's old card ID. Keep the selected
    // helper conversation by execution ID while moving its card.
    const previousHelperId = await helper.getAttribute("data-id");
    const nextGraph = { ...graph, nodes: [...graph.nodes, { id: previousHelperId, task: "TASK_CLAIMANT" }] };
    await page.evaluate(patch => window.graphFixture.update(patch, false), { graph: nextGraph,
      nodes: Object.fromEntries(nextGraph.nodes.map(node => [node.id, { status: "waiting", revision: 1, head: null, instruction: "", error: null }])) });
    await waitForSettledGraph(page, 9);
    const movedHelper = page.locator('.react-flow__node[data-id="merger:join##"]');
    await movedHelper.waitFor();
    await page.locator(".node-task-card").getByText("PROMPT_join-helper", { exact: true }).waitFor();
    await page.locator(`.react-flow__node[data-id="${previousHelperId}"]`).click();
    await page.locator(".node-task-card").getByText("TASK_CLAIMANT", { exact: true }).waitFor();

    // Once the input is retired, neither its old helper nor a different
    // task that reclaimed the card spelling may keep this selection.
    await movedHelper.click();
    await page.locator(".node-task-card").getByText("PROMPT_join-helper", { exact: true }).waitFor();
    await page.evaluate(() => window.graphFixture.update({
      executionHistory: { retiredIds: ["join-helper"], editSequences: [], removedInputSequences: [], prefixes: [] },
    }, false));
    await movedHelper.waitFor({ state: "detached" });
    await page.locator(".node-task-card").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(await page.locator(".task-node.selected").count(), 0);

    // A literal node can also take over the publication card's old ID.
    // The publication keeps its own prompt until the user selects the task.
    const oldPublication = "merger:publication#";
    await page.locator(`.react-flow__node[data-id="${oldPublication}"]`).click();
    await page.locator(".node-task-card").getByText("PROMPT_publish-helper", { exact: true }).waitFor();
    const withClaimant = { ...nextGraph, nodes: [...nextGraph.nodes, { id: oldPublication, task: "NEW_TASK" }] };
    await page.evaluate(graph => window.graphFixture.update({ graph }, false), withClaimant);
    const literalPublication = page.locator(`.task-node[data-node-id="${oldPublication}"]`);
    await literalPublication.waitFor();
    assert.equal(await page.locator(".node-task-card").getByText("PROMPT_publish-helper", { exact: true }).count(), 1);
    await literalPublication.click();
    await page.locator(".node-task-card").getByText("NEW_TASK", { exact: true }).waitFor();
    await page.evaluate(graph => window.graphFixture.update({ graph }, false), nextGraph);
    await literalPublication.waitFor({ state: "detached" });
    await page.locator(".node-task-card").waitFor({ state: "detached", timeout: 3000 });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("prototype-like and Unicode task IDs remain literal in the graph UI", { timeout: 25_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  const ids = ["__proto__", "constructor", "toString", "阶段"];
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(ids => {
      const graph = { nodes: ids.map(id => ({ id, task: `TASK_${id}` })), edges: [] };
      window.graphFixture.update({ runId: "prototype-identities", originalGoal: "Literal IDs", phase: "completed", approved: true, graph,
        nodes: Object.fromEntries(ids.map(id => [id, { status: "waiting", revision: 1, head: null, instruction: "", error: null }])) }, false);
    }, ids);
    await waitForSettledGraph(page, ids.length);
    const rendered = await page.locator(".react-flow__node").evaluateAll(nodes => nodes.map(node => node.dataset.id));
    assert.deepEqual(new Set(rendered).size, ids.length);
    for (const id of ids) assert.equal(await page.locator(`.task-node[data-node-id="${id}"]`).count(), 1);
    await page.locator('.react-flow__node[data-id="__proto__"]').click();
    await page.locator(".node-task-card").getByText("TASK___proto__", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Edit task directive", exact: true }).count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const collision of [
  { label: "publication", taskId: "merger", mergerTarget: { kind: "publication" }, mergerNode: "merger", helperCard: "merger:publication" },
  { label: "node-composition", taskId: "merge:join", mergerTarget: { kind: "node", value: "join" }, mergerNode: "merge:join", helperCard: "merger:join" },
  // Neither the display label nor the card spells the target. Only the
  // typed backend mapping can connect these two while isolating the task.
  { label: "opaque", taskId: "planner", mergerTarget: { kind: "node", value: "join" }, mergerNode: "planner", helperCard: "card-12" },
]) {
  test(`${collision.label} Merger history stays separate from task ${collision.taskId}`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const errors = [];
    const output = text => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\\n";
    const executions = [
      { id: "task-execution", node: collision.taskId, status: "completed", revision: 1, attempt: 1, sessionId: "task-session",
        worktree: "/mock", before: "", after: "", startedAt: 1, completedAt: 2, output: "" },
      { id: "merger-execution", node: collision.mergerNode, mergerTarget: collision.mergerTarget, status: "completed", revision: 1, attempt: 1, sessionId: "merger-session",
        worktree: "/mock", before: "", after: "", startedAt: 3, completedAt: 4, output: "" },
    ];
    const graphNodes = [{ id: collision.taskId, task: `TASK_${collision.taskId}` },
      ...(collision.mergerTarget.kind === "node" ? [{ id: "join", task: "TARGET_join" }] : [])];
    const graph = { nodes: graphNodes, edges: [] };
    const workbench = { ...homeFixture().workbench, graphView: {
      layers: [graphNodes.map(node => node.id)],
      mergerCards: [{ id: collision.helperCard, target: collision.mergerTarget }],
      ...(collision.mergerTarget.kind === "publication" && {
        publication: { producers: [collision.taskId], consumers: [], handoff: false },
      }),
    } };
    const taskExecution = executions[0], mergerExecution = executions[1];
    const events = [
      { type: "started", sequence: 1, timestamp: 1, execution: taskExecution, message_sequences: [] },
      { type: "merger_started", sequence: 2, timestamp: 3, execution: mergerExecution },
      { type: "steered", sequence: 3, timestamp: 4, node: collision.taskId, execution_id: taskExecution.id, request_id: "task-message", instruction: "TASK_ONLY_STEER" },
      { type: "steered", sequence: 4, timestamp: 5, node: collision.mergerNode, execution_id: mergerExecution.id, request_id: "merger-message", instruction: "MERGER_ONLY_STEER" },
    ];
    await mockGraphFixtureApi(context, errors, (command, body) => {
      if (command === "get_merger_prompt") return { runId: body.runId, executionId: body.executionId, prompt: "MERGER_PROMPT" };
      if (command === "get_execution_output") {
        const content = output(body.executionId === taskExecution.id ? "TASK_RESPONSE" : "MERGER_RESPONSE");
        return { runId: body.runId, executionId: body.executionId, content,
          startOffset: 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, status: "completed" };
      }
      return null;
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
      await page.waitForFunction(() => !!window.graphFixture);
      await page.evaluate(({ graph, executions, mergers, events, taskId, workbench }) => window.graphFixture.update({
        runId: "conversation-identity", originalGoal: "Conversation identity", phase: "completed", approved: true, graph,
        nodes: { [taskId]: { status: "completed", revision: 1, head: "", instruction: "", error: null },
          ...(graph.nodes.some(node => node.id === "join") ? { join: { status: "completed", revision: 1, head: "", instruction: "", error: null } } : {}) },
        executions: [executions[0]], mergers: [mergers[0]], events, workbench,
      }, false), { graph, executions, mergers: [mergerExecution], events, taskId: collision.taskId, workbench });
      await waitForSettledGraph(page, graphNodes.length + 1);
      await page.locator(`.react-flow__node[data-id="${collision.taskId}"]`).click();
      const taskPane = page.locator(".chat-messages-stream");
      await taskPane.getByText("TASK_ONLY_STEER", { exact: true }).waitFor();
      assert.equal(await taskPane.getByText("MERGER_ONLY_STEER", { exact: true }).count(), 0,
        "a Merger steer must not leak into the same-spelled task conversation");
      await page.locator(`.react-flow__node[data-id="${collision.helperCard}"]`).click();
      const mergerPane = page.locator(".chat-messages-stream");
      await mergerPane.getByText("MERGER_ONLY_STEER", { exact: true }).waitFor();
      assert.equal(await mergerPane.getByText("TASK_ONLY_STEER", { exact: true }).count(), 0,
        "a task steer must not leak into the same-spelled Merger conversation");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("graph inspection keeps full cards across zoom levels, dependency focus and status filters", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  page.setDefaultTimeout(4000);
  const update = patch => page.evaluate(patch => window.graphFixture.update(patch, false), patch);
  const graph = { nodes: Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, task: `Task ${i}` })),
    edges: [{ from: "n0", to: "n1", feedback: false }, { from: "n1", to: "n2", feedback: false }, { from: "n2", to: "n0", feedback: true }] };
  const node = id => page.locator(`.react-flow__node[data-id="${id}"]`);
  const filter = page.getByRole("combobox", { name: "Filter by status" });
  const options = page.getByRole("listbox", { name: "Filter by status" });
  const chooseStatus = async name => {
    await filter.click();
    await options.getByRole("option", { name, exact: true }).click();
    assert.equal(await filter.getAttribute("aria-expanded"), "false");
    assert.equal(await filter.textContent(), name);
  };
  const exec = { id: "exec", node: "n39", revision: 1, attempt: 1, status: "running", startedAt: Date.now() - 2000, completedAt: null,
    metrics: { activeTools: { call: "bash" }, usage: { input: 1000, output: 1250 } } };
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await update({ runId: "inspection", originalGoal: "Inspect branches", graph, phase: "running", approved: true, nodes: { n39: { status: "running" } }, executions: [exec] });
    await waitForSettledGraph(page, 40);
    assert.ok((await viewport(page)).zoom < 0.75);
    assert.equal(await page.locator(".task-node .node-footer").count(), 40);
    assert.equal(await node("n39").locator("p").innerText(), "Task 39");
    assert.doesNotMatch(await node("n39").innerText(), /Current tool|bash|Git ·|Token|2\.25k/);
    const cardHeight = await node("n39").locator(".task-node").evaluate(card => card.offsetHeight);
    assert.equal(await node("n2").locator('[title="Task 2"]').count(), 0);
    const feedbackPath = page.locator(".feedback-edge .react-flow__edge-path");
    const animation = () => feedbackPath.evaluate(path => getComputedStyle(path).animationName);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.equal(await animation(), "none", "an unrelated running node leaves the feedback route idle");
    const reviewer = { status: "dirty", feedbackContinuation: { sender: true, target: "n0", dispatched: false } };
    await update({ nodes: { n0: { status: "running" }, n2: reviewer } });
    await page.locator(".feedback-edge.animated").waitFor();
    assert.equal(await animation(), "feedback-flow");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await animation(), "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await update({ nodes: { n0: { status: "completed" }, n2: reviewer, n39: { status: "running" } } });
    await page.locator(".feedback-edge:not(.animated)").waitFor();
    assert.equal(await animation(), "none", "the route stops as soon as its repair finishes");

    const controls = page.locator(".graph-inspection-controls");
    await controls.evaluate(panel => {
      panel.addEventListener("transitionend", event => {
        if (event.target.matches(".graph-status-chevron") && event.propertyName === "transform") {
          panel.dataset.arrowTransform = getComputedStyle(event.target).transform;
        }
        if (event.target.matches(".graph-status-list") && event.propertyName === "opacity") {
          panel.dataset.listOpacity = getComputedStyle(event.target).opacity;
        }
      });
    });
    await filter.click();
    await options.getByRole("option", { name: "All statuses", selected: true }).waitFor();
    await page.waitForFunction(() => {
      const { arrowTransform, listOpacity } = document.querySelector(".graph-inspection-controls").dataset;
      return arrowTransform === "matrix(-1, 0, 0, -1, 0, 0)" && listOpacity === "1";
    });
    await filter.press("Escape");
    assert.equal(await filter.getAttribute("aria-expanded"), "false");
    await page.waitForFunction(() => {
      const { arrowTransform, listOpacity } = document.querySelector(".graph-inspection-controls").dataset;
      return arrowTransform === "none" && listOpacity === "0";
    });

    await page.emulateMedia({ reducedMotion: "reduce" });
    await filter.press("ArrowDown");
    assert.equal(await filter.locator(".graph-status-chevron").evaluate(el => getComputedStyle(el).transitionDuration), "0s");
    // The splitter owns the first 6px of the canvas.
    const clickEmptyPane = () => page.locator(".react-flow__pane").click({ position: { x: 16, y: 5 } });
    await clickEmptyPane();
    assert.equal(await filter.getAttribute("aria-expanded"), "false");
    await filter.press("ArrowDown");
    await filter.press("ArrowDown");
    assert.equal(await filter.getAttribute("aria-activedescendant"), await options.getByRole("option", { name: "Running" }).getAttribute("id"));
    await filter.press("Enter");
    assert.equal(await filter.textContent(), "Running");
    assert.deepEqual(await filter.evaluate(button => {
      const style = getComputedStyle(button);
      return [document.activeElement === button, style.borderTopWidth, style.outlineStyle];
    }), [true, "0px", "none"]);
    await waitForSettledGraph(page, 1);
    assert.ok((await viewport(page)).zoom > 0.75);
    assert.equal(await node("n39").locator(".task-node").evaluate(card => card.offsetHeight), cardHeight);
    assert.doesNotMatch(await node("n39").innerText(), /Current tool|bash|Git ·|Token|2\.25k/);
    await chooseStatus("Completed");
    await waitForSettledGraph(page, 1);
    assert.equal(await node("n0").count(), 1);
    const head = "abcdef1234567890";
    await update({ nodes: { n39: { status: "completed" } }, executions: [{ ...exec, status: "completed", after: head,
      completedAt: exec.startedAt + 5000, metrics: { ...exec.metrics, commit: { head, subject: "Fix pagination" } } }] });
    await waitForSettledGraph(page, 1);
    assert.doesNotMatch(await node("n39").innerText(), /Git ·|abcdef12|Fix pagination|Token|2\.25k/);
    assert.equal(await node("n39").locator(".node-duration").innerText(), "5s");
    const smallGraph = { ...graph, nodes: graph.nodes.slice(0, 4) };
    await update({ graph: smallGraph, nodes: { n0: { status: "completed" }, n1: { status: "waiting" },
      n2: { status: "waiting" }, n3: { status: "blocked" } }, executions: [] });
    await chooseStatus("Waiting");
    await waitForSettledGraph(page, 2);
    assert.equal(await node("n1").locator(".task-node.waiting").count(), 1);
    assert.equal(await node("n2").locator(".task-node.waiting").count(), 1);
    assert.deepEqual(await page.locator(".react-flow__edge").evaluateAll(edges => edges.map(edge => edge.dataset.id)),
      [JSON.stringify(["n1", "dep", "n2"])]);
    await update({ nodes: { n0: { status: "completed" }, n1: { status: "running" },
      n2: { status: "completed" }, n3: { status: "blocked" } } });
    await page.getByText("No nodes match this status").waitFor();
    await update({ phase: "awaiting_approval", approved: false, nodes: { n0: { status: "completed" },
      n1: { status: "waiting" }, n2: { status: "waiting" }, n3: { status: "blocked" } } });
    await waitForSettledGraph(page, 2);
    assert.equal(await node("n1").locator(".task-node.waiting").count(), 1);
    assert.equal(await node("n2").locator(".task-node.waiting").count(), 1);
    await chooseStatus("All statuses");
    await waitForSettledGraph(page, 4);

    const unrelatedOpacity = () => node("n3").evaluate(card => getComputedStyle(card).opacity);
    await node("n1").hover();
    assert.equal(await page.locator(".feedback-edge.chain-edge").count(), 1);
    assert.equal(await unrelatedOpacity(), "1", "hovering shows the path without dimming other cards");
    await node("n1").click();
    await filter.hover();
    assert.equal(await page.locator(".react-flow__node.chain-node").count(), 3);
    assert.equal(await page.locator(".feedback-edge.chain-edge").count(), 1);
    const selectedOpacity = await unrelatedOpacity();
    await node("n3").hover();
    assert.equal(await page.locator(".feedback-edge.chain-muted").count(), 1);
    assert.equal(await page.locator(".react-flow__node.chain-node").count(), 3);
    assert.equal(await unrelatedOpacity(), selectedOpacity, "previewing another path keeps the selected card styling steady");
    await filter.hover();
    assert.equal(await page.locator(".feedback-edge.chain-edge").count(), 1);
    await clickEmptyPane();
    assert.equal(await page.locator(".chain-muted").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Fit View prioritizes current running cards only when the graph cannot fit", { timeout: 35_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  const update = patch => page.evaluate(patch => window.graphFixture.update(patch, false), patch);
  const state = status => ({ status, revision: 1, head: null, instruction: "", error: null });
  const fit = () => page.getByRole("button", { name: "Fit View", exact: true }).click();
  const nodes = Array.from({ length: 24 }, (_, i) => ({ id: `n${i}`, task: `Task ${i}` }));
  const graph = edges => ({ nodes, edges });
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await update({ runId: "horizontal-fit", originalGoal: "Large viewport regression", phase: "running", approved: true, graph: graph([]), nodes: {} });
    await waitForSettledGraph(page, 24);
    await fit(); await page.waitForTimeout(100);
    const wholeGraph = await viewport(page);

    // A status update alone does not recenter; an explicit fit uses the latest status.
    await update({ nodes: { n23: state("running") } });
    await page.locator('.react-flow__node[data-id="n23"] .task-node.running').waitFor();
    await page.waitForTimeout(250);
    assertSameViewport(await viewport(page), wholeGraph);
    await fit();
    await assertFocused(page, ["n23"]);

    // A distant running card must not make the camera center on empty space;
    // favor the two nearby cards instead of the first isolated one.
    const previous = await viewport(page);
    await update({ nodes: { n1: state("running"), n22: state("running"), n23: state("running") } });
    await page.locator('.react-flow__node[data-id="n1"] .task-node.running').waitFor();
    await page.waitForTimeout(200);
    assertSameViewport(await viewport(page), previous);
    await fit();
    await assertFocused(page, ["n22", "n23"]);

    await update({ nodes: { n1: state("running"), n22: state("completed"), n23: state("completed") } });
    await page.locator('.react-flow__node[data-id="n23"] .task-node.completed').waitFor();
    await page.getByRole("button", { name: "Fit View", exact: true }).press("Enter");
    await assertFocused(page, ["n1"]);
    await update({ nodes: { n1: state("completed") } });
    await page.locator('.react-flow__node[data-id="n1"] .task-node.completed').waitFor();
    await fit(); await page.waitForTimeout(100);
    assertSameViewport(await viewport(page), wholeGraph);

    // Repeat with vertical overflow and an independently running publication Merger.
    const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, feedback: false }));
    await update({ runId: "vertical-fit", graph: graph(edges), nodes: { n23: state("running") } });
    await waitForSettledGraph(page, 24);
    await fit(); await assertFocused(page, ["n23"]);
    await page.setViewportSize({ width: 1000, height: 650 });
    await waitForSettledGraph(page, 24);
    await fit(); await assertFocused(page, ["n23"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await waitForSettledGraph(page, 24);
    await update({ nodes: {}, publicationView: { producers: ["n23"], consumers: [], handoff: false },
      mergers: [{ id: "publish", node: "merger", mergerTarget: { kind: "publication" }, revision: 1, attempt: 1, sessionId: "publish",
      worktree: "/mock", before: "", after: null, status: "running", output: "", startedAt: 1, completedAt: null }] });
    await waitForSettledGraph(page, 25);
    await fit(); await assertFocused(page, ["merger:publication"]);

    // If everything fits, a running card must not replace the ordinary full-graph fit.
    const small = nodes.slice(0, 3);
    await update({ runId: "small-fit", graph: { ...graph([]), nodes: small }, mergers: [], nodes: { n2: state("running") } });
    await assertFitted(page, [["n0", "n1", "n2"]]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("manual Fit View follows running cards through an ongoing layout animation", { timeout: 20_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "no-preference" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  const nodes = Array.from({ length: 16 }, (_, i) => ({ id: `a${i}`, task: `Task ${i}` }));
  const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, feedback: false }));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(nodes => window.graphFixture.update({ runId: "animated-fit", phase: "running", approved: true,
      originalGoal: "Animated fit", graph: { nodes, edges: [] }, nodes: { a15: { status: "running" } } }, false), nodes);
    await waitForSettledGraph(page, nodes.length);
    const movingNode = page.locator('.react-flow__node[data-id="a15"]');
    const start = await movingNode.getAttribute("style");
    await page.evaluate(({ nodes, edges }) => window.graphFixture.update({ originalGoal: "Animated fit", graph: { nodes, edges } }, false), { nodes, edges });
    await page.waitForFunction(start => document.querySelector('.react-flow__node[data-id="a15"]')?.getAttribute("style") !== start, start);
    await page.getByRole("button", { name: "Fit View", exact: true }).click();
    const position = await movingNode.getAttribute("style");
    await page.waitForTimeout(180);
    assert.notEqual(await movingNode.getAttribute("style"), position, "nodes continue moving after the manual fit");
    await waitForSettledGraph(page, nodes.length);
    await assertFocused(page, ["a15"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("graph splitter preserves ordinary resizing, cancellation, keyboard control and reset", { timeout: 20_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_workbench_split_ratio", "0.55");
  });
  const errors = [];
  await mockGraphFixtureApi(context, errors);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.graphFixture);
    await page.evaluate(() => window.graphFixture.update({ phase: "awaiting_approval",
      originalGoal: "Resize regression", graph: { nodes: [{ id: "worker", task: "Task" }], edges: [] } }, false));
    await waitForSettledGraph(page, 1);
    const initialViewport = await viewport(page);
    const splitter = page.getByRole("separator", { name: "Resize execution graph", exact: true });
    await splitter.waitFor();
    const savedRatio = () => page.evaluate(() => Number(localStorage.getItem("pi_n_workbench_split_ratio")));
    const beginDrag = async delta => {
      await splitter.evaluate(element => element.addEventListener("pointerdown", event => { window.resizePointerId = event.pointerId; }, { once: true }));
      const bounds = await splitter.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width / 2 + delta, bounds.y + bounds.height / 2, { steps: 4 });
    };
    await beginDrag(-64);
    await page.mouse.up();
    const resized = await savedRatio();
    assert.ok(resized < 0.55 && resized > 0.3, "ordinary drags still resize and persist the split");
    assert.equal(await page.locator(".workbench.resizing").count(), 0);
    await page.waitForTimeout(200);
    assertSameViewport(await viewport(page), initialViewport);

    await beginDrag(-48);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: window.resizePointerId })));
    await page.mouse.up();
    assert.equal(await savedRatio(), resized, "a cancelled gesture must not overwrite the saved width");
    assert.ok(await page.locator(".workbench").evaluate((element, ratio) =>
      Math.abs(Number(element.style.getPropertyValue("--workbench-split-ratio")) - ratio) < 0.0001, resized));
    assert.equal(await page.locator(".workbench.resizing").count(), 0);

    await beginDrag(-24);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.mouse.up();
    const blurred = await savedRatio();
    assert.ok(blurred < resized, "leaving the window ends and saves a normal resize");
    assert.equal(await page.locator(".workbench.resizing").count(), 0);

    await splitter.press("ArrowRight");
    assert.ok(await savedRatio() > blurred, "keyboard arrows adjust the split without dragging");
    await splitter.press("End");
    const maximum = await savedRatio();
    assert.equal(await page.locator(".workbench.graph-collapsed").count(), 0, "keyboard resizing to the minimum graph width does not hide it");
    await splitter.press("Home");
    assert.ok(await savedRatio() < maximum);
    await splitter.dblclick();
    assert.equal(await savedRatio(), 0.6, "double-click still restores the default split");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const reducedMotion of ["no-preference"]) {
  test(`Planner layouts settle centered at Fit View scale (${reducedMotion})`, { timeout: 35_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const errors = [];
    await mockGraphFixtureApi(context, errors);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    const nodes = ["a", "b", "c", "d"].map((name, i) => ({ id: name, task: `Task ${name}. ` + "Unequal measured card content. ".repeat(i + 1) }));
    const graph = edges => ({ nodes, edges: edges.map(([from, to]) => ({ from, to, feedback: false })) });
    const update = (patch, planning) => page.evaluate(({ patch, planning }) => window.graphFixture.update(patch, planning), { patch, planning });
    try {
      await page.goto(`${origin}/__graph-planning`, { waitUntil: "networkidle" });
      await page.waitForFunction(() => !!window.graphFixture);
      await page.locator(".graph-pane").waitFor({ state: "attached" });
      // The pane mounts before the first node tool result arrives.
      assert.equal(await page.locator(".react-flow__node").count(), 0);
      await update({ runId: "planned-run", graph: graph([]) }, true);
      await assertFitted(page, [["a", "b", "c", "d"]]);

      // Finish in the same update that changes the layout. Fitting must wait
      // for the row-to-column interpolation and the approval footer to settle.
      await update({ graph: graph([["a", "b"], ["b", "c"], ["c", "d"]]), phase: "awaiting_approval" }, false);
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor();
      await assertFitted(page, [["a"], ["b"], ["c"], ["d"]]);

      // Rewire with identical node/edge counts: count-only effects miss this.
      await update({ graph: graph([["a", "b"], ["a", "c"], ["b", "d"]]) }, true);
      await assertFitted(page, [["a"], ["b", "c"], ["d"]]);
      const edgeArrows = await page.evaluate(() => {
        const markerIds = new Set([...document.querySelectorAll("marker[id]")].map(m => m.id));
        const paths = [...document.querySelectorAll(".react-flow__edge-path")].map(p => p.getAttribute("marker-end"));
        const visibleTargets = [...document.querySelectorAll(".react-flow__handle.target")]
          .filter(h => getComputedStyle(h).opacity !== "0").length;
        return { markerIds: [...markerIds], paths, visibleTargets };
      });
      assert.equal(edgeArrows.paths.length, 3);
      for (const markerEnd of edgeArrows.paths) {
        const match = /^url\('#?([^')]+)'?\)$/.exec(markerEnd ?? "");
        assert.ok(match && edgeArrows.markerIds.includes(match[1]),
          `edge markerEnd must reference a defined <marker> id, got: ${markerEnd}`);
      }
      assert.equal(edgeArrows.visibleTargets, 0, "target handles stay hidden so they never cover edge arrowheads");
      // No geometry change at completion, but the footer changes canvas height.
      await update({}, false);
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor();
      await assertFitted(page, [["a"], ["b", "c"], ["d"]]);

      await update({ graph: { ...graph([]), nodes: nodes.slice(0, 1) } }, true);
      await assertFitted(page, [["a"]]);
      await update({}, false);
      await assertFitted(page, [["a"]]);

      // Once fitted, status/log updates must not undo the user's own zoom.
      await page.locator(".react-flow__controls-zoomout").click();
      const userView = await viewport(page);
      await update({ nodes: { a: { status: "running", revision: 1, head: null, instruction: "", error: null } },
        events: [{ sequence: 1, timestamp: 1, type: "started", node: "a" }] }, false);
      await page.waitForTimeout(350);
      assert.deepEqual(await viewport(page), userView);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
