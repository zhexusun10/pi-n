import type { Config, Graph, ManualNodeRequest, Plan, Snapshot } from "../../types";
import { request } from "./request";

export const graphApi = {
  compileGraph: (graph: Graph) => request<Plan>("compile_graph", { graph }),
  saveGraph: (graph: Graph, config: Config, runId?: string, originalGoal?: string) =>
    request<Snapshot>("save_graph", { graph, config, runId, originalGoal }),
  updateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string) =>
    request<Snapshot>("update_unstarted_node_task", { runId, node, oldTask, task }),
  addManualNode: (runId: string, node: ManualNodeRequest) => request<Snapshot>("add_manual_node", { runId, request: node }),
};
