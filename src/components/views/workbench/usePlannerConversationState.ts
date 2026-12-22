import { useContext, useMemo, useState, type MutableRefObject } from "react";
import { ConversationBranches } from "../../ConversationBranches";
import type { ChatMessage, PlanRouteType, PlanningSummary, Snapshot } from "../../../types";
import { deduceRouteType } from "../../../services/executionRoute";
import type { PlannerStreamState } from "../../../services/plannerStream";
import { settleInterruptedItems } from "../../../services/transcriptSettle";
import { plannerBranch, plannerHistoryIds, plannerInputActive, plannerLogEnd, reviewPlanningIds } from "../../../lib/plannerHistory";
import { planningTranscript } from "../../../services/planningTranscript";
import {
  plannerConversationMessages,
  plannerHistoryMessageSources,
  projectPlannerFollowUps,
  recordedPlannerTurns,
  skipsFirstPersistedTurn,
  withoutLiveFirstTurn,
} from "../../../services/plannerUserTurns";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { livePlannerSteerId } from "../../../services/plannerText";
import { resolvePlannerQueue } from "../../../services/planningRecovery";
import { plannerRowKey, plannerSteerRows } from "../../../services/plannerSteers";
import { mergePlannerTurns, plannerTurnSummaries } from "../../../services/sessionMetrics";

interface UsePlannerConversationStateParams {
  state: Snapshot;
  deliveries: ExecutionEventIndex["planner"];
  routeType: PlanRouteType;
  isPlanning: boolean;
  plannerStream: PlannerStreamState;
  streamingPlanner?: boolean;
  recoveredPlanning?: PlanningSummary | null;
  failedPlanning?: PlanningSummary | null;
  transcriptRunId: string;
  provisionalRunIdRef: MutableRefObject<string | null>;
  effectiveMessages: readonly ChatMessage[];
  revertedPlannerSteerIds: ReadonlySet<string>;
}

