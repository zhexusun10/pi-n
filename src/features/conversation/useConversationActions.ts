import { useEffect, useRef } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { useWorkbenchLoading } from "../../hooks/useWorkbenchLoading";
import { t } from "../../i18n";
import type { ConversationSearchMatch } from "../../services/apiContract.generated";
import { resetPresentedCardIds } from "../../services/cardAnimations";
import { directConfig } from "../../services/configFields";
import { landingDraftKey } from "../../services/landingDraft";
import { stripManagedAttachmentMentions } from "../../utils/attachmentPath";
import { workspaceKey } from "../../services/workspaceConversations";
import { deduceRouteType } from "../../services/executionRoute";
import { prefetchFileChangeSummary } from "../../services/fileChanges";
import { initialPlannerStream } from "../../services/plannerStream";
import { conversationApi } from "../../services/backend/conversation";
import { fileApi } from "../../services/backend/files";
import { retentionApi } from "../../services/backend/retention";
import { invalidateTranscriptCaches } from "../../services/transcriptCache";
import { emptySnapshot, type PinDotColor, type PlanMode, type ProjectItem, type ReplyCheckpoint, type Snapshot } from "../../types";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { Settings } from "../settings/useSettings";
import type { useWorkspaceActions } from "../workspace/useWorkspaceActions";
import type { ConversationSession } from "./useConversationSession";
import { useCopyRunPrompt } from "./useCopyRunPrompt";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "./application/runPublication";
import type { ConfirmModalState } from "../../components/modals/ConfirmModal";
import type { RunReceipts } from "./useRunReceipts";

interface Options extends Pick<RunContext, "index" | "snapshots"> {
  state: Snapshot;
  foreground: Pick<RunForeground, "runNavigation" | "foregroundGeneration" | "run" | "setError" | "loadingRunId">;
  setConfirmModal: (confirmation: ConfirmModalState) => void;
  setModal: (modal: null) => void;
  publishRunReceipt: RunReceipts["publishRunReceipt"];
  session: ConversationSession;
  planner: PlannerSession;
  settings: Settings;
  workspace: Pick<ReturnType<typeof useWorkspaceActions>, "findProject" | "selectProjectIdentity">;
  workbench: Pick<ReturnType<typeof useWorkbenchLoading>, "beginNavigation">;
}

