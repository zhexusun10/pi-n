import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { BROWSER_API_MEDIA_TYPE } from "../../src/services/apiContract.generated.ts";
import { fixtureDeliveries } from "./delivery.ts";
import { fixtureGraphView } from "./graph-view.ts";
import { executionFixture } from "./execution.ts";
import { fixtureConfig, fixtureDirectConfig } from "./run-snapshot.ts";

export const fixtureEpoch = "12345678-1234-4234-8234-123456789abc";

export const emptyMcpCatalog = { servers: [], errorCount: 0, autoEnableCodemode: true, needsManualDiscovery: false };

export const missingRun = { status: 404, json: {
  error: "Run not found", errorInfo: { status: 404, code: "RUN_NOT_FOUND", message: "Run not found", retryable: false },
} };

// Missing finish times in metadata mean null, not executionFixture's
// completed-at-2 example (which makes a live composer read-only).
const executionRow = row => executionFixture({ ...row, completedAt: row.completedAt ?? null });
const summary = plan => plan && { roles: {}, totalPlanningDuration: 0, modelDuration: 0, ...plan };

function runSettings(snapshot) {
  const { config, modelConfig } = snapshot;
  if (snapshot.planType !== "serial") return { config: config ? fixtureConfig(config) : null };
  const node = modelConfig?.roleModels?.nodeAgent;
  return {
    config: config ? fixtureDirectConfig(config) : null,
    ...(modelConfig && { modelConfig: {
      model: modelConfig.model, thinkingLevel: modelConfig.thinkingLevel, ...(node && { roleModels: { nodeAgent: node } }),
    } }),
  };
}

// Only expand display shorthand in opted-in Run/Home fixtures. Never supply
// an owner, cursor, capabilities, outcome or activity from a route or row.
// Invalid wire tests can send their raw JSON directly.
export function fixtureSnapshot(snapshot) {
  if (!snapshot || !Object.hasOwn(snapshot, "eventCursor")) return snapshot;
  const { graph, nodes, executions, mergers, planning } = snapshot;
  const direct = snapshot.planType === "serial";
  const events = [...(snapshot.events ?? [])];
  if (direct && (!events.length || events[0].sequence > 1)) {
    events.unshift({ type: "direct_opened", sequence: 1, timestamp: 1 });
  }
  const hasInputs = !snapshot.deliveryFacts && events.some(e => e.type === "steered" || e.type === "planner_steer_submitted");
  const stopped = new Set(events.flatMap(e => e.execution_ids ?? []));
  const project = merger => row => executionRow({
    ...(merger && { composer: row.status === "completed" ? "read_only" : row.status === "failed" ? "continue" : "blocked" }),
    ...(row.status === "running" && { composer: stopped.has(row.id) ? "blocked" : "steer" }),
    ...row,
  });
  const owners = [...(executions ?? []), ...(mergers ?? [])].filter(e => e.status === "running" && !stopped.has(e.id)).map(e => e.id);
  if (planning?.status === "running") owners.push(planning.planningId);
  return {
    ...(hasInputs && { deliveryFacts: fixtureDeliveries(events, owners) }),
    base: "", feedbackCounts: {}, plan: null, paused: false, originalGoal: "",
    ...(snapshot.runId && !direct && { planType: "graph", approved: false }),
    ...snapshot, events,
    ...(snapshot.runId && !direct && snapshot.workbench && { workbench: {
      ...snapshot.workbench,
      graphView: snapshot.workbench.graphView ?? fixtureGraphView(graph, { layers: snapshot.plan?.executionBatches }),
    } }),
    ...(direct && { workbench: {
      directRecovery: { action: "none", reason: "unavailable", recoverySequence: snapshot.eventCursor },
      ...snapshot.workbench,
    } }),
    ...runSettings(snapshot),
    graph: { ...graph, edges: graph.edges.map(edge => ({ feedback: false, ...edge })) },
    nodes: Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, {
      canResume: false, head: null, revision: 1, instruction: "", error: null,
      ...(node.status !== "running" && { intervention: !snapshot.paused && ["completed", "failed"].includes(node.status) ? "start" : "passive" }),
      ...node,
    }])),
    executions: executions.map(project(false)), mergers: mergers?.map(project(true)),
    planning: summary(planning),
  };
}

export function completeFrame(snapshot) {
  return JSON.stringify({ snapshot: fixtureSnapshot(snapshot) });
}

// Only a matching opaque base licenses an unchanged reply.
export function fixturePoll(body, snapshot, version = "fixed") {
  return { version, snapshot: body?.version === version ? null : snapshot, activity: [] };
}

export function fixtureTrace(snapshot) {
  const { capabilities, workbench, eventCursor, activityFacts, canResume, canContinuePlanner,
    turnOutcome, approvalSequence, ...trace } = snapshot;
  return trace.planType === "serial" ? { ...trace, ...runSettings(trace) } : trace;
}

