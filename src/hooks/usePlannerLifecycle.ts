import { t } from "../i18n";
import { emptySnapshot, type ChatMessage, type FileAttachment, type ImageAttachment, type PlanMode, type PlanningSummary, type Snapshot } from "../types";
import type { ConversationSession } from "../features/conversation/useConversationSession";
import type { RunContext } from "../features/conversation/application/runPublication";
import type { RunReceipts } from "../features/conversation/useRunReceipts";
import type { PlannerQueries } from "../services/runQueries";
import type { RepositoryAccess } from "./useRepositoryStatus";
import type { RunForeground } from "./useRunForeground";
import type { PlannerSession } from "../features/planner/usePlannerSession";
import { plannerPreflight } from "../features/planner/application/plannerPreflight";
import { claimPlannerDraft } from "../features/planner/application/plannerDraft";
import { createPlannerEventHandler } from "../features/planner/application/plannerEvents";
import { appendPlannerError, initialPlannerStream, stopPlannerStream } from "../services/plannerStream";
import { closeThinkingItems } from "../services/thinkingTranscript";
import { useStableCallback } from "./useStableCallback";
import { deduceRouteType } from "../services/executionRoute";
import type { ProviderCatalog } from "../services/providerAuth";
import { planningFailureDisposition } from "../services/planningErrors";
import type { PlanGoalStream } from "../services/planningStream";
import { dispatchTiming } from "../services/turnTiming";
import { indexOriginalImagePath } from "../services/originalImagePreview";
import { requestBrowserNotificationPermission } from "../services/completionNotifications";
import { completionNotificationsEnabled } from "../services/displayPreferences";
import { stripManagedAttachmentMentions, truncateRunLabel } from "../utils/attachmentPath";
import { resetPresentedCardIds } from "../services/cardAnimations";
import { snapshotBelongsToWorkspace } from "../services/workspaceConversations";
import { canContinuePlanner, isPlannerStop } from "../services/planningRecovery";

type PlannerStartOptions = {
  sentAt?: number;
  fromHome?: boolean;
  onRunStarted?: () => void;
  requestId?: string;
  extensionDraftId?: string;
  editSequence?: number;
  literalSlash?: boolean;
  displayText?: string;
  rawText?: string;
  files?: Array<File | FileAttachment>;
  images?: ImageAttachment[];
};

export interface PlannerLifecycleOptions extends RunContext {
  state: Snapshot;
  foreground: Pick<RunForeground, "run" | "setError" | "foregroundGeneration" | "runNavigation">;
  repositoryStatus: RepositoryAccess["repositoryStatus"];
  applyForegroundSnapshot: RunReceipts["applyForegroundSnapshot"];
  snapshotForRun: PlannerQueries["snapshotForRun"];
  setModal: (modal: "settings") => void;
  session: ConversationSession;
  planner: PlannerSession;
  planning: { planGoalStream: PlanGoalStream };
  getCatalog: () => ProviderCatalog | null | undefined;
  isBootstrapReady: boolean;
  envOverrides: Record<string, string>;
}

