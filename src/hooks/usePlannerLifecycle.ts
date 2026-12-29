import { useState } from "react";
import { t } from "../i18n";
import { canDispatchFrom, captureDecision, currentObservation } from "../lib/runCapabilities";
import { emptySnapshot, type ChatMessage, type Config, type PlanMode, type PlanningSummary, type Snapshot } from "../types";
import type { ConversationSession } from "../features/conversation/useConversationSession";
import { isExpiredSession, ownsOpening, sessionProblem } from "../features/conversation/application/workbenchRefs";
import type { RunContext } from "../features/conversation/application/runPublication";
import type { RunReceipts } from "../features/conversation/useRunReceipts";
import type { PlannerQueries } from "../services/runQueries";
import type { RepositoryAccess } from "./useRepositoryStatus";
import type { RunForeground } from "./useRunForeground";
import type { PlannerSession } from "../features/planner/usePlannerSession";
import { plannerPreflight } from "../features/planner/application/plannerPreflight";
import { claimPlannerDraft } from "../features/planner/application/plannerDraft";
import { openingAdmission } from "../features/planner/application/openingAdmission";
import { createPlannerEventHandler } from "../features/planner/application/plannerEvents";
import { appendPlannerError, initialPlannerStream, stopPlannerStream } from "../services/plannerStream";
import { closeThinkingItems } from "../services/thinkingTranscript";
import { deduceRouteType } from "../services/executionRoute";
import type { ProviderCatalog } from "../services/providerAuth";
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
import { plannerRequest, type PlannerLaunch, type PlannerStartOptions } from "../features/planner/application/launch";

function userMessage(goal: string, options: PlannerStartOptions, runId?: string, edited?: ChatMessage): ChatMessage {
  return {
    ...edited, id: edited?.id || `msg-${options.requestId ?? Date.now()}`,
    parentId: null, role: "user", text: options.displayText ?? goal, images: options.images,
    files: options.files?.length ? options.files.map(({ name, size, type }) => ({ name, size, type })) : edited?.files,
    timestamp: Date.now(), runId,
  };
}

function openingView(runId: string, mode: PlanMode, config: Config, goal: string, message: ChatMessage) {
  const state = { ...emptySnapshot, runId, planType: mode, config, originalGoal: goal };
  return { state, messages: [message] };
}

type OpeningView = ReturnType<typeof openingView>;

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
  onHomeSelection: () => void;
  planner: PlannerSession;
  planning: { planGoalStream: PlanGoalStream };
  getCatalog: () => ProviderCatalog | null | undefined;
  isBootstrapReady: boolean;
  envOverrides: Record<string, string>;
}

