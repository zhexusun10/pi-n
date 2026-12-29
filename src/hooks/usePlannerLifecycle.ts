import { beginOpening, type OpeningView } from "../features/conversation/application/openingLifecycle";
import { planningFailureDisposition } from "../services/planningErrors";
import { t } from "../i18n";
import { canDispatchFrom, captureDecision, currentObservation, sameVisit } from "../lib/runCapabilities";
import { type ChatMessage, type PlanMode, type PlanningSummary, type Snapshot } from "../types";
import type { ConversationSession } from "../features/conversation/useConversationSession";
import { isExpiredSession, sessionProblem } from "../features/conversation/application/workbenchRefs";
import type { RunContext } from "../features/conversation/application/runPublication";
import type { RunReceipts } from "../features/conversation/useRunReceipts";
import type { PlannerQueries } from "../services/runQueries";
import type { RunForeground } from "./useRunForeground";
import type { PlannerSession } from "../features/planner/usePlannerSession";
import { createPlannerEventHandler } from "../features/planner/application/plannerEvents";
import { appendPlannerError, initialPlannerStream, stopPlannerStream } from "../services/plannerStream";
import { closeThinkingItems } from "../services/thinkingTranscript";
import { deduceRouteType } from "../services/executionRoute";
import type { PlanGoalStream } from "../services/planningStream";
import { dispatchTiming } from "../services/turnTiming";
import { truncateRunLabel } from "../utils/attachmentPath";
import { snapshotBelongsToWorkspace } from "../services/workspaceConversations";
import { plannerContinuation } from "../services/planningRecovery";
import { ownsForegroundRun } from "../features/conversation/application/foreground";
import { plannerRequest, type PlannerLaunch } from "../features/planner/application/launch";

export interface PlannerLifecycleOptions extends RunContext {
  state: Snapshot;
  preflight: (mode: PlanMode) => boolean;
  foreground: Pick<RunForeground, "run" | "setError" | "foregroundGeneration" | "runNavigation">;
  publishRunReceipt: RunReceipts["publishRunReceipt"];
  snapshotForRun: PlannerQueries["snapshotForRun"];
  session: ConversationSession;
  planner: PlannerSession;
  planning: { planGoalStream: PlanGoalStream };
  isBootstrapReady: boolean;
}

// This hook owns request lifetime and foreground effects. A detached turn can
// still confirm its identity and publish a durable snapshot, never a preview.
export function usePlannerLifecycle({
  state, foreground, session, planner, planning, preflight, isBootstrapReady,
  config, snapshots, index, publishRunReceipt, snapshotForRun,
}: PlannerLifecycleOptions) {
  const { foregroundGeneration, setError, run, runNavigation } = foreground;
  const { goal, active, starts, setGoal, setRouteType, setSelected } = session.workbench;
  const { isPlanning, planningRecovery, liveWorkRef, setPlannerStream, queuePlannerStream, setIsPlanning } = planner;
  const {
    effectiveMessages, sessionEntries, messagesByRunRef, setSessionEntries, removeProvisionalRunId,
  } = session;
  const { recordRunToWorkspace, noteRunMessage, rememberMode } = index;

  const visit = foregroundGeneration.current;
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
      const ownsTarget = target.kind === "replacement" || target.kind === "continue" ? sameVisit : canDispatchFrom;
      if (!ownsTarget(launch.source, view, visit) || !currentObservation(view, snapshots.latest(view.runId)) ||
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
    const liveRevision = isContinuing && state.approved && active;
    const targetRepo = config.repository;
    if (!preflight(effectiveMode)) return reject();

    const ref = target.kind === "new" ? target.workbench : undefined;
    const opening = beginOpening({ config, session, index, snapshots, starts,
      setSelected, setGoal, setRouteType }, effectiveMode, targetGoal, options, planningFailureDisposition,
      ref, prepared, editedMessage, revisionId);
    if (!opening.admission) return reject(opening.error);
    runNavigation.cancel();
    const scope = planningRecovery.begin(targetRepo);
    const current = () => planningGeneration === foregroundGeneration.current && planningRecovery.current(scope);
    const { admission, provisionalId, submission, message } = opening;
    const waitingForPlannerStop = () => !!admission.stopping();
    setIsPlanning(true);
    if (provisionalId) {
      setPlannerStream({ ...initialPlannerStream, runId: provisionalId, stage: "planning", startedAt: Date.now() });
    } else {
      message.parentId = sessionEntries.at(-1)?.id ?? null;
      message.animateAppear = !editedMessage;
      if (!editedMessage && !continuePlanningId) setSessionEntries(previous => [...(previous.length ? previous : effectiveMessages), message]);
      setPlannerStream(previous => ({ ...previous, runId: revisionId || previous.runId, stage: "planning", isContinuation: true,
        planningId: undefined, recoveringPlanningId: undefined,
        plannerMessageStart: continuePlanningId ? 0 : 1, startedAt: Date.now(),
        items: continuePlanningId ? [] : [{ id: message.id, type: "text", role: "user",
          content: options.displayText ?? targetGoal, images: message.images, timestamp: Date.now(), animateAppear: !editedMessage }],
        plannerThinking: "", plannerThinkingActive: false, plannerText: "" }));
    }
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
          // A local preview has no capabilities. Recheck the committed
          // observation as well, even before the next React render.
          canPreview: () => !liveRevision && !(revisionId && state.approved &&
            (liveWorkRef.current || snapshots.latest(revisionId)?.capabilities?.active)),
          preview: snapshots.updateView, setRoute: setRouteType, updateStream: setPlannerStream, queueStream: queuePlannerStream,
          confirm(runId, repository) {
            confirmedRun = runId;
            opening.promote(runId, repository);
            if (provisionalId && snapshots.getView().runId === runId && planner.stream.getSnapshot().runId === provisionalId) {
              setPlannerStream(previous => ({ ...previous, runId }));
            }
            bindTiming(runId);
            if (!continuePlanningId && (!isContinuing || !editedMessage)) noteRunMessage(runId, targetRepo, isContinuing);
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
        const bindTiming = dispatchTiming('planner', sentAt);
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
        opening.finish();
        if (provisionalId && !confirmedRun) {
          const visible = snapshots.getView().runId === provisionalId;
          const summary = failureSummary;
          removeProvisionalRunId(provisionalId, summary ? previous => ({
            ...previous, runId: "", planningId: "", planType: "graph", planning: summary, phase: "planning_failed",
          }) : undefined);
          if (visible && planner.stream.getSnapshot().runId === provisionalId) setPlannerStream(initialPlannerStream);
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
  return { startPlanGoal, continuePlanner };
}