export function usePlannerConversationState({
  state,
  deliveries,
  routeType,
  isPlanning,
  plannerStream,
  streamingPlanner = plannerStream.stage === "planning",
  recoveredPlanning,
  failedPlanning,
  transcriptRunId,
  provisionalRunIdRef,
  effectiveMessages,
  revertedPlannerSteerIds,
}: UsePlannerConversationStateParams) {
  const branch = useMemo(() => plannerBranch(state), [state.events, state.plannerHistory]);
  const origin = useContext(ConversationBranches);
  const inherited = origin?.runId === state.runId ? origin.inherited : undefined;
  const transferLog = useMemo(() => {
    if (routeType !== "graph" || !inherited?.execution_id || inherited.planner_history_bytes === undefined ||
        !plannerInputActive(branch, inherited)) return;
    return { id: inherited.execution_id, node: "planner", status: "completed",
      completedAt: null, outputBytes: inherited.planner_history_bytes };
  }, [routeType, inherited, branch]);
  // null is a live but unaddressable queue, not permission to start a turn.
  const plannerQueue = isPlanning && routeType !== "serial" ? resolvePlannerQueue(state, {
    stream: streamingPlanner ? plannerStream : undefined, recovered: recoveredPlanning, branch,
  }) ?? null : undefined;
  const livePlanningId = plannerQueue?.planningId;
  const followingLog = plannerStream.runId === state.runId ? plannerStream.recoveringPlanningId : undefined;
  const recovery = isPlanning && (streamingPlanner ? followingLog : livePlanningId);
  const recoveredPlanningId = recovery && plannerLogEnd(branch, recovery) === undefined ? recovery : undefined;
  // A settled stream can outlive its log. An edit retires that stream too;
  // never bring it back while the newly bounded history is becoming ready.
  const settledOwner = (plannerStream.stage === "completed"
    ? plannerStream.representedPlanningIds?.at(-1) : failedPlanning?.planningId) || state.planning?.planningId || state.planningId;
  const streamOwner = isPlanning ? (streamingPlanner ? plannerStream.planningId ?? followingLog : livePlanningId) : settledOwner;
  const retiredStream = !!streamOwner && plannerLogEnd(branch, streamOwner) !== undefined;
  const backgroundReview = plannerStream.stage !== "planning" && state.events.some(event =>
    event.type === "planner_review_started" && event.planning?.planningId === state.planningId);
  const showLivePlanner = Boolean(!retiredStream && !backgroundReview && !recoveredPlanningId && (isPlanning ||
    ((plannerStream.runId === state.runId || (provisionalRunIdRef.current && (plannerStream.runId === provisionalRunIdRef.current || state.runId === provisionalRunIdRef.current))) && plannerStream.items?.length > 0)));
  // The terminal receipt may identify a turn before the snapshot refresh
  // succeeds. Keep replaying that log until the Run catches up.
  const receiptPlanningId = plannerStream.stage === "error" ? followingLog : undefined;
  const savedPlannerId = recoveredPlanningId || (failedPlanning
    ? (failedPlanning.roles?.planner ? failedPlanning.planningId : undefined)
    : (routeType === "graph" ? receiptPlanningId ?? state.planningId : undefined));
  // Keep the session's first start aligned with the accumulated `time took`:
  // Planner follow-ups resume one Pi session instead of starting a new clock.
  const plannerTurnHistory = useMemo(() => mergePlannerTurns(
    plannerTurnSummaries(state.events), [failedPlanning, state.planning]),
    [state.events, failedPlanning, state.planning]);
  // The panel also carries the planner's working indicator, so it must exist
  // for the whole live-planning window, before the summary reaches a snapshot.
  const showPlannerDetails = routeType !== "serial";
  // A failed turn's durable log can be missing or truncated: a provider may
  // reject the turn before Pi writes anything, while the live stream already
  // holds the user turn, its partial output and the error. Keep those rows
  // visible until the next turn or a reload retires the stream, and replay the
  // earlier turns without this one so the failed turn is not rendered twice.
  const interruptedLivePlanningId = !retiredStream && !followingLog && !isPlanning && (plannerStream.stage === "error" || plannerStream.stage === "stopped")
    ? settledOwner : undefined;
  // A run owns one Planner conversation, although each planning attempt has
  // its own durable output log. Replay every recorded turn after a reload —
  // including aborted revision turns — excluding turns still live-streaming.
  const savedPlannerIds = useMemo(() => plannerHistoryIds({
    branch,
    events: state.events,
    savedPlannerId,
    planning: isPlanning && !retiredStream,
    live: showLivePlanner,
    continuation: plannerStream.isContinuation,
    backgroundReview,
    recoveredPlanningId,
    routeType,
    representedIds: plannerStream.representedPlanningIds,
  }).filter(id => id !== interruptedLivePlanningId), [branch, routeType, isPlanning, retiredStream, backgroundReview, recoveredPlanningId, state.events, savedPlannerId, showLivePlanner, plannerStream.isContinuation, plannerStream.representedPlanningIds, interruptedLivePlanningId]);
  const plannerActivityRunning = (isPlanning && !retiredStream) || !!recoveredPlanningId;
  const transcript = useMemo(() => planningTranscript(transcriptRunId, savedPlannerIds, {
    branch, deliveries, livePlanningId: livePlanningId ?? recoveredPlanningId,
  }), [transcriptRunId, savedPlannerIds, branch, deliveries, livePlanningId, recoveredPlanningId]);
  const plannerReceipts = transcript.receipts;
  // A post-task review continues this Planner conversation as a new section:
  // the saved replay separates its durable output from the graph's turns.
  const reviewPlannerIds = useMemo(() => reviewPlanningIds(state.events, branch), [state.events, branch]);
  const savedPlannerKey = transcript.key;
  const [readySavedPlannerKey, setReadySavedPlannerKey] = useState("");
  const [readySavedPlannerViewKey, setReadySavedPlannerViewKey] = useState("");
  const [savedPlannerRecord, setSavedPlannerRecord] = useState({ key: "", text: "", hasLatestOutput: false });
  const activeSavedPlannerOutput = useMemo(() => savedPlannerRecord.key === savedPlannerKey ? savedPlannerRecord.text
    : transcript.cachedOutput(), [savedPlannerRecord, savedPlannerKey, transcript]);
  const plannerMessages = useMemo(() => plannerConversationMessages(effectiveMessages)
    .filter(message => !message.plannerSteerId || !message.runId || message.runId === state.runId), [effectiveMessages, state.runId]);
  // Local messages can outlive this mount, while history initially loads only
  // the newest pages. Keep a known follow-up with its own revision rather than
  // appending it after newer replies until the older page is fetched.
  const plannerMessageSources = useMemo(() => {
    // A replacement owns the prompt even if a later summary rewrote it.
    const turns = branch.edits.length ? plannerTurnHistory.map(turn => {
      const attempt = branch.attempts.get(turn.planningId);
      return attempt?.replacementIndex !== undefined ? { ...turn, goal: attempt.goal } : turn;
    }) : plannerTurnHistory;
    return plannerHistoryMessageSources(plannerMessages, turns,
      [...savedPlannerIds, ...branch.removedPlanningIds], reviewPlannerIds);
  }, [plannerMessages, plannerTurnHistory, savedPlannerIds, branch, reviewPlannerIds]);
  const recorded = useMemo(() => recordedPlannerTurns(activeSavedPlannerOutput, plannerReceipts),
    [activeSavedPlannerOutput, plannerReceipts]);
  const livePlannerItems = useMemo(() => {
    const items = plannerStream.items ?? [];
    // The first turn is always rendered above the transcript. A continuation
    // seeds the live stream with that same edited message, so keep the
    // canonical bubble instead of rendering it twice.
    const attachments = new Map(plannerMessages.filter(message => message.plannerSteerId &&
      message.plannerAttemptId === plannerStream.planningId).map(message => [message.plannerSteerId, message]));
    const opening = plannerMessages[0];
    return withoutLiveFirstTurn(items, opening?.plannerSteerId ? undefined : opening?.id).map(item => {
      const message = attachments.get(livePlannerSteerId(item));
      return message ? { ...item, images: message.images ?? item.images, files: message.files } : item;
    });
  }, [plannerStream.items, plannerStream.planningId, plannerMessages]);
  // Stale live rows outlive a dropped stream. Once this browser no longer owns
  // a live turn, an unterminated call can only have been interrupted; never
  // leave its spinner running forever while saved history is still loading.
  const displayedLivePlannerItems = useMemo(() => plannerActivityRunning
    ? livePlannerItems : settleInterruptedItems(livePlannerItems),
    [plannerActivityRunning, livePlannerItems]);
  // A partial page, an inline steer or the first prompt after a Direct
  // transfer cannot stand in for the opening rendered above the history.
  const first = recorded[0];
  const skipFirstPersistedTurn = !transferLog && !!first?.opening && first.source === savedPlannerIds[0] &&
    skipsFirstPersistedTurn([first.text], plannerMessages[0]?.text);
  const effectiveRouteType = useMemo(() => {
    if (routeType !== "undecided") return routeType;
    return deduceRouteType(state);
  }, [routeType, state.planType, state.graph, state.events, state.planning]);

  const savedPlannerReady = savedPlannerIds.length > 0 && readySavedPlannerKey === savedPlannerKey;
  // Appending a turn must not hide already-visible history while its first
  // page loads. Readiness of the new turn still gates the live-to-saved handoff.
  const extendsReadyPlannerHistory = !!readySavedPlannerKey && savedPlannerKey.startsWith(`${readySavedPlannerKey}:`);
  const useSavedPlanner = Boolean(savedPlannerIds.length > 0 &&
    (!showLivePlanner || savedPlannerReady || extendsReadyPlannerHistory || Boolean(plannerStream.isContinuation)));
  // A failure (or a stop) leaves the live rows as the only complete record of
  // the turn, so the durable replay must not replace them until the next turn.
  // A failed history read can make the retry UI ready while the only
  // available reply is still the partial stream from before disconnection.
  const awaitingReceiptLog = !!receiptPlanningId && savedPlannerIds.at(-1) === receiptPlanningId &&
    (savedPlannerRecord.key !== savedPlannerKey || !savedPlannerRecord.hasLatestOutput);
  const renderLivePlanner = showLivePlanner &&
    (isPlanning || Boolean(interruptedLivePlanningId) || !savedPlannerReady || awaitingReceiptLog);
  // A saved transcript only replaces optimistic user turns while it actually
  // renders user rows; hiding a message the transcript suppresses would lose it.
  const savedPlannerShowsUserTurns = !plannerActivityRunning || backgroundReview || !!recoveredPlanningId
    || Boolean(plannerStream.isContinuation);
  const { followUps, fallbacks: plannerSourceFallbacks } = useMemo(() => projectPlannerFollowUps(
    plannerMessages, plannerMessageSources, recorded, {
      branch, replay: useSavedPlanner && savedPlannerShowsUserTurns, skipFirst: skipFirstPersistedTurn,
      live: renderLivePlanner ? livePlannerItems : undefined,
    }), [plannerMessages, plannerMessageSources, recorded, branch, useSavedPlanner, savedPlannerShowsUserTurns,
      skipFirstPersistedTurn, renderLivePlanner, livePlannerItems]);
  const visiblePlannerSteerIds = useMemo(() => {
    const ids = new Set<string>();
    if (renderLivePlanner) for (const item of livePlannerItems) {
      const id = livePlannerSteerId(item);
      if (id) ids.add(plannerRowKey(plannerStream.planningId, id));
    }
    if (useSavedPlanner && savedPlannerShowsUserTurns) for (const { steerId, source } of recorded) {
      if (steerId && source) ids.add(plannerRowKey(source, steerId));
    }
    return ids;
  }, [renderLivePlanner, livePlannerItems, plannerStream.planningId, useSavedPlanner, savedPlannerShowsUserTurns, recorded]);
  const settledPlanningId = state.planning?.planningId || state.planningId;
  const pendingPlannerSteers = useMemo(() => plannerSteerRows(state.events, plannerMessages, {
    planning: plannerActivityRunning, activePlanningId: livePlanningId, visibleIds: visiblePlannerSteerIds,
    branch, deliveries, settledPlanningId, revertedIds: revertedPlannerSteerIds,
  }), [branch, deliveries, state.events, plannerMessages, plannerActivityRunning, livePlanningId, settledPlanningId, visiblePlannerSteerIds, revertedPlannerSteerIds]);
  // A new user turn or any live Planner token makes the committed result cards
  // stale for the moment. Hide them until this turn settles, including while a
  // detached stream is recovered from durable output.
  const hidePlannerResultCards = isPlanning || !!recoveredPlanningId ||
    plannerStream.stage === "planning" || plannerStream.plannerThinkingActive ||
    Boolean(plannerStream.compacting);

  return {
    transferLog,
    showLivePlanner,
    plannerTurnHistory,
    showPlannerDetails,
    plannerTranscript: transcript,
    plannerQueue,
    reviewPlannerIds,
    readySavedPlannerKey,
    setReadySavedPlannerKey,
    readySavedPlannerViewKey,
    setReadySavedPlannerViewKey,
    setSavedPlannerRecord,
    plannerMessages,
    plannerFollowUps: routeType === "serial" ? [] : followUps,
    plannerSourceFallbacks,
    livePlannerItems,
    plannerActivityRunning,
    displayedLivePlannerItems,
    skipFirstPersistedTurn,
    effectiveRouteType,
    extendsReadyPlannerHistory,
    useSavedPlanner,
    renderLivePlanner,
    savedPlannerShowsUserTurns,
    pendingPlannerSteers,
    hidePlannerResultCards,
  };
}
