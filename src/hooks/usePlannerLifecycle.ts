import { t } from "../i18n";
import { canDispatchFrom, captureDecision, currentObservation } from "../lib/runCapabilities";
import { emptySnapshot, type ChatMessage, type PlanningSummary, type Snapshot } from "../types";
import type { ConversationSession } from "../features/conversation/useConversationSession";
import { ownsOpening, sessionProblem } from "../features/conversation/application/workbenchRefs";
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
import { deduceRouteType } from "../services/executionRoute";
import type { ProviderCatalog } from "../services/providerAuth";
import { planningFailureDisposition } from "../services/planningErrors";
import type { WorkbenchSession } from "./useWorkbenchSession";
import type { PlanGoalStream } from "../services/planningStream";
import { dispatchTiming } from "../services/turnTiming";
import { indexOriginalImagePath } from "../services/originalImagePreview";
import { requestBrowserNotificationPermission } from "../services/completionNotifications";
import { completionNotificationsEnabled } from "../services/displayPreferences";
import { stripManagedAttachmentMentions, truncateRunLabel } from "../utils/attachmentPath";
import { resetPresentedCardIds } from "../services/cardAnimations";
import { snapshotBelongsToWorkspace } from "../services/workspaceConversations";
import { plannerContinuation } from "../services/planningRecovery";
import { ownsForegroundRun } from "../features/conversation/application/foreground";
import { plannerRequest, type PlannerStartOptions, type StartPlanner } from "../features/planner/application/launch";

export interface PlannerLifecycleOptions extends RunContext {
  state: Snapshot;
  foreground: Pick<RunForeground, "run" | "setError" | "foregroundGeneration" | "runNavigation">;
  repositoryStatus: RepositoryAccess["repositoryStatus"];
  compileError?: string;
  publishRunReceipt: RunReceipts["publishRunReceipt"];
  snapshotForRun: PlannerQueries["snapshotForRun"];
  setModal: (modal: "settings") => void;
  session: ConversationSession;
  home: WorkbenchSession;
  planner: PlannerSession;
  planning: { planGoalStream: PlanGoalStream };
  getCatalog: () => ProviderCatalog | null | undefined;
  isBootstrapReady: boolean;
  envOverrides: Record<string, string>;
}

