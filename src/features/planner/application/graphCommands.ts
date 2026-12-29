import { canDispatchFrom, captureDecision, currentObservation, runCapabilities, sameVisit, type Decision } from "../../../lib/runCapabilities";
import { ApiRequestError } from "../../../services/apiErrors";
import { editableGraphDraft, graphDraft, recoveryTarget } from "../../../services/snapshotOrdering";
import type { GraphAction, RunControl } from "../../../services/runControls";
import { dispatchTiming } from "../../../services/turnTiming";
import type { PlanRouteType, Snapshot } from "../../../types";

import { reconcileMissingReceipt, type PublishRunReceipt, type RunReceipt } from "../../conversation/application/runPublication";
import { ownsForegroundRun, type ForegroundOwner } from "../../conversation/application/foreground";

type Owner = ForegroundOwner & {
  source: Decision;
  connection?: AbortSignal;
  planType: Snapshot["planType"];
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
type GraphResult = RunReceipt | { status: "skipped" | "refused" | "unknown" };
export type GraphOutcome = GraphResult["status"];

function allowed(view: Snapshot, action: GraphCommand["action"], node?: string) {
  const permissions = runCapabilities(view);
  if (!permissions || (view.planType === "serial" && action !== "resume_node")) return false;
  switch (action) {
    case "approve":
    case "reject":
    case "pause":
    case "resume": return permissions[action].allowed;
    case "retry_publication": return permissions.retryPublication.allowed;
    case "resume_node": return !!node && Object.hasOwn(view.nodes, node) && (view.planType === "serial"
      ? view.workbench?.directRecovery?.action === "resume" : view.nodes[node]?.canResume === true);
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
  const permissions = runCapabilities(view);
  const owner: Owner = {
    runId, generation, connection, source: captureDecision(view, generation), planType: view.planType,
    approvalSequence: view.approvalSequence, editGraph: permissions?.editGraph.allowed === true,
    addManualNode: permissions?.addManualNode.allowed === true,
  };
  const repository = view.config?.repository || fallbackRepository;
  const draft = permissions && view.approvalSequence ? graphDraft(view) : undefined;
  const recovery = permissions && recoveryTarget(view);
  const defaultNode = selected || (route === "serial" ? view.graph.nodes[0]?.id : undefined);
  const bind = <A extends GraphAction>(action: A, mode: "local" | "check" | "start", send: Send) => ({
    owner, action, repository: mode === "local" ? undefined : repository, startsWork: mode === "start", send,
  });
  const approval: Approval | undefined = draft && permissions?.approve.allowed ? {
    ...bind("approve", "start", control => control("approve", draft)), draftSequence: draft.draftSequence,
  } : undefined;
  function prepare(action: Exclude<GraphAction, "approve">, node = defaultNode): Control | undefined {
    if (!recovery || !allowed(view, action, node) || !canDispatchFrom(owner.source, view, generation)) return;
    switch (action) {
      case "pause":
        return bind(action, "local", control => control(action, { runId }));
      case "reject":
        return draft && bind(action, "local", control => control(action, draft));
      case "resume":
      case "retry_publication":
        return bind(action, "start", control => control(action, recovery));
      case "resume_node":
      case "resolve":
        if (!node) return;
        return { ...bind(action, action === "resolve" ? "check" : "start",
          control => control(action, { ...recovery, node })), node };
    }
  }
  return {
    owner, prepare,
    review: route === "graph" && view.planType === "graph" ? approval : undefined,
  };
}

interface Ports {
  foregroundGeneration: { readonly current: number };
  runNavigation: { readonly pendingId: string | null };
  run(work: () => Promise<boolean>): Promise<boolean>;
  snapshots: {
    capture(): number;
    push(runId: string): void;
    getView(): Snapshot;
    latest(runId: string): Snapshot | undefined;
    isDeleted(runId: string): boolean;
    indicators: { beginLocalWork(token: symbol, runId: string): void; endLocalWork(token: symbol): void };
  };
  requireRepository(repository: string): Promise<void>;
  control: RunControl;
  recoverStopped(snapshot: Snapshot): void;
  publishRunReceipt: PublishRunReceipt;
}

/** Recheck ownership at dispatch without refreshing the captured version.
 * Only the server can tell whether an intervening event supersedes a decision.
 * Once dispatched, the original generation still owns its durable response. */
export function createGraphExecutor(ports: Ports) {
  const { snapshots, run } = ports;
  const current = (owner: Owner) => !owner.connection?.aborted && ownsForegroundRun(ports, owner);

  async function execute(command: GraphCommand, onConflict?: () => void): Promise<GraphResult> {
    const { owner, action } = command;
    const eligible = () => {
      if (!current(owner)) return false;
      const view = snapshots.getView();
      if (owner.runId === "" && action === "create_graph") return view.runId === "";
      if (!owner.source || owner.planType !== view.planType || !currentObservation(view, snapshots.latest(owner.runId)) ||
          !allowed(view, action, command.node)) return false;
      // Unrelated commits may advance the cursor without changing the
      // reviewed proposal. Never upgrade a recovery or pause to a new view.
      if ((action === "save_graph" || action === "create_graph") && !owner.editGraph) return false;
      if (action === "approve" || action === "reject" || (action === "save_graph" && owner.approvalSequence)) {
        return owner.approvalSequence === view.approvalSequence &&
          sameVisit(owner.source, view, ports.foregroundGeneration.current);
      }
      if (action === "add_manual_node" && !owner.addManualNode) return false;
      return canDispatchFrom(owner.source, view, ports.foregroundGeneration.current);
    };
    if (!eligible()) return { status: "skipped" };
    const { runId } = owner;
    const sentAt = performance.now();
    // The busy/error scope can retire while HTTP is in flight. Its boolean
    // reflects foreground ownership, never the backend acceptance decision.
    let result: GraphResult = { status: "refused" };
    await run(async () => {
      const token = "startsWork" in command && command.startsWork ? Symbol(action) : null;
      if (token) snapshots.indicators.beginLocalWork(token, runId);
      try {
        if ("repository" in command && command.repository !== undefined) {
          try { await ports.requireRepository(command.repository); }
          catch (error) { if (current(owner)) throw error; }
        }
        if (!eligible()) {
          result = { status: "skipped" };
          return false;
        }
        if (action === "approve") dispatchTiming("node", sentAt)(runId);
        const since = snapshots.capture();
        const snapshot = await command.send(ports.control).catch(error => {
          const missing = reconcileMissingReceipt(error, snapshots, action === "create_graph" ? undefined : runId);
          if (missing) result = missing;
          else if (error instanceof ApiRequestError && error.status === 409 && current(owner)) {
            onConflict?.();
          }
          throw error;
        });
        result = ports.publishRunReceipt(snapshot, owner, { mode: action === "create_graph" ? "create" : "run", since });
        // Queue recovery reads the original stop evidence, not a later execution.
        if (action === "pause" && !snapshots.isDeleted(runId)) ports.recoverStopped(snapshot);
        return true;
      } finally {
        if (token) snapshots.indicators.endLocalWork(token);
      }
    });
    return result;
  }
  return { current, execute };
}