// This hook owns request lifetime and foreground effects. A detached turn can
// still confirm its identity and publish a durable snapshot, never a preview.
export function usePlannerLifecycle({
  state, foreground, session, planner, planning, getCatalog, isBootstrapReady, envOverrides,
  config, repositoryStatus, snapshots, setModal, index, applyForegroundSnapshot, snapshotForRun,
}: PlannerLifecycleOptions) {
  const { foregroundGeneration, setError, run, runNavigation } = foreground;
  const {
    routeType, planMode, goal, isPlanning, active, failedPlanning, planningRecovery,
    liveWorkRef, setPlannerStream, queuePlannerStream, setIsPlanning, setGoal, setRouteType, setSelected,
  } = planner;
  const {
    landingGoal: landing, effectiveMessages, sessionEntries, messagesByRunRef, landingComposerDraftsRef,
    setSessionEntries, handleCancelEditMessage, replaceProvisionalRunId, removeProvisionalRunId,
  } = session;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { recordRunToWorkspace, noteRunMessage, rememberMode } = index;

  const startPlanGoal = (
    inputGoal?: string,
    options?: PlannerStartOptions,
    mode?: PlanMode,
    revisionRunId?: string,
    forceFresh?: boolean,
    editedMessage?: ChatMessage,
    allowWhilePlanning = false,
    continuePlanningId?: string,
  ): { accepted: boolean; completion: Promise<boolean> } => {
    const reject = (message?: string) => {
      if (message) setError(message);
      return { accepted: false, completion: Promise.resolve(false) };
    };
    const targetGoal = (inputGoal ?? (options?.fromHome ? landing.getSnapshot() : goal)).trim();
    if (!continuePlanningId && options?.editSequence === undefined && !targetGoal && !options?.images?.length) return reject();
    if (!isBootstrapReady) return reject(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
    if (isPlanning && !allowWhilePlanning) return reject(t("另一个对话仍在规划中；请等待规划完成后再提交新对话，旧会话不会被中断。"));

    const sentAt = options?.sentAt ?? performance.now();
    const planningGeneration = foregroundGeneration.current;
    const revisionId = forceFresh ? undefined : revisionRunId ||
      (routeType === "graph" && state.graph.nodes.length && state.runId ? state.runId : undefined);
    const isContinuing = !!revisionId;
    const liveRevision = isContinuing && state.approved && (active || state.phase === "running");
    const effectiveMode = mode || (isContinuing ? "graph" : planMode);
    const targetRepo = config.repository;
    const problem = plannerPreflight(config, effectiveMode, envOverrides, repositoryStatus, getCatalog());
    if (problem) {
      if (problem.settings) setModal("settings");
      return reject(problem.error);
    }

    if (!revisionRunId || forceFresh) resetPresentedCardIds();
    runNavigation.cancel();
    const scope = planningRecovery.begin(targetRepo);
    const current = () => planningGeneration === foregroundGeneration.current && planningRecovery.current(scope);
    if (completionNotificationsEnabled()) void requestBrowserNotificationPermission();
    const admission = planner.beginRun(effectiveMode, revisionId);
    const provisionalId = admission.provisionalId;
    const extensionId = isContinuing ? undefined : options?.extensionDraftId;
    // A fresh Run is not necessarily a Home send: an edit or separate Hook
    // writer can also allocate one without owning anything in that composer.
    const draft = provisionalId && options?.fromHome
      ? claimPlannerDraft(landingComposerDraftsRef.current, targetRepo, effectiveMode, landing, extensionId) : undefined;
    const message: ChatMessage = {
      ...editedMessage, id: editedMessage?.id || `msg-${options?.requestId ?? Date.now()}`,
      parentId: isContinuing ? sessionEntries.at(-1)?.id ?? null : null,
      role: "user", text: options?.displayText ?? targetGoal, images: options?.images,
      files: options?.files?.length ? options.files.map(({ name, size, type }) => ({ name, size, type })) : editedMessage?.files,
      timestamp: Date.now(), runId: provisionalId ?? revisionId,
      ...(isContinuing ? { animateAppear: !editedMessage } : {}),
    };
    setIsPlanning(true);
    if (provisionalId) {
      setGoal("");
      beginLocalWork(scope, provisionalId);
      setRouteType(effectiveMode);
      setSelected("");
      recordRunToWorkspace(provisionalId, targetRepo, targetGoal, effectiveMode);
      // Only an explicit opening edit carries versions into a fresh Run.
      setSessionEntries([message]);
      setPlannerStream({ ...initialPlannerStream, runId: provisionalId,
        stage: effectiveMode === "graph" ? "planning" : "idle", startedAt: Date.now() });
      snapshots.updateView({ ...emptySnapshot, runId: provisionalId, planType: effectiveMode,
        config: { ...config, repository: targetRepo }, originalGoal: targetGoal, graph: { nodes: [], edges: [] } });
    } else {
      if (revisionId) beginLocalWork(scope, revisionId);
      if (!editedMessage && !continuePlanningId) setSessionEntries(previous => [...(previous.length ? previous : effectiveMessages), message]);
      setPlannerStream(previous => ({ ...previous, runId: revisionId || previous.runId, stage: "planning", isContinuation: true,
        planningId: undefined, recoveringPlanningId: undefined,
        plannerMessageStart: continuePlanningId ? 0 : 1, startedAt: Date.now(),
        items: continuePlanningId ? [] : [{ id: message.id, type: "text", role: "user",
          content: options?.displayText ?? targetGoal, images: message.images, timestamp: Date.now(), animateAppear: !editedMessage }],
        plannerThinking: "", plannerThinkingActive: false, plannerText: "" }));
    }
    // An edit receipt closes only its own editor, even if a newer draft
    // was opened while waiting for the durable Planner branch.
    if (!editedMessage) handleCancelEditMessage();
    setError("");

    const restoreCommittedGraph = async () => {
      if (!revisionId || revisionId.startsWith("pending-")) return;
      try {
        const since = snapshots.capture();
        const durable = await snapshotForRun(revisionId);
        if (current()) {
          snapshots.selectRead(durable, since, candidate => snapshotBelongsToWorkspace(candidate, targetRepo));
        }
      } catch { /* Keep the original planning error visible. */ }
    };
    const completion = run(async () => {
      let confirmed = false;
      let reportedFailure = false;
      let failureSummary: PlanningSummary | undefined;
      try {
        if (!current()) return;
        const signal = admission.attach();
        // Bind the submitted row before any terminal outcome, including a
        // Stop or failure. The view can be reopened while this request runs.
        let bound = false;
        const bindFollowUp = (id?: string) => {
          if (bound || !id || !revisionId || editedMessage || continuePlanningId) return;
          bound = true;
          const bind = (entries: ChatMessage[]) => entries.includes(message)
            ? entries.map(entry => entry === message ? { ...entry, plannerAttemptId: id } : entry) : entries;
          const cached = messagesByRunRef.current.get(revisionId);
          if (cached) messagesByRunRef.current.set(revisionId, bind(cached));
          setSessionEntries(bind);
        };
        const onEvent = createPlannerEventHandler({
          current, deleted: snapshots.isDeleted,
          canPreview: () => !liveRevision && !(isContinuing && state.approved && liveWorkRef.current),
          preview: snapshots.updateView, setRoute: setRouteType, updateStream: setPlannerStream, queueStream: queuePlannerStream,
          confirm(runId, repository) {
            confirmed = true;
            // Direct can receive only a terminal receipt after a lost stream.
            // A graph submission still waits for its own live attempt.
            admission.confirm(runId);
            bindTiming(runId);
            if (provisionalId) options?.images?.forEach(image => indexOriginalImagePath(image, runId));
            options?.onRunStarted?.();
            if (!continuePlanningId && (!isContinuing || !editedMessage)) noteRunMessage(runId, targetRepo, isContinuing);
            if (provisionalId) replaceProvisionalRunId(provisionalId, runId, targetGoal, repository || targetRepo);
          },
          attemptAdmitted(runId, id) {
            admission.confirm(runId, id);
            bindFollowUp(id);
          },
          started(runId, foreground) {
            if (provisionalId) return;
            recordRunToWorkspace(runId, targetRepo, truncateRunLabel(state.originalGoal || targetGoal), effectiveMode);
            if (!foreground) return;
            setPlannerStream(previous => ({ ...previous, runId }));
            snapshots.updateView(previous => ({ ...previous, runId }));
            setSessionEntries(previous => {
              const updated = previous.map(entry => !entry.runId ? { ...entry, runId } : entry);
              messagesByRunRef.current.set(runId, updated);
              return updated;
            });
          },
          complete(snapshot, foreground, id) {
            bindFollowUp(id);
            if (!foreground) {
              if (!provisionalId) recordRunToWorkspace(snapshot.runId, snapshot.config?.repository || targetRepo, undefined, effectiveMode);
              snapshots.commit(snapshot, { view: "background" });
              return;
            }
            const applied = applyForegroundSnapshot(snapshot, planningGeneration);
            setIsPlanning(false);
            if (applied) setRouteType(deduceRouteType(snapshot));
            if (id) setPlannerStream(previous => previous.representedPlanningIds.includes(id)
              ? previous : { ...previous, representedPlanningIds: [...previous.representedPlanningIds, id] });
            void planningRecovery.finish(scope);
          },
          fail(summary, id) {
            reportedFailure = true;
            void planningRecovery.finish(scope, summary, id);
          },
        }, revisionId);
        const bindTiming = dispatchTiming(effectiveMode === 'serial' ? 'direct' : 'planner', sentAt);
        const snapshot = await planning.planGoalStream(targetGoal, config, onEvent, effectiveMode, signal,
          options?.images, revisionId, continuePlanningId, extensionId, options?.literalSlash, options?.editSequence);
        if (!current() || snapshots.isDeleted(snapshot.runId)) return;
        rememberMode(snapshot.runId, effectiveMode);
        setPlannerStream(previous => ({ ...previous, runId: snapshot.runId, items: closeThinkingItems(previous.items),
          stage: "completed", startedAt: undefined }));
      } catch (cause) {
        const error = cause as { message?: string; name?: string; info?: { message?: string }; summary?: PlanningSummary; planningId?: string } | null;
        // Settle the workspace claim independently of visible error handling.
        const disposition = planningFailureDisposition(cause, confirmed);
        if (disposition === "rejected") draft?.restore(!!error?.info?.message?.startsWith("Extension draft not found"),
          options?.rawText ?? stripManagedAttachmentMentions(targetGoal));
        if (disposition === "unknown") draft?.uncertain();
        if (!current()) return;
        const detail = String(error?.message || cause);
        const errorMessage = draft && disposition === "unknown"
          ? t("送达状态未知，请检查对话后再重试：{0}", detail) : detail;
        void restoreCommittedGraph();
        if (error?.name === "AbortError" || errorMessage.includes("AbortError") || errorMessage.includes("The user aborted a request") || isPlannerStop(errorMessage)) {
          setPlannerStream(stopPlannerStream);
          return disposition !== "rejected";
        }
        setError(errorMessage);
        if (provisionalId && !confirmed) failureSummary = error?.summary ?? {
          planningId: "", roles: {}, totalPlanningDuration: 0, modelDuration: 0, status: "failed", error: errorMessage,
          createdAt: Date.now(), repository: targetRepo, planType: effectiveMode, goal: targetGoal, runId: "",
        };
        if (!reportedFailure) void planningRecovery.finish(scope, error?.summary, error?.planningId);
        setPlannerStream(previous => appendPlannerError(previous, errorMessage, true));
        return disposition !== "rejected";
      } finally {
        admission.finish();
        draft?.release();
        endLocalWork(scope);
        if (provisionalId && !confirmed) {
          removeProvisionalRunId(provisionalId, failureSummary);
          if (current()) setGoal(targetGoal);
        }
        if (current()) setIsPlanning(false);
      }
    });
    return { accepted: true, completion };
  };

  const continuePlanner = useStableCallback(() => {
    const previous = failedPlanning ?? state.planning;
    if (!canContinuePlanner(previous, state.runId)) return false;
    return startPlanGoal(previous.goal ?? (state.originalGoal || goal), undefined, "graph", state.runId, false, undefined, false, previous.planningId).accepted;
  });
  const handlePlanGoal = (input: string, options?: PlannerStartOptions) =>
    startPlanGoal(input, { ...options, fromHome: true }).completion;
  return { startPlanGoal, handlePlanGoal, continuePlanner };
}
