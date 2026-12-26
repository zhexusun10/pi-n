import type { Config, Graph, ManualNodeRequest, Plan, Snapshot } from "../../types";
import type { GraphDraft } from "../snapshotOrdering";
import { request } from "./request";

export const graphApi = {
  compileGraph: (graph: Graph) => request<Plan>("compile_graph", { graph }),
  saveGraph: (graph: Graph, config: Config, draft?: GraphDraft, originalGoal?: string) =>
    request<Snapshot>("save_graph", { graph, config, ...draft, originalGoal }),
  updateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string, branchSequence: number) =>
    request<Snapshot>("update_unstarted_node_task", { runId, node, oldTask, task, branchSequence }),
  addManualNode: (runId: string, node: ManualNodeRequest) => request<Snapshot>("add_manual_node", { runId, request: node }),
};
