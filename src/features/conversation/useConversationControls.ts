import { useCallback, useMemo } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RepositoryAccess } from "../../hooks/useRepositoryStatus";
import { ownsStoppedDraft } from "../../lib/steerDelivery";
import { ComposerDrafts } from "../../services/composerDrafts";
import type { ConversationPort } from "../../services/conversationCommands";
import { combineAbortSignals } from "../../services/requestTimeout";
import type { Snapshot } from "../../types";
import { captureNodeRecovery, createNodeExecutor, type NodeRecovery } from "./application/nodeCommands";
import { captureRunOwner } from "./application/runCommands";
import type { PublishRunReceipt, RunContext } from "./application/runPublication";
import type { ConversationWorkbench } from "./useConversationWorkbench";
import type { RunInterrupt } from "./useRunInterrupt";
import { directStopTarget } from "../../services/runControls";

type StopScope = Parameters<RunInterrupt>;

interface Inputs extends Pick<RunContext, "snapshots" | "config"> {
  foreground: Pick<RunForeground, "run" | "foregroundGeneration" | "runNavigation">;
  repository: Pick<RepositoryAccess, "requireRepository">;
  conversation: Pick<ConversationPort, "control" | "recoverStopped">;
  publishRunReceipt: PublishRunReceipt;
  interruptRun: RunInterrupt;
}

export function useConversationControls(state: Snapshot, workbench: Pick<ConversationWorkbench, "routeType" | "selected">,
  drafts: ComposerDrafts, inputs: Inputs) {
  const { snapshots, config, conversation, publishRunReceipt } = inputs;
  const { run, foregroundGeneration, runNavigation } = inputs.foreground;
  const { routeType, selected } = workbench;
  const generation = foregroundGeneration.current;
  const connection = snapshots.connection;
  const directStop = directStopTarget(state);
  const owner = useMemo(() => captureRunOwner(state, generation, connection), [state, generation, connection]);
  // Capture attempts and draft addresses from the click's render. The Stop
  // reply can already be terminal, or a new attempt can own the same node.
  // Topology Pause stops workers, not the Planner or independent Mergers.
  function recoverStopped(receipt: Snapshot, [target, executionId, kind]: StopScope = []) {
    const { runId } = state;
    if (!runId || receipt.runId !== runId || connection.aborted || snapshots.isDeleted(runId)) return;
    const queues = receipt.deliveryFacts?.stoppedQueues;
    if (!queues?.length) return;
    const merger = kind === "merger";
    // A pre-dispatch Stop owns no live queue, even if an older writer is
    // still draining. Only Compile's topology Pause can address many writers.
    const clicked = new Map<string, string>();
    if (state.planType === "serial") {
      if (!directStop || !("executionId" in directStop)) return;
      clicked.set(directStop.executionId, "task");
    } else {
      for (const e of merger ? state.mergers ?? [] : state.executions) {
        if (e.status === "running") clicked.set(e.id, e.node);
      }
    }
    for (const { node, executionId: id, merger: ownerRole, recoveredBy } of queues) {
      if (recoveredBy || ownerRole !== merger || clicked.get(id) !== node ||
          (target && target !== node) || (executionId && executionId !== id)) continue;
      const key = merger ? ComposerDrafts.viewKey(selected, id) : ComposerDrafts.viewKey(routeType === "serial" ? "" : node);
      // Recovery is a separate operation, dispatched after the Stop commit,
      // but it must not poll another backend after a reconnect.
      const since = snapshots.capture();
      void drafts.recoverStopped(key, { runId, node, executionId: id },
        (signal, requestId) => conversation.recoverStopped(runId, node, id, combineAbortSignals(signal, connection), requestId),
        (result, requestId) => {
          if (connection.aborted || snapshots.isDeleted(runId)) return [];
          publishRunReceipt(result.snapshot, { runId, generation }, { mode: "metadata", since });
          const latest = snapshots.receiptOwner(result.snapshot, since);
          return latest && ownsStoppedDraft(latest, node, id, requestId, merger) ? result.messages : [];
        },
      ).catch(error => { if (!connection.aborted) console.warn("Stopped queue confirmation failed:", error); });
    }
  }

  const ports = {
    foregroundGeneration, runNavigation, run, snapshots, requireRepository: inputs.repository.requireRepository,
    control: conversation.control, publishRunReceipt, recoverStopped,
  };
  const { current, execute } = createNodeExecutor(ports);
  const interruptOwned = useStableCallback(async (source: typeof owner, stop: RunInterrupt, scope: StopScope) => {
    if (!current(source)) return;
    const stopped = await stop(...scope);
    if (stopped) recoverStopped(stopped, scope);
  });
  const interrupt = useCallback((...scope: StopScope) => interruptOwned(owner, inputs.interruptRun, scope),
    [interruptOwned, owner, inputs.interruptRun]);

  const dispatch = useStableCallback(async (command?: NodeRecovery) => {
    if (!command) return false;
    const result = await execute(command);
    return result.status === "accepted" && (!!result.current() || (!!result.missingProjection && current(command.owner)));
  });
  const resumeNode = useCallback((node?: string) =>
    dispatch(captureNodeRecovery(state, node, generation, config.repository, connection)),
    [dispatch, state, generation, config.repository, connection]);

  const canInterrupt = state.planType !== "serial" || state.runId.startsWith("pending-") || !!directStop;
  return { interrupt: canInterrupt ? interrupt : undefined, resumeNode, ports };
}
