import type { Config, Graph, ManualNodeRequest } from "../../types";
import type { GraphDraft } from "../snapshotOrdering";
import { wireId, wireSequence } from "../snapshotDelta";
import { request } from "./request";

export const graphApi = {
  compileGraph: (graph: Graph) => request("compile_graph", { graph }),
  async saveGraph(graph: Graph, config: Config, draft?: GraphDraft, originalGoal?: string) {
    // Only omission selects creation. Never turn a partial/stale draft into a new Run.
    if (draft === undefined) return request("save_graph", { graph, config, originalGoal });
    const { runId, draftSequence } = draft;
    if (!wireId(runId) || !wireSequence(draftSequence)) throw new Error("Invalid graph draft");
    return request("save_graph", { graph, config, runId, draftSequence, originalGoal });
  },
  updateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string, branchSequence: number) =>
    request("update_unstarted_node_task", { runId, node, oldTask, task, branchSequence }),
  async previewManualNode(runId: string, eventCursor: number, node: ManualNodeRequest, signal?: AbortSignal) {
    if (!wireId(runId) || !wireSequence(eventCursor)) throw new Error("Invalid manual node target");
    const preview = await request("preview_manual_node", { runId, eventCursor, request: node }, signal);
    if (preview?.runId !== runId || preview.eventCursor !== eventCursor ||
        typeof preview.invalidFeedback !== "boolean" || !Array.isArray(preview.completed) ||
        (preview.invalidFeedback && preview.completed.length !== 0) ||
        preview.completed.some(item => !item || typeof item.id !== "string" || !item.id ||
          !wireSequence(item.revision) || (item.head !== null && typeof item.head !== "string") ||
          !wireId(item.executionId)) ||
        new Set(preview.completed.map(item => item.id)).size !== preview.completed.length) {
      throw new Error("Invalid manual node preview");
    }
    return preview;
  },
  addManualNode: (runId: string, node: ManualNodeRequest) => request("add_manual_node", { runId, request: node }),
};