// This hook owns request lifetime and foreground effects. A detached turn can
// still confirm its identity and publish a durable snapshot, never a preview.
export function usePlannerLifecycle({
  state, foreground, session, home, planner, planning, getCatalog, isBootstrapReady, envOverrides,
  config, repositoryStatus, compileError, snapshots, setModal, index, publishRunReceipt, snapshotForRun,
}: PlannerLifecycleOptions) {
  const { foregroundGeneration, setError, run, runNavigation } = foreground;
  const {
    planMode, goal, isPlanning, active, planningRecovery,
    liveWorkRef, setPlannerStream, queuePlannerStream, setIsPlanning, setGoal, setRouteType, setSelected,
  } = planner;
  const {
    landingGoal: landing, effectiveMessages, sessionEntries, messagesByRunRef, landingComposerDraftsRef,
    setSessionEntries, handleCancelEditMessage, replaceProvisionalRunId, removeProvisionalRunId,
  } = session;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { recordRunToWorkspace, noteRunMessage, rememberMode } = index;

  const visit = foregroundGeneration.current;
  const startPlanGoal: StartPlanner = launch => {
    const { options, target, editedMessage } = launch;
    const request = plannerRequest(launch, config);
    const { goal: targetGoal, revisionRunId: revisionId, continuePlanningId, mode: effectiveMode } = request;
    const reject = (message?: string) => {
      if (message) setError(message);
      return { accepted: false, completion: Promise.resolve(false) };
    };
    const authorized = () => {
      if (visit !== foregroundGeneration.current || runNavigation.pendingId !== null) return false;
      if (target.kind === "new") return true;
      const owner = { runId: target.runId, generation: visit };
      if (!revisionId || revisionId !== state.runId || !ownsForegroundRun({ foregroundGeneration, runNavigation, snapshots }, owner)) return false;
      const view = snapshots.getView();
      if (!canDispatchFrom(launch.source, view, visit) || !currentObservation(view, snapshots.latest(view.runId)) ||
          view.planType === "serial") return false;
      if (target.kind === "replacement") return view.plannerHistory?.pendingEditSequence === target.editSequence;
      if (target.kind === "continue") return plannerContinuation(view)?.planningId === target.planningId;
      return view.planType === "graph";
    };
    if (!authorized()) return reject(t("操作资格已过期，请刷新后重试。"));
    if (target.kind !== "continue" && target.kind !== "replacement" && !targetGoal && !request.images?.length) return reject();
    if (!isBootstrapReady) return reject(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
    if (isPlanning) return reject(t("另一个对话仍在规划中；请等待规划完成后再提交新对话，旧会话不会被中断。"));

    const sentAt = options.sentAt ?? performance.now();
    const planningGeneration = foregroundGeneration.current;
    const isContinuing = !!revisionId;
    const liveRevision = isContinuing && state.approved && (active || state.phase === "running");
    if (effectiveMode === "graph" && compileError) return reject(compileError);
    const targetRepo = config.repository;
    const problem = plannerPreflight(config, effectiveMode, envOverrides, repositoryStatus, getCatalog());
    if (problem) {
      if (problem.settings) setModal("settings");
      return reject(problem.error);
    }

    const ref = target.kind === "new" ? target.workbench : undefined;
    const binding = ref && session.workbenchRefs.claim(targetRepo, ref);
    if (ref && !binding) return reject(t("会话已切换，请重试。"));
    if (target.kind === "new") resetPresentedCardIds();
    runNavigation.cancel();
    const scope = planningRecovery.begin(targetRepo);
    const current = () => planningGeneration === foregroundGeneration.current && planningRecovery.current(scope);
    if (completionNotificationsEnabled()) void requestBrowserNotificationPermission();
    const admission = planner.beginRun(effectiveMode, revisionId);
    // Direct startup Stop has an immutable execution boundary. Only a
    // Planner Stop needs to hold the stream open until its reply arrives.
    const waitingForPlannerStop = () => effectiveMode !== "serial" && !!admission.stopping();
    const provisionalId = admission.provisionalId;
    // A fresh Run is not necessarily a Home send: an edit or separate Hook
    // writer can also allocate one without owning anything in that composer.
    const draft = provisionalId && options.fromHome
      ? claimPlannerDraft(landingComposerDraftsRef.current, targetRepo, landing,
          options.opening ? session.runDrafts.forRun(provisionalId, targetRepo) : undefined) : undefined;
    const message: ChatMessage = {
      ...editedMessage, id: editedMessage?.id || `msg-${options.requestId ?? Date.now()}`,
      parentId: isContinuing ? sessionEntries.at(-1)?.id ?? null : null,
      role: "user", text: options.displayText ?? targetGoal, images: options.images,
      files: options.files?.length ? options.files.map(({ name, size, type }) => ({ name, size, type })) : editedMessage?.files,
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
          content: options.displayText ?? targetGoal, images: message.images, timestamp: Date.now(), animateAppear: !editedMessage }],
        plannerThinking: "", plannerThinkingActive: false, plannerText: "" }));
    }
    // An edit receipt closes only its own editor, even if a newer draft
    // was opened while waiting for the durable Planner branch.
    if (!editedMessage) handleCancelEditMessage();
    setError("");

    let confirmedRun: string | undefined;
    const restoreCommittedGraph = async () => {
      const id = confirmedRun ?? revisionId;
      if (!id || snapshots.isDeleted(id)) return;
      try {
        const since = snapshots.capture();
        const durable = await snapshotForRun(id);
        if (current()) {
          snapshots.selectRead(durable, since, candidate => snapshotBelongsToWorkspace(candidate, targetRepo));
        }
      } catch { /* Keep the original planning error visible. */ }
    };
    const completion = run(async () => {
      let reportedFailure = false;
      let failureSummary: PlanningSummary | undefined;
      try {
        if (!current() || !authorized()) {
          binding?.reject();
          draft?.restore(options.rawText ?? stripManagedAttachmentMentions(targetGoal));
          return false;
        }
        const since = snapshots.capture();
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
            confirmedRun = runId;
            // Direct can receive only a terminal receipt after a lost stream.
            // A graph submission still waits for its own live attempt.
            admission.confirm(runId);
            bindTiming(runId);
            if (provisionalId) options.images?.forEach(image => indexOriginalImagePath(image, runId));
            options.onRunStarted?.();
            if (!continuePlanningId && (!isContinuing || !editedMessage)) noteRunMessage(runId, targetRepo, isContinuing);
            if (provisionalId) replaceProvisionalRunId(provisionalId, runId, targetGoal, repository || targetRepo);
          },
          attemptAdmitted(runId, id) {
            admission.confirm(runId, id);
            if (current() && !admission.stopping()) snapshots.push(runId);
            bindFollowUp(id);
          },
          started(runId, foreground) {
            if (provisionalId) return;
            recordRunToWorkspace(runId, targetRepo, truncateRunLabel(state.originalGoal || targetGoal), effectiveMode);
            if (!foreground) return;
            setPlannerStream(previous => ({ ...previous, runId }));
            setSessionEntries(previous => {
              const updated = previous.map(entry => !entry.runId ? { ...entry, runId } : entry);
              messagesByRunRef.current.set(runId, updated);
              return updated;
            });
          },
          complete(snapshot, foreground, id) {
            if (!snapshots.connected(since)) return;
            bindFollowUp(id);
            if (!foreground) {
              if (!provisionalId) recordRunToWorkspace(snapshot.runId, snapshot.config?.repository || targetRepo, undefined, effectiveMode);
              snapshots.commit(snapshot, { view: "background", since });
              return;
            }
            // Admission has already promoted a provisional view to its durable id.
            const latest = publishRunReceipt(snapshot, { runId: snapshot.runId, generation: planningGeneration }, { since }).current();
            if (!waitingForPlannerStop()) setIsPlanning(false);
            if (latest) setRouteType(deduceRouteType(latest));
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
        const snapshot = await planning.planGoalStream(request, event => {
          if (snapshots.connected(since)) onEvent(event);
        }, signal, admission.detached);
        if (waitingForPlannerStop()) await admission.settleStop();
        if (signal.aborted || !current() || !snapshots.connected(since) || snapshots.isDeleted(snapshot.runId)) return;
        rememberMode(snapshot.runId, effectiveMode);
        setPlannerStream(previous => ({ ...previous, runId: snapshot.runId, items: closeThinkingItems(previous.items),
          stage: "completed", startedAt: undefined }));
      } catch (cause) {
        const error = cause as { message?: string; name?: string; summary?: PlanningSummary; planningId?: string } | null;
        // Settle the workspace claim independently of visible error handling.
        const disposition = planningFailureDisposition(cause, !!confirmedRun);
        if (disposition === "rejected") {
          binding?.reject();
          draft?.restore(options.rawText ?? stripManagedAttachmentMentions(targetGoal));
        }
        if (disposition === "unknown") draft?.uncertain();
        if (!current()) return;
        const detail = sessionProblem(cause) ?? String(error?.message || cause);
        const errorMessage = draft && disposition === "unknown"
          ? t("送达状态未知，请检查对话后再重试：{0}", detail) : detail;
        void restoreCommittedGraph();
        if (error?.name === "AbortError") {
          setPlannerStream(stopPlannerStream);
          return disposition !== "rejected";
        }
        setError(errorMessage);
        if (provisionalId && !confirmedRun) failureSummary = error?.summary ?? {
          planningId: "", roles: {}, totalPlanningDuration: 0, modelDuration: 0, status: "failed", error: errorMessage,
          createdAt: Date.now(), repository: targetRepo, planType: effectiveMode, goal: targetGoal, runId: "",
        };
        if (!reportedFailure) void planningRecovery.finish(scope, error?.summary, error?.planningId);
        setPlannerStream(previous => appendPlannerError(previous, errorMessage, true));
        return disposition !== "rejected";
      } finally {
        binding?.finish(!!confirmedRun);
        admission.finish();
        draft?.release();
        endLocalWork(scope);
        if (provisionalId && !confirmedRun) {
          removeProvisionalRunId(provisionalId, failureSummary);
          if (current()) setGoal(targetGoal);
        }
        if (current()) setIsPlanning(false);
      }
    });
    return { accepted: true, completion };
  };

  const previous = plannerContinuation(state);
  const source = captureDecision(state, visit);
  const continuePlanner = () => {
    if (!previous) return false;
    return startPlanGoal({ goal: previous.goal ?? (state.originalGoal || goal), options: {}, source,
      target: { kind: "continue", runId: state.runId, planningId: previous.planningId } }).accepted;
  };
  const handlePlanGoal = async (input: string, options?: PlannerStartOptions) => {
    const scope = home?.scope;
    if (!scope || scope.repository !== config.repository || scope.mode !== planMode) {
      setError(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
      return false;
    }
    const ref = await scope.ready();
    if (!scope.current(ref) || visit !== foregroundGeneration.current) return false;
    const opening = options?.opening;
    if (opening) {
      if (!ownsOpening(ref, opening)) return false;
      // Remember the held call even when local preflight refuses before
      // draft claim. Only an explicit retry may offer it a second time.
      scope.hold(ref, opening);
    }
    return startPlanGoal({ goal: input, options: { ...options, fromHome: true },
      target: { kind: "new", mode: planMode, workbench: ref } }).completion;
  };
  return { startPlanGoal, handlePlanGoal, continuePlanner };
}
