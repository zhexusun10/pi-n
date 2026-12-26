import { useState } from "react";
import type { RunForeground } from "../../hooks/useRunForeground";
import { localizeError, t } from "../../i18n";
import type { ConversationPort } from "../../services/conversationCommands";
import type { Snapshot } from "../../types";
import { permissionSource } from "../../lib/runCapabilities";
import { recoveryTarget, type RecoveryTarget } from "../../services/snapshotOrdering";
import { createRunPublication, type RunContext } from "./application/runPublication";

export function useRunReceipts(
  context: RunContext,
  { foregroundGeneration, run, error, setError }: Pick<RunForeground, "foregroundGeneration" | "run" | "error" | "setError">,
  conversation: Pick<ConversationPort, "control">,
  hasPreview: () => boolean,
) {
  const { snapshots, config, index } = context;
  const publication = createRunPublication({
    snapshots, repository: config.repository, recordRunToWorkspace: index.recordRunToWorkspace,
  }, foregroundGeneration, hasPreview);
  const { acceptConversationSnapshot } = publication;
  const [pendingResume, setPendingResume] = useState<{ runId: string; generation: number; error: string } | null>(null);

  // Failed write-back also sets paused. Its Merger can run independently;
  // only an explicit retry_publication may release that barrier.
  const canAutoResume = (snapshot: Snapshot) =>
    permissionSource(snapshot) !== "revoked" && snapshot.paused && !["publishing", "merging", "publication_failed"].includes(snapshot.phase);
  // The message may be accepted after a new Pause. Its receipt cannot
  // authorize releasing a barrier that the sender did not see.
  const resumeAcceptedConversation = async (receipt: Snapshot, generation: number, target: RecoveryTarget) => {
    const { runId, recoverySequence } = target;
    if (receipt.runId !== runId) return receipt;
    const stillPaused = () => generation === foregroundGeneration.current &&
      snapshots.getView().runId === runId && canAutoResume(snapshots.getView());
    if (!canAutoResume(receipt) || !stillPaused()) return receipt;
    try {
      const resumed = await conversation.control("resume_after_intervention", { runId, recoverySequence });
      if (acceptConversationSnapshot(resumed, runId, generation)) setPendingResume(null);
      return resumed;
    } catch (error) {
      if (stillPaused()) {
        const message = t("消息已保存，但尚未恢复执行：{0}", localizeError(error instanceof Error ? error.message : String(error)));
        setPendingResume({ runId, generation, error: message });
        setError(message);
      }
      return receipt;
    }
  };

  const retryResume = pendingResume?.error === error && pendingResume.generation === foregroundGeneration.current &&
    snapshots.getView().runId === pendingResume.runId && canAutoResume(snapshots.getView())
    ? () => pendingResume.generation === foregroundGeneration.current && run(async () => {
      const receipt = snapshots.getView();
      if (receipt.runId !== pendingResume.runId) return false;
      await resumeAcceptedConversation(receipt, pendingResume.generation, recoveryTarget(receipt));
    })
    : null;

  return { ...publication, resumeAcceptedConversation, retryResume };
}

export type RunReceipts = ReturnType<typeof useRunReceipts>;
