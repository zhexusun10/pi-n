import { canDispatchFrom, runCapabilities, sameVisit } from "../../../lib/runCapabilities";
import { editableGraphDraft, graphDraft, recoveryTarget } from "../../../services/snapshotOrdering";
import type { GraphAction, RunControl } from "../../../services/runControls";
import { dispatchTiming } from "../../../services/turnTiming";
import type { PlanRouteType, Snapshot } from "../../../types";
import { captureRunOwner, createRunExecutor, type RunCommandPorts, type RunOwner } from "../../conversation/application/runCommands";

type Owner = RunOwner & {
  approvalSequence?: number;
  editGraph: boolean;
  addManualNode: boolean;
};

type Send = (control: RunControl) => Promise<Snapshot>;
type Control = {
  owner: Owner;
  action: GraphAction;
  node?: string;
  repository?: string;
  startsWork: boolean;
  send: Send;
};
type Mutation = {
  owner: Owner;
  action: "save_graph" | "create_graph" | "add_manual_node" | "update_unstarted_node_task";
  node?: string;
  send: Send;
};
export type GraphCommand = Control | Mutation;
export type Approval = Control & { action: "approve"; draftSequence: number };

// An approval is versioned by the proposal. Rejected and empty drafts have
// no proposal; Rust checks the editor's original cursor for graph changes.
export function sameProposal(owner: Owner, view: Snapshot) {
  return owner.runId === view.runId && owner.approvalSequence === view.approvalSequence;
}

function allowed(view: Snapshot, action: GraphCommand["action"], node?: string) {
  const permissions = runCapabilities(view);
  if (!permissions || view.planType !== "graph") return false;
  switch (action) {
    case "approve":
    case "reject":
    case "pause":
    case "resume": return permissions[action].allowed;
    case "retry_publication": return permissions.retryPublication.allowed;
    case "save_graph": return !!editableGraphDraft(view);
    case "create_graph": return permissions.editGraph.allowed;
    case "add_manual_node": return permissions.addManualNode.allowed;
    // There is no separate wire grant for these operations. The server
    // checks the addressed branch / resolution under its Run lock.
    case "update_unstarted_node_task":
    case "resolve": return !!node && Object.hasOwn(view.nodes, node);
  }
}

/** Each rendered control owns its decision, even when a later render supplies
 * the dispatcher. Capture only scalars, not the snapshot or its execution log.
 * An approval dialog retains this very command until confirmation. */
export function captureGraphCommands(view: Snapshot, route: PlanRouteType, selected: string,
  generation: number, fallbackRepository: string, connection?: AbortSignal) {
  const { runId } = view;
  const permissions = route === "graph" && view.planType === "graph" ? runCapabilities(view) : undefined;
  const owner: Owner = {
    ...captureRunOwner(view, generation, connection),
    approvalSequence: view.approvalSequence, editGraph: permissions?.editGraph.allowed === true,
    addManualNode: permissions?.addManualNode.allowed === true,
  };
  const repository = view.config?.repository || fallbackRepository;
  const draft = permissions && view.approvalSequence ? graphDraft(view) : undefined;
  const recovery = permissions && recoveryTarget(view);
  const bind = <A extends GraphAction>(action: A, mode: "local" | "check" | "start", send: Send) => ({
    owner, action, repository: mode === "local" ? undefined : repository, startsWork: mode === "start", send,
  });
  const approval: Approval | undefined = draft && permissions?.approve.allowed ? {
    ...bind("approve", "start", control => control("approve", draft)), draftSequence: draft.draftSequence,
  } : undefined;
  function prepare(action: Exclude<GraphAction, "approve">, node = selected): Control | undefined {
    if (!recovery || !allowed(view, action, node) || !canDispatchFrom(owner.source, view, generation)) return;
    switch (action) {
      case "pause":
        return bind(action, "local", control => control(action, { runId }));
      case "reject":
        return draft && bind(action, "local", control => control(action, draft));
      case "resume":
      case "retry_publication":
        return bind(action, "start", control => control(action, recovery));
      case "resolve":
        if (!node) return;
        return { ...bind(action, "check",
          control => control(action, { ...recovery, node })), node };
    }
  }
  return {
    owner, prepare,
    review: approval,
  };
}

export function createGraphExecutor(ports: RunCommandPorts & { recoverStopped(snapshot: Snapshot): void }) {
  const { current, execute } = createRunExecutor(ports);
  return {
    current,
    execute(command: GraphCommand, onConflict?: () => void) {
      const { owner, action } = command;
      return execute(command, {
        creating: action === "create_graph",
        allowed(view) {
          const latest = ports.snapshots.latest(owner.runId);
          if (!latest || !allowed(view, action, command.node) ||
              (latest !== view && !allowed(latest, action, command.node))) return false;
          if ((action === "save_graph" || action === "create_graph") && !owner.editGraph) return false;
          // The backend checks intervening events against the original recovery
          // or branch sequence. Never replace the captured token with a poll's.
          if (action === "resume" || action === "retry_publication" || action === "resolve" ||
              action === "update_unstarted_node_task") {
            return sameVisit(owner.source, view, ports.foregroundGeneration.current);
          }
          if (action === "approve" || action === "reject" || action === "save_graph") {
            return sameProposal(owner, view) && sameProposal(owner, latest) &&
              sameVisit(owner.source, view, ports.foregroundGeneration.current);
          }
          if (action === "add_manual_node" && !owner.addManualNode) return false;
          return canDispatchFrom(owner.source, view, ports.foregroundGeneration.current);
        },
        beforeSend: action === "approve" ? sentAt => dispatchTiming("node", sentAt)(owner.runId) : undefined,
        afterReceipt: action === "pause" ? ports.recoverStopped : undefined,
        onConflict,
      });
    },
  };
}