// This hook owns request lifetime and foreground effects. A detached turn can
// still confirm its identity and publish a durable snapshot, never a preview.
export function usePlannerLifecycle({
  state, foreground, session, home, onHomeSelection, planner, planning, getCatalog, isBootstrapReady, envOverrides,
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
  const [preview, setPreview] = useState<{
    scope: NonNullable<WorkbenchSession>["scope"]; visit: number; view: OpeningView;
  }>();
  // The snapshot store can publish the provisional identity one render before
  // React commits its messages. Keep the same opening row across that boundary.
  const opening = preview && preview.visit === visit &&
    (preview.scope === home?.scope || preview.view.state.runId === state.runId) ? preview.view : undefined;

  const preflight = (mode: PlanMode) => {
    const problem = mode === "graph" && compileError ? { error: compileError }
      : plannerPreflight(config, mode, envOverrides, repositoryStatus, getCatalog());
    if (!problem) return true;
    if (problem.settings) setModal("settings");
    setError(problem.error);
    return false;
  };

  const startPlanGoal = (launch: PlannerLaunch, prepared?: OpeningView) => {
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
    const targetRepo = config.repository;
    if (!preflight(effectiveMode)) return reject();

    const ref = target.kind === "new" ? target.workbench : undefined;
    const binding = ref && session.workbenchRefs.claim(targetRepo, ref);
    if (ref && !binding) return reject(t("会话已切换，请重试。"));
    if (target.kind === "new") resetPresentedCardIds();
    runNavigation.cancel();
    const scope = planningRecovery.begin(targetRepo);
    const current = () => planningGeneration === foregroundGeneration.current && planningRecovery.current(scope);
    if (completionNotificationsEnabled()) void requestBrowserNotificationPermission();
    const admission = planner.beginRun(effectiveMode, revisionId, prepared?.state.runId);
    // Direct startup Stop has an immutable execution boundary. Only a
    // Planner Stop needs to hold the stream open until its reply arrives.
    const waitingForPlannerStop = () => effectiveMode !== "serial" && !!admission.stopping();
    const provisionalId = admission.provisionalId;
    // A fresh Run is not necessarily a Home send: an edit or separate Hook
    // writer can also allocate one without owning anything in that composer.
    const draft = provisionalId && options.fromHome
      ? claimPlannerDraft(landingComposerDraftsRef.current, targetRepo, landing,
          options.opening ? session.runDrafts.forRun(provisionalId, targetRepo) : undefined) : undefined;
    const submission = openingAdmission(binding, draft, () => options.rawText ?? stripManagedAttachmentMentions(targetGoal));
    const message = prepared?.messages[0] ?? userMessage(targetGoal, options, provisionalId ?? revisionId, editedMessage);
    setIsPlanning(true);
    if (provisionalId) {
      setGoal("");
      beginLocalWork(scope, provisionalId);
      setRouteType(effectiveMode);
      setSelected("");
      recordRunToWorkspace(provisionalId, targetRepo, targetGoal, effectiveMode);
      // Only an explicit opening edit carries versions into a fresh Run.
      const initial = prepared ?? openingView(provisionalId, effectiveMode, config, targetGoal, message);
      setSessionEntries(initial.messages);
      setPlannerStream({ ...initialPlannerStream, runId: provisionalId,
        stage: effectiveMode === "graph" ? "planning" : "idle", startedAt: Date.now() });
      snapshots.updateView(initial.state);
    } else {
      message.parentId = sessionEntries.at(-1)?.id ?? null;
      message.animateAppear = !editedMessage;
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
        if (!current() || !authorized()) return false;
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
            if (provisionalId) {
              replaceProvisionalRunId(provisionalId, runId, targetGoal, repository || targetRepo);
              draft?.transferred();
            }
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
        }, signal, admission.detached, submission.dispatch());
        if (waitingForPlannerStop()) await admission.settleStop();
        if (signal.aborted || !current() || !snapshots.connected(since) || snapshots.isDeleted(snapshot.runId)) return;
        rememberMode(snapshot.runId, effectiveMode);
        setPlannerStream(previous => ({ ...previous, runId: snapshot.runId, items: closeThinkingItems(previous.items),
          stage: "completed", startedAt: undefined }));
      } catch (cause) {
        const error = cause as { message?: string; name?: string; summary?: PlanningSummary; planningId?: string } | null;
        const disposition = submission.fail(cause);
        if (!current()) return;
        void restoreCommittedGraph();
        if (error?.name === "AbortError") {
          setPlannerStream(stopPlannerStream);
          return disposition !== "rejected";
        }
        // A missing admission receipt cannot manufacture a failed Run or
        // an error in the transcript. Only report a view we could not open.
        if (disposition === "unknown" && !error?.summary) {
          if (!reportedFailure) void planningRecovery.finish(scope, undefined, error?.planningId);
          setPlannerStream(stopPlannerStream);
          if (provisionalId && !confirmedRun) setError(t("无法打开对话，请刷新对话列表。"));
          return true;
        }
        const errorMessage = sessionProblem(cause) ?? String(error?.message || cause);
        if (!ref || !isExpiredSession(cause)) setError(errorMessage);
        if (provisionalId && !confirmedRun) failureSummary = error?.summary ?? {
          planningId: "", roles: {}, totalPlanningDuration: 0, modelDuration: 0, status: "failed", error: errorMessage,
          createdAt: Date.now(), repository: targetRepo, planType: effectiveMode, goal: targetGoal, runId: "",
        };
        if (!reportedFailure) void planningRecovery.finish(scope, error?.summary, error?.planningId);
        setPlannerStream(previous => appendPlannerError(previous, errorMessage, true));
        return disposition !== "rejected";
      } finally {
        submission.finish();
        admission.finish();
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
    // A held plugin opening already has a binding. Remember it before any
    // refusal; only an explicit retry may offer it a second time.
    const held = options?.opening;
    const previewNeeded = !held && !home.ref;
    if (previewNeeded && !preflight(planMode)) return false;
    const selection = scope.ready();
    onHomeSelection();
    // Present the actual workbench, but do not publish a Run, claim Home's
    // draft or create an interrupt target until selection succeeds.
    let view: OpeningView | undefined;
    if (previewNeeded) {
      const id = planner.nextProvisionalId();
      const goal = input.trim();
      view = openingView(id, planMode, config, goal, userMessage(goal, options ?? {}, id));
      setPreview({ scope, visit, view });
    }
    try {
      // Home owns selection errors and their recovery actions. Do not also
      // forward the raw refusal to the composer's generic submission banner.
      const ref = await selection.catch(() => undefined);
      if (!ref || !scope.current(ref) || visit !== foregroundGeneration.current) return false;
      if (held) {
        if (!ownsOpening(ref, held)) return false;
        scope.hold(ref, held);
      }
      return startPlanGoal({ goal: input, options: { ...options, fromHome: true },
        target: { kind: "new", mode: planMode, workbench: ref } }, view).completion;
    } finally {
      if (view) setPreview(current => current?.view === view ? undefined : current);
    }
  };
  return { startPlanGoal, handlePlanGoal, continuePlanner, opening };
}
