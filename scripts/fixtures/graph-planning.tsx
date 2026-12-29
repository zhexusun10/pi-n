import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { fixtureGraphView } from "./graph-view";
import { homeFixture } from "./run-snapshot";
import { workbenchDefaults } from "./workbench";
import { TaskNode } from "../../src/components/graph/TaskNode";
import { SmoothWorkflowEdge } from "../../src/components/graph/WorkflowEdge";
import { useGraphElements } from "../../src/hooks/useGraphElements";
import { defaultConfig, emptySnapshot, type LocalSnapshot } from "../../src/types";
import { tokens } from "../../src/tokens";
import "@xyflow/react/dist/style.css";
import "../../src/styles.css";
import "../../src/styles-planning.css";
import "../../src/styles-workbench.css";

const nodeTypes = { work: TaskNode };
const edgeTypes = { workflow: SmoothWorkflowEdge };
const noNewElements = new Set<string>();
const config = { ...defaultConfig, repository: "/mock/project" };

function Fixture() {
  const [snapshot, setSnapshot] = useState<LocalSnapshot>({ ...emptySnapshot, runId: "pending-fixture", config,
    planType: "graph", approved: false, phase: "planning", originalGoal: "Viewport regression", graph: emptySnapshot.graph });
  const [planning, setPlanning] = useState(true);
  const [selected, setSelected] = useState("");
  const [selectedMergerId, setSelectedMergerId] = useState("");
  const { nodes, edges } = useGraphElements(snapshot, selected, noNewElements, selectedMergerId);
  (window as any).graphFixture = {
    update: (patch: Partial<LocalSnapshot> & { publicationView?: ReturnType<typeof fixtureGraphView>["publication"] }, isPlanning = planning) => {
      setSnapshot(previous => {
        const { publicationView, ...fields } = patch;
        const next = { ...previous, ...fields };
        const publication = publicationView ?? (next.mergers?.length ? previous.workbench?.graphView?.publication : undefined);
        return { ...next, workbench: { ...homeFixture().workbench, ...next.workbench,
          graphView: patch.workbench?.graphView ?? fixtureGraphView(next.graph, { layers: next.plan?.executionBatches, publication }) } };
      });
      setPlanning(isPlanning);
    },
  };
  return <div style={{ display: "flex", height: "calc(100vh - 40px)", width: "100%" }}>
    <GraphWorkbench {...workbenchDefaults} state={snapshot} routeType="graph" selected={selected} setSelected={setSelected}
      selectedMergerId={selectedMergerId} setSelectedMergerId={setSelectedMergerId}
      effectiveMessages={[]} isPlanning={planning}
      plannerStream={{ ...workbenchDefaults.plannerStream, runId: snapshot.runId, stage: planning ? "planning" : "completed", plannerText: "",
        items: [{ id: "graph-tool", type: "tool_call", toolName: "edit_graph", args: {}, status: "success" }] }}
      config={config}
      locked={false} pendingRequest={false}
      nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} tokens={tokens} />
  </div>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
