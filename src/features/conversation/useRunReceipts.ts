import { useRef, useState } from "react";
import type { RunForeground } from "../../hooks/useRunForeground";
import { localizeError, t } from "../../i18n";
import type { ConversationPort } from "../../services/conversationCommands";
import type { Snapshot } from "../../types";
import { canDispatchFrom, captureDecision, currentObservation, runCapabilities } from "../../lib/runCapabilities";
import { recoveryTarget, type RecoveryTarget } from "../../services/snapshotOrdering";
import { createRunPublication, reconcileMissingReceipt, type RunContext } from "./application/runPublication";

export function useRunReceipts(
  context: RunContext,
  { foregroundGeneration, runNavigation, run, error, setError }: Pick<RunForeground, "foregroundGeneration" | "runNavigation" | "run" | "error" | "setError">,
  conversation: Pick<ConversationPort, "control">,
  hasPreview: () => boolean,
) {
  const { snapshots, config, index } = context;
  const publish = createRunPublication({
    snapshots, repository: config.repository, recordRunToWorkspace: index.recordRunToWorkspace,
  }, foregroundGeneration, hasPreview, runNavigation);
  // The two callbacks travel together with the originating submission.
  // A newer poll may satisfy current() for display, but does not give an
  // old acknowledgement a second opportunity to start work.
  const resumable = new WeakMap<Snapshot, AbortSignal>();
  const publishRunReceipt: typeof publish = (snapshot, owner, options) => {
    const receipt = publish(snapshot, owner, options);
    if (!options?.mode && receipt.published && receipt.current() && snapshot.paused) resumable.set(snapshot, snapshots.connection);
    return receipt;
  };
  type Retry = { decision: NonNullable<ReturnType<typeof captureDecision>>; connection: AbortSignal; error: string };
  const [pendingResume, setPendingResume] = useState<Retry | null>(null);
  const claimed = useRef<Retry | null>(null);

  // Failed write-back also sets paused. Its Merger can run independently;
  // only an explicit retry_publication may release that barrier.
  const canAutoResume = (snapshot: Snapshot) =>
    snapshot.paused && runCapabilities(snapshot)?.resume.allowed === true &&
      (snapshot.planType !== "serial" || snapshot.workbench?.directRecovery?.action === "resume");
  const stillPaused = ({ decision, connection }: Pick<Retry, "decision" | "connection">) => {
    const view = snapshots.getView();
    return !connection.aborted && runNavigation.pendingId === null && !snapshots.isDeleted(decision.runId) &&
      !snapshots.status(decision.runId).suspended && canDispatchFrom(decision, view, foregroundGeneration.current) &&
      currentObservation(view, snapshots.latest(decision.runId)) && canAutoResume(view);
  };
  // The message may be accepted after a new Pause. Its receipt cannot
  // authorize releasing a barrier that the sender did not see.
  const resume = async (receipt: Snapshot, generation: number, target: RecoveryTarget, authorized: boolean) => {
    const { runId, recoverySequence } = target;
    if (!authorized || receipt.runId !== runId || !Number.isSafeInteger(recoverySequence) || recoverySequence <= 0 ||
        !receipt.eventCursor || recoverySequence > receipt.eventCursor) return receipt;
    const decision = captureDecision(receipt, generation);
    const connection = snapshots.connection;
    if (!decision || !canAutoResume(receipt) || !stillPaused({ decision, connection })) return receipt;
    const since = snapshots.capture();
    try {
      const resumed = await conversation.control("resume_after_intervention", { runId, recoverySequence });
      const result = publish(resumed, { runId, generation }, { since });
      const latest = result.current();
      if (result.published && latest) setPendingResume(null);
      return latest ?? resumed;
    } catch (error) {
      if (connection.aborted) return receipt;
      const missing = reconcileMissingReceipt(error, snapshots, runId);
      if (stillPaused({ decision, connection })) {
        const detail = localizeError(error instanceof Error ? error.message : String(error));
        if (missing) {
          // Never offer to replay a possibly completed resume on a later pause.
          setPendingResume(null);
          setError(detail);
          return receipt;
        }
        const message = t("消息已保存，但尚未恢复执行：{0}", detail);
        setPendingResume({ decision, connection, error: message });
        setError(message);
      }
      return receipt;
    }
  };

  const resumeAcceptedConversation = async (receipt: Snapshot, generation: number, target: RecoveryTarget, authorized: boolean) => {
    const connection = resumable.get(receipt);
    resumable.delete(receipt);
    return connection && !connection.aborted ? resume(receipt, generation, target, authorized) : receipt;
  };

  const retryResume = pendingResume?.error === error && stillPaused(pendingResume)
    ? () => {
      if (claimed.current === pendingResume || !stillPaused(pendingResume)) return false;
      claimed.current = pendingResume;
      return run(async () => {
        const view = snapshots.getView();
        await resume(view, pendingResume.decision.generation, recoveryTarget(view), canAutoResume(view));
      });
    }
    : null;

  return { publishRunReceipt, resumeAcceptedConversation, retryResume };
}

export type RunReceipts = ReturnType<typeof useRunReceipts>;