export function useConversationActions({
  state, snapshots, index, foreground, session, planner, settings, workspace, workbench,
  setConfirmModal, setModal, publishRunReceipt,
}: Options) {
  const { runNavigation, foregroundGeneration, run, setError, loadingRunId } = foreground;
  const { config, displayedRunIdRef, isBootstrapReady, selectConversation } = settings;
  const currentRepoPath = workspaceKey(config.repository);
  const { findProject, selectProjectIdentity } = workspace;
  const { plannerRunId, setPlannerStream, isPlanning, recoveredPlanning, setRouteType, setGoal, setSelected } = planner;
  const { forgetRuns, detachForeground, showHome, restoreConversationEntries } = session;
  const { clearRunUnread } = snapshots.indicators;
  const setState = snapshots.updateView;
  const copy = useCopyRunPrompt(setError);

  const showSelectedRun = (snapshot: Snapshot, switched: boolean, project?: ProjectItem) => {
    // The read, including a notification's workspace lookup, succeeded. Only
    // now change workspace; do not bounce through Home or issue a second read.
    if (project) {
      selectProjectIdentity(project);
      resetPresentedCardIds();
    }
    selectConversation(snapshot);
    setRouteType(deduceRouteType(snapshot));
    setGoal(snapshot.originalGoal || index.getSnapshot().runLabels[snapshot.runId] || "");
    if (switched || project) {
      setPlannerStream(initialPlannerStream);
      restoreConversationEntries(snapshot.runId);
    }
    setSelected("");
    setError("");
  };

  const handleDeleteRuns = (ids: string[]) => run(async () => {
    const generation = foregroundGeneration.current;
    const selected = new Set(ids);
    // Delete the viewed run last so a failure on an earlier card leaves the reader in place.
    const current = snapshots.getView().runId;
    const ordered = [...selected].sort((a, b) => Number(a === current) - Number(b === current));
    for (const runIdToDelete of ordered) {
      await retentionApi.deleteRun(runIdToDelete);
      const viewed = snapshots.getView().runId === runIdToDelete;
      forgetRuns(new Set([runIdToDelete]));
      if (!viewed) continue;
      // Removing the retained view also resets Home's model and draft. A newer
      // navigation still owns its request and any error it may have reported.
      if (generation === foregroundGeneration.current && runNavigation.pendingId === null) {
        detachForeground(config.repository);
      }
      selectConversation();
      showHome(config.repository, { preserveError: true });
    }
  });

  const handleDeleteRunConfirm = (runId: string) => {
    if (runId.startsWith("pending-")) {
      setError(t("对话正在创建，请稍后再删除。"));
      return;
    }
    const shortId = runId.slice(0, 8);
    setConfirmModal({
      title: t("删除对话"),
      message: t("确定删除对话「{0}」吗？", shortId),
      detail: t("对话 ID: {0}\n删除后该对话的记录与本地事件日志将被彻底清除", runId),
      confirmText: t("删除对话"),
      danger: true,
      onConfirm: () => handleDeleteRuns([runId]),
    });
  };

  const deleteSection = useStableCallback((name: string) => {
    const { workspaceRuns, runSections } = index.getSnapshot();
    const remove = () => index.deleteSection(currentRepoPath, name);
    if (!workspaceRuns[currentRepoPath]?.some(id => runSections[id] === name)) return remove();
    setConfirmModal({
      title: t("删除分区"),
      message: t("确定删除分区「{0}」吗？", name),
      detail: t("对话会回到默认分组，不会被删除。置顶和归档状态不变。"),
      confirmText: t("删除分区"), danger: true, onConfirm: remove,
    });
  });

  const handleBatchDeleteConfirm = (ids: string[], confirmed: () => void) => {
    const runs = index.getSnapshot().workspaceRuns[currentRepoPath] ?? [];
    if (!ids.length || ids.some(id => id.startsWith("pending-") || !runs.includes(id))) return;
    setConfirmModal({
      title: t("确定删除选中的 {0} 个对话？", ids.length),
      message: t("对话记录和本地事件日志将被永久删除，无法撤销。"),
      confirmText: t("删除对话"), danger: true,
      onConfirm: () => { confirmed(); void handleDeleteRuns(ids); },
    });
  };

  // A new conversation is only a view change. The backend may still be
  // executing the previous Run; never reset or terminate it from this button.
  const handleNewConversation = () => {
    detachForeground(config.repository);
    selectConversation();
    showHome(config.repository);
  };

  // Only a lost typed Home prompt offers a text copy. Recheck both the
  // originating action and the destination draft, including other windows.
  const restartDirect = (runId: string, copy: boolean) => {
    const view = snapshots.getView();
    const hint = view.workbench?.directRecovery;
    if (runNavigation.pendingId || view.runId !== runId || view.planType !== "serial" ||
        !hint || hint.recoverySequence !== view.eventCursor ||
        (hint.action !== "new" && hint.action !== "reinvoke")) return;
    const text = copy && hint.action === "new" ? stripManagedAttachmentMentions(view.originalGoal) : "";
    handleNewConversation();
    if (!text) return;
    const key = landingDraftKey(config.repository);
    const drafts = session.landingComposerDraftsRef.current;
    if (session.landingGoal.getSnapshot() || drafts.attachment(key) || drafts.recall(key).images.length ||
        session.workbenchRefs.refused(config.repository)) {
      setError(t("已保留现有草稿，请先处理草稿再复制。"));
      return;
    }
    session.handleLandingGoalChange(text);
  };

  const renameComposerConversation = async (runId: string, title: string) => {
    if (!isBootstrapReady) throw new Error(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
    const generation = foregroundGeneration.current;
    if (!runId || runId !== state.runId || displayedRunIdRef.current !== state.runId) throw new Error(t("会话已切换，请重试。"));
    const snapshot = await conversationApi.composerRename({ runId, title });
    publishRunReceipt(snapshot, { runId, generation }, { mode: "metadata" });
  };

  const handleLoadRun = useStableCallback((id: string, source: "sidebar" | "search" | "notification" = "sidebar") => {
    const { workspaceRuns, runModes, runLabels } = index.getSnapshot();
    if (!id || snapshots.isDeleted(id) || ((source === "sidebar" || id.startsWith("pending-")) && !workspaceRuns[currentRepoPath]?.includes(id))) return;
    if (source === "notification") setModal(null);
    if (source !== "sidebar" && id === state.runId && !isPlanning && !recoveredPlanning) {
      runNavigation.cancel();
      clearRunUnread(id);
      setSelected("");
      return;
    }
    workbench.beginNavigation(); // Preload the workbench in parallel with the metadata read.
    if (id.startsWith("pending-")) {
      if (id === state.runId) { runNavigation.cancel(); return; }
      detachForeground(config.repository);
      const mode = runModes[id] === "serial" ? "serial" : "graph";
      const label = runLabels[id] || "";
      setState({ ...emptySnapshot, runId: id, planType: mode, config: mode === "serial" ? directConfig(config) : config,
        phase: mode === "serial" ? "" : "planning", originalGoal: label });
      setPlannerStream(mode === "serial" ? initialPlannerStream
        : { ...initialPlannerStream, runId: id, stage: "planning", startedAt: Date.now() });
      restoreConversationEntries(id);
      setRouteType(mode);
      setGoal(label);
      setSelected("");
      setError("");
      return;
    }
    if (id !== state.runId || isPlanning || recoveredPlanning) detachForeground(config.repository);
    prefetchFileChangeSummary(id, () => fileApi.getFileChanges(id, undefined, undefined, { offset: 0, limit: 60 }));
    void runNavigation.open(id, {
      repository: config.repository,
      findProject: source === "notification" ? findProject : undefined,
      onSelect: showSelectedRun,
      onForeignOwner: index.recordRunToWorkspace,
      onMissing(missing) {
        const viewed = snapshots.getView().runId === missing;
        // Explicit deletes already invalidate transcripts in the retention adapter.
        invalidateTranscriptCaches(missing);
        forgetRuns(new Set([missing]));
        setError("");
        if (viewed) handleNewConversation();
      },
      onError: setError,
    });
  });

  const branching = useRef(false);
  const branchRun = useStableCallback(async (id: string, checkpoint?: ReplyCheckpoint, mode?: PlanMode) => {
    if (branching.current || !id || id.startsWith("pending-") || snapshots.isDeleted(id)) return;
    branching.current = true;
    const generation = foregroundGeneration.current;
    try {
      await run(async () => {
        const fork = await conversationApi.branchConversation(id, checkpoint, mode);
        const repository = fork.config?.repository || config.repository;
        index.recordRunToWorkspace(fork.runId, repository, fork.title || fork.originalGoal, fork.planType ?? mode ?? "serial");
        index.noteRunMessage(fork.runId, repository, false);
        // A later navigation owns the foreground, but the new card still belongs to its project.
        if (generation === foregroundGeneration.current && workspaceKey(repository) === currentRepoPath) {
          index.setGroupCollapsed(repository, "今天", false);
          handleLoadRun(fork.runId);
        }
      });
    } finally {
      branching.current = false;
    }
  });

  const handleOpenNotificationRun = useStableCallback((id: string) => handleLoadRun(id.trim(), "notification"));

  const archiveRun = useStableCallback((id: string) => {
    if (!id || id.startsWith("pending-")) return;
    index.archive(id, config.repository);
    if (state.runId === id || loadingRunId === id || plannerRunId === id) handleNewConversation();
  });
  const pinRun = useStableCallback((id: string, color: PinDotColor) => index.pin(id, config.repository, color));
  const unpinRun = useStableCallback((id: string) => index.pin(id, config.repository));
  const reorderRuns = useStableCallback((visible: string[], from: number, to: number) => index.reorder(config.repository, visible, from, to));
  // Search can run on the first paint. Don't open a composer against the
  // previous backend's data path, or let a late selection replace a newer one.
  const pendingSearch = useRef<{ id: string; generation: number; repository: string } | null>(null);
  const handleSelectSearchMatch = useStableCallback((match: ConversationSearchMatch) => {
    if (isBootstrapReady) return handleLoadRun(match.runId, "search");
    detachForeground(config.repository);
    pendingSearch.current = { id: match.runId, generation: foregroundGeneration.current, repository: currentRepoPath };
  });
  useEffect(() => {
    if (!isBootstrapReady) return;
    const pending = pendingSearch.current;
    pendingSearch.current = null;
    if (pending && pending.generation === foregroundGeneration.current && pending.repository === currentRepoPath) {
      handleLoadRun(pending.id, "search");
    }
  }, [isBootstrapReady, currentRepoPath, foregroundGeneration, handleLoadRun]);

  return {
    ...copy, branchRun, handleLoadRun, handleOpenNotificationRun, handleSelectSearchMatch, renameComposerConversation,
    archiveRun, unarchiveRun: index.unarchive, pinRun, unpinRun, reorderRuns, deleteSection,
    moveToSection: useStableCallback((ids: string[], name: string | null) => index.moveToSection(config.repository, ids, name)),
    setGroupCollapsed: useStableCallback((key: string, collapsed: boolean) => index.setGroupCollapsed(config.repository, key, collapsed)),
    deleteRun: useStableCallback(handleDeleteRunConfirm), deleteRuns: useStableCallback(handleBatchDeleteConfirm),
    newConversation: useStableCallback(handleNewConversation),
    restartDirect: useStableCallback(restartDirect),
  };
}
