import { planningActivity, runFixture } from "./run-snapshot.ts";
import React from "react";
import { createRoot } from "react-dom/client";
import { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { workbenchDefaults } from "./workbench";
import { defaultConfig, emptySnapshot, type Snapshot } from "../../src/types";
import { tokens } from "../../src/tokens";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/styles-planning.css";

const ids = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd"];
const params = new URLSearchParams(location.search);
const running = params.get("running") !== "false";
const goal = params.get("sameGoal") === "true" ? "REPEATED INSTRUCTION" : "ORIGINAL GOAL";
const config = { ...defaultConfig, repository: "/mock", model: "test/model" };
const planning = { planningId: "recovery-plan", status: running ? "running" : "failed", roles: {}, totalPlanningDuration: 0, modelDuration: 0, createdAt: 1, runId: "recovery-run" };
const state: Snapshot = { ...emptySnapshot, ...runFixture("recovery-run", running ? 5 : 6,
  running ? planningActivity : { turnOutcome: { status: "failed", sequence: 6 } }), config, planType: "graph", phase: running ? "planning" : "planning_failed",
  deliveryFacts: { rows: [{ submission: 2, receipt: 4, display: "consumed" },
    { submission: 3, receipt: 5, display: running ? "queued" : undefined }], withdrawnSequences: [], stoppedQueues: [] },
  planningId: "recovery-plan", planning, originalGoal: goal, graph: { nodes: [], edges: [] },
  events: [
    { type: "created", sequence: 1, timestamp: 1, planning_id: "recovery-plan", planning },
    ...ids.map((request_id, index) => ({ type: "planner_steer_submitted", receipt_in_metadata: true, sequence: index + 2, timestamp: index + 2,
      planning_id: "recovery-plan", request_id, instruction: "REPEATED INSTRUCTION" })),
    { type: "planner_steer_status", sequence: 4, timestamp: 4, planning_id: "recovery-plan", request_id: ids[0], status: "consumed" },
    { type: "planner_steer_status", sequence: 5, timestamp: 5, planning_id: "recovery-plan", request_id: ids[1], status: "queued" },
    ...(!running ? [{ type: "planning_failed", sequence: 6, timestamp: 6, planning }] : []),
  ],
};
createRoot(document.getElementById("root")!).render(<div style={{ height: 800, display: "flex" }}>
  <GraphWorkbench {...workbenchDefaults} state={state} routeType="graph"
    effectiveMessages={[{ id: "initial", role: "user", text: goal }]}
    isPlanning={running} recoveredPlanning={running ? planning : undefined}
    onSendMessage={() => false}
    config={config} active={false}
    locked={false} pendingRequest={false} publishing={false} publicationFailed={false}
    nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
</div>);
