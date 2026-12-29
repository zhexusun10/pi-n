import type { ChatMessage, Execution, NodeState } from "../types";

// The backend owns dispatch cues. Only the pane knows which attempt is
// visible, or whether a local send is outstanding.
export function isNodeWorking(
  node: Pick<NodeState, "status" | "pendingWork"> | undefined,
  execution: Pick<Execution, "status" | "completedAt"> | undefined,
  submitting: boolean,
  message?: Pick<ChatMessage, "delivery">,
): boolean {
  if (submitting && message && !message.delivery) return true;
  if (node?.pendingWork === "dispatch") return true;
  if (!execution && node?.pendingWork === "initial") return true;
  return execution ? execution.status === "running" && execution.completedAt == null : node?.status === "running";
}
