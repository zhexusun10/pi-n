import { useEffect, useRef, useState } from "react";
import type { ConfirmModalState } from "../../components/modals/ConfirmModal";
import { useRepositoryStatus } from "../../hooks/useRepositoryStatus";
import { localizeError, t } from "../../i18n";
import { createRunNavigation } from "../../services/runNavigation";
import type { RunSnapshotStore } from "../../services/runSnapshotStore";
import { runtimeService } from "../../services/runtime";
import { snapshotBelongsToWorkspace } from "../../services/workspaceConversations";
import type { Config, Snapshot } from "../../types";
import type { ConversationIndex } from "./conversationIndex";

/** All foreground requests share a generation. Leaving the view retires UI
 * callbacks, but an accepted operation may still publish to the old Run. */
export function useRunOperations(snapshots: RunSnapshotStore, index: ConversationIndex, config: Config) {
  const { repositoryStatus, readLocalStatus } = useRepositoryStatus(config.repository);
  const repositoryBlocked = !!config.repository && repositoryStatus?.valid === false;
  const requireRepository = async (repository: string) => {
    const status = await runtimeService.repositoryStatus(repository);
    if (!status.valid) throw new Error(status.error || t("项目绑定已失效，请重新选择目录。"));
  };
  const [modal, setModal] = useState<"settings" | "editor" | "approval" | "search" | "hooks" | null>(null);
  const [confirmModal, setConfirmModal] = useState<ConfirmModalState | null>(null);
  const [error, setError] = useState("");
  const [pendingResume, setPendingResume] = useState<{ runId: string; generation: number; error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyOperations = useRef(0);
  const [loadingRunId, setLoadingRunId] = useState<string | null>(null);
  const [runNavigation] = useState(() => createRunNavigation(snapshots, runtimeService.navigationSnapshot, setLoadingRunId));
  const foregroundGeneration = runNavigation.generation;
  useEffect(() => () => runNavigation.leave(), [runNavigation]);
  const planningAbortControllerRef = useRef<AbortController | null>(null);

  const setComposerSnapshot = (snapshot: Snapshot) => snapshots.commit(snapshot, { holdDraft: !!planningAbortControllerRef.current });
  const commitOperationSnapshot = (snapshot: Snapshot, generation: number, composerMutation = false) => {
    const ownsView = generation === foregroundGeneration.current && !snapshots.isDeleted(snapshot.runId) &&
      snapshotBelongsToWorkspace(snapshot, config.repository);
    const published = snapshots.commit(snapshot, { view: ownsView ? "select" : "background", holdDraft: composerMutation && !!planningAbortControllerRef.current });
    if (published && snapshot.runId && snapshot.config?.repository) index.recordRunToWorkspace(snapshot.runId, snapshot.config.repository);
    return { ownsView, published };
  };
  const applyForegroundSnapshot = (snapshot: Snapshot, generation: number, composerMutation = false) => {
    const { ownsView, published } = commitOperationSnapshot(snapshot, generation, composerMutation);
    return ownsView && published;
  };

  const acceptConversationSnapshot = (snapshot: Snapshot, runId: string, generation: number) => {
    if (snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
    return commitOperationSnapshot(snapshot, generation).ownsView;
  };
  const resumeAcceptedConversation = async (receipt: Snapshot, generation: number) => {
    const runId = receipt.runId;
    const stillPaused = () => generation === foregroundGeneration.current &&
      snapshots.getView().runId === runId && snapshots.getView().paused;
    if (!receipt.paused || !stillPaused()) return receipt;
    try {
      const resumed = await runtimeService.control("resume_after_intervention", { runId });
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

  const run = async (work: () => Promise<boolean | void>, { acceptWhenDetached = false } = {}): Promise<boolean> => {
    const generation = foregroundGeneration.current;
    busyOperations.current += 1;
    setBusy(true);
    setError("");
    try {
      const result = await work();
      return (acceptWhenDetached || generation === foregroundGeneration.current) && result !== false;
    } catch (err) {
      if (generation === foregroundGeneration.current) {
        setError(err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err));
      }
      return false;
    } finally {
      if (generation === foregroundGeneration.current) {
        busyOperations.current -= 1;
        setBusy(busyOperations.current > 0);
      }
    }
  };

  const retryResume = pendingResume?.error === error && pendingResume.generation === foregroundGeneration.current &&
    snapshots.getView().runId === pendingResume.runId && snapshots.getView().paused
    ? () => run(async () => {
      const receipt = snapshots.getView();
      if (receipt.runId !== pendingResume.runId) return false;
      await resumeAcceptedConversation(receipt, pendingResume.generation);
    })
    : null;

  const leave = () => {
    runNavigation.leave();
    busyOperations.current = 0;
    setBusy(false);
    setPendingResume(null);
    planningAbortControllerRef.current = null;
    setModal(null);
    setConfirmModal(null);
  };

  return {
    snapshots, index, config, repositoryStatus, readLocalStatus, repositoryBlocked, requireRepository,
    modal, setModal, confirmModal, setConfirmModal, error, setError, retryResume, busy,
    loadingRunId, runNavigation, foregroundGeneration, planningAbortControllerRef, run, leave,
    setComposerSnapshot, applyForegroundSnapshot, acceptConversationSnapshot, resumeAcceptedConversation,
  };
}

export type RunOperations = ReturnType<typeof useRunOperations>;
