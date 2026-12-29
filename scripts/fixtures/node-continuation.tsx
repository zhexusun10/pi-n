import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { fixtureGraphView } from "./graph-view";
import { executionFixture } from "./execution";
import { runFixture, workerActivity } from "./run-snapshot.ts";
import { workbenchDefaults } from "./workbench";
import { defaultConfig, emptySnapshot, type WireSnapshot } from "../../src/types";
import { tokens } from "../../src/tokens";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/styles-planning.css";

const config = { ...defaultConfig, repository: "/mock", model: "test/model" };
function Fixture() {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode");
  const [completionPhase, setCompletionPhase] = useState(params.get("finalize"));
  const finalizing = completionPhase === "snapshot" || completionPhase === "environment";
  const completed = completionPhase === "completed";
  const planner = mode === "planner";
  const publicationMerger = mode === "publication-merger" || mode === "publication-main";
  const writer = publicationMerger ? params.get("writer") : null;
  const nodeMerger = mode === "node-merger";
  const mergerMode = publicationMerger || nodeMerger;
  const [mergerStatus, setMergerStatus] = useState(params.get("mergerStatus") || "failed");
  const mergerRunning = mergerMode && mergerStatus === "running";
  const [paused, setPaused] = useState(params.get("paused") === "1");
  (window as any).nodeContinuationFixture = { setCompletionPhase, setMergerStatus, setPaused };
  const graph = mode === "graph" || planner || mergerMode;
  const [calls, setCalls] = useState<string[]>([]);
  // Resuming an existing workspace reports preparation without a copy phase.
  const activity = finalizing
    ? [{ kind: "node_finalize", nodes: [params.get("finalizeNode") || "task"], phase: completionPhase! }]
    : calls.some(call => call === "resume" || call === "resume_node:task")
      ? [{ kind: "workspace_prepare", nodes: ["task"] }] : [];
  const status = finalizing ? "running" : completed ? "completed" : "failed";
  const retryPlanner = planner && !params.has("private");
  const state: WireSnapshot = { ...emptySnapshot, ...runFixture("resume-run", 9, {
    ...(!graph && { direct: !finalizing && !completed ? "resume" : "none" }),
    ...(finalizing ? workerActivity :
    completed ? { turnOutcome: { status: "completed", sequence: 9 } } : {
      canResume: !planner, canContinuePlanner: retryPlanner, turnOutcome: { status: "failed", sequence: 9 },
      allow: retryPlanner ? ["continuePlanner"] : mode === "graph" ? ["resume"] : [],
    }),
  }), config,
    events: [...(graph ? [] : [{ type: "direct_opened", sequence: 1, timestamp: 1 }]), { type: finalizing ? "started" : completed ? "finished" : planner ? "planning_failed" : "failed",
      sequence: 9, timestamp: 2, execution_id: planner ? undefined : "exec" }],
    phase: finalizing ? "running" : completed ? "completed" : "needs_attention", ...(graph && { approved: true }),
    planType: graph ? "graph" : "serial", originalGoal: "Original task", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    ...(planner ? { planningId: "failed-planner", planning: { planningId: "failed-planner", runId: "resume-run", planType: "graph", status: "failed", error: "failed",
      roles: {}, totalPlanningDuration: 0, modelDuration: 0,
      repository: "/mock", worktree: params.has("private") ? "/private" : "/mock" } } : {}),
    nodes: { task: { status, canResume: !finalizing && !completed, revision: 1, head: null, instruction: "", error: status === "failed" ? "failure" : null } },
    executions: [executionFixture({ id: "exec", node: "task", status, revision: 1, attempt: 1, output: "", startedAt: 1,
      completedAt: finalizing ? null : 2, sessionId: "session", worktree: "/mock", before: "", after: "" })] };
  const duringWriteback = mode === "graph" && params.has("writeback");
  if (duringWriteback) {
    state.phase = "publishing";
    Object.assign(state, runFixture(state.runId, 10, { live: true, active: true, activity: ["publishing"] }));
    state.workbench.publication = "publishing";
    state.canResume = false;
    state.nodes.task.canResume = params.get("writeback") === "disjoint";
    state.graph.nodes[0].isolatedWorkspace = true;
    state.executions[0].worktree = "/private/task";
    state.batchHandoff = { recoveryExecutionIds: [], consumers: [] };
    state.publication = { repository: "/mock", heads: ["head"], status: "publishing",
      head: null, error: null, startedAt: 3, completedAt: null };
  }
  if (mergerMode) {
    const publicationFailed = publicationMerger && mergerStatus === "failed";
    Object.assign(state, runFixture(state.runId, 10, {
      live: mergerRunning || !!writer, active: mergerRunning || !!writer,
      activity: writer ? ["executionRunning", "nodeRunning"] :
        mergerRunning ? (publicationMerger ? ["mergerRunning", "publishing"] : ["mergerRunning"]) : [],
      allow: publicationFailed && (!writer || writer === "private") ? ["retryPublication"] :
        nodeMerger && paused && !mergerRunning ? ["resume"] : [],
      turnOutcome: writer || mergerRunning ? { status: "pending" } :
        { status: mergerStatus === "failed" ? "failed" : "completed", sequence: 10 },
    }));
    state.events = [{ type: mergerRunning ? "merger_started" : mergerStatus === "failed" ? "merger_failed" : "merger_finished",
      sequence: 10, timestamp: 2, execution_id: "merger-execution" }];
    state.phase = publicationMerger ? (mergerRunning ? "merging" : publicationFailed ? "publication_failed" : "completed")
      : mergerRunning ? "running" : paused ? "paused" : "needs_attention";
    state.workbench.publication = publicationFailed ? "failed" : publicationMerger && mergerRunning ? "merging" : undefined;
    state.paused = paused;
    state.canResume = nodeMerger && !mergerRunning;
    state.nodes.task.status = nodeMerger ? "blocked" : "completed";
    state.nodes.task.canResume = nodeMerger && !mergerRunning && !paused;
    state.executions[0].status = nodeMerger ? "failed" : "completed";
    if (nodeMerger && paused) {
      state.graph.nodes.push({ id: "sibling", task: "Completed independent task" });
      state.nodes.sibling = { status: "completed", canResume: false, revision: 1, head: null, instruction: "", error: null };
    }
    state.mergers = [{ ...state.executions[0], id: "merger-execution", node: publicationMerger ? "merger" : "merge:task",
      mergerTarget: publicationMerger ? { kind: "publication" } : { kind: "node", value: "task" },
      composer: mergerRunning ? "steer" : mergerStatus === "failed" ? "continue" : "read_only",
      status: mergerStatus, sessionId: "merger-session", completedAt: mergerRunning ? null : 2 }];
    if (writer) {
      state.batchHandoff = { recoveryExecutionIds: [], consumers: [] };
      state.graph.nodes[0].isolatedWorkspace = true;
      state.graph.nodes.push({ id: "worker", task: "Live worker", isolatedWorkspace: writer !== "shared" });
      state.nodes.worker = { status: "running", canResume: false, revision: 1, head: null, instruction: "", error: null };
      state.executions[0].worktree = "/private/input";
      state.executions[0].after = "head";
      state.executions.push({ ...state.executions[0], id: "live", node: "worker", status: "running",
        completedAt: null, after: null, worktree: writer === "shared" ? "/mock" : `/private/${writer}` });
    }
    if (publicationMerger) state.publication = {
      repository: "/mock", heads: ["head"], status: mergerRunning ? "merging" : publicationFailed ? "failed" : "completed",
      head: null, error: publicationFailed ? "Publication interrupted" : null, startedAt: 1, completedAt: null,
    };
  }
  if (graph) {
    state.workbench.graphView = fixtureGraphView(state.graph, {
      publication: publicationMerger ? { producers: ["task"], consumers: [], handoff: !!writer } : undefined,
    });
  }
  const selected = mode === "publication-main" || planner ? "" : publicationMerger ? "merger:publication" : nodeMerger ? "merger:task" : graph ? "task" : "";
  const { capabilities, eventCursor, canResume, canContinuePlanner, activityFacts, turnOutcome, approvalSequence,
    ...preview } = state;
  return <><output data-testid="calls">{calls.join("|")}</output>
    <div style={{ height: 800, display: "flex" }}><GraphWorkbench {...workbenchDefaults} state={params.has("legacy") ? preview : state} activity={activity} routeType={graph ? "graph" : "serial"}
      selected={selected} selectedMergerId={mergerMode && mode !== "publication-main" ? "merger-execution" : ""}
      effectiveMessages={[{ id: "initial", role: "user", text: "Original task" }]} isPlanning={false}
      onSendMessage={text => { setCalls(previous => [...previous, `send:${text}`]); return true; }}
      onContinuePlanner={() => setCalls(previous => [...previous, "resume_planner"])}
      onControl={(action, extra) => setCalls(previous => [...previous, extra?.node ? `${action}:${extra.node}` : action])}
      config={config} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} /></div></>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