function fixtureResult(command, request, result) {
  if (!result || typeof result !== "object") return result;
  if (command === "session_ui" && !Object.hasOwn(result, "display")) {
    const { operation, version: previous } = request.postDataJSON();
    if (operation === "home" || operation === "run") {
      const version = createHash("sha256").update(JSON.stringify(result)).digest("hex");
      return { version, scopes: ["fixture"], display: version === previous ? null : result };
    }
  }
  // A manual preview carries the observed cursor but is never a snapshot.
  if (command === "preview_manual_node") return result;
  if (command === "get_planning") return summary(result);
  if (command === "list_plannings" && Array.isArray(result)) return result.map(summary);
  if (command === "history") {
    const { detail, view } = request.postDataJSON();
    if (view === "sidebar" && Object.hasOwn(result, "eventCursor")) {
      return { runId: result.runId, firstPrompt: result.originalGoal, updatedAt: 1 };
    }
    // Trace export is raw history, NOT an actionable workbench observation.
    if (!detail && !view) return fixtureTrace(result);
  }
  if (Object.hasOwn(result, "snapshot")) {
    return {
      ...(command === "snapshot_if_changed" || command === "snapshot" ? { activity: [] } : {}),
      ...result, snapshot: fixtureSnapshot(result.snapshot),
    };
  }
  return fixtureSnapshot(result);
}

// One synthetic sidecar per fixture. Keep probes separate from business
// handlers (including stalled bootstrap and held stream replies).
export function routeFixtureApi(target, handler, { sessionUi = false, pendingOpening = false, workbenchSession = false } = {}) {
  return target.route("**/api/*", route => {
    const request = route.request();
    const headers = request.headers();
    const command = new URL(request.url()).pathname.slice(5);
    const fulfill = options => route.fulfill({
      ...options,
      ...(options.json && Object.hasOwn(options.json, "result") && {
        json: { ...options.json, result: fixtureResult(command, request, options.json.result) },
      }),
      headers: {
        "x-pi-n-instance": fixtureEpoch,
        ...(headers["x-pi-n-request-id"] && { "x-pi-n-request-id": headers["x-pi-n-request-id"] }),
        ...options.headers,
      },
    });
    // Fixtures testing the session lifecycle opt into handling it themselves.
    // Otherwise issue real-shaped, separate logical IDs and selection bindings.
    if (command === "workbench_session" && !workbenchSession) {
      assert.ok(headers["x-pi-n-operation"]);
      const { operation, workbenchSessionId, sessionBinding, mode, leaseId, leaseIds } = request.postDataJSON();
      if (operation === "abandon") {
        assert.ok(leaseIds.length && leaseIds.length <= 256 && leaseIds.every(id => typeof id === 'string'));
        return fulfill({ json: { result: null } });
      }
      if (operation === "open") {
        assert.ok(leaseId);
        assert.equal(workbenchSessionId, undefined);
        return fulfill({ json: { result: { workbenchSessionId: "home:" + randomUUID(), sessionBinding: randomUUID() } } });
      }
      assert.ok(workbenchSessionId?.startsWith("home:") && sessionBinding);
      if (operation === "release" || operation === "prepare") return fulfill({ json: { result: null } });
      assert.equal(operation, "select");
      assert.ok(mode === "serial" || mode === "graph");
      return fulfill({ json: { result: { workbenchSessionId, sessionBinding: randomUUID() } } });
    }
    // Most fixtures have no running Pi. Keep background display reads out of
    // command/receipt assertions unless the fixture supplies its own display.
    if (command === "extension_command" && !pendingOpening && request.postDataJSON().operation === "pending_opening") {
      assert.equal(headers["x-pi-n-operation"], undefined);
      return fulfill({ json: { result: null } });
    }
    if (command === "session_ui" && !sessionUi) {
      assert.equal(headers["x-pi-n-operation"], undefined);
      const { operation } = request.postDataJSON();
      assert.ok(operation === "home" || operation === "run");
      return fulfill({ json: { result: operation === "home" ? { graph: [], serial: [] } : [] } });
    }
    if (command === "operation_epoch") {
      assert.equal(request.method(), "POST");
      assert.equal(headers["content-type"], BROWSER_API_MEDIA_TYPE);
      assert.ok(headers["x-pi-n-request-id"]);
      assert.equal(headers["x-pi-n-operation"], undefined);
      assert.deepEqual(request.postDataJSON(), {});
      return fulfill({ json: { result: null } });
    }
    return handler({
      request: () => request, fulfill,
      abort: route.abort.bind(route), continue: route.continue.bind(route), fallback: route.fallback.bind(route),
    });
  });
}
