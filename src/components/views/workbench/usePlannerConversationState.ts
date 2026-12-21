import { useMemo, useState, type MutableRefObject } from "react";
import type { ChatMessage, PlanRouteType, PlanningSummary, Snapshot, TranscriptItem } from "../../../types";
import { deduceRouteType } from "../../../services/executionRoute";
import type { PlannerStreamState } from "../../../services/plannerStream";
import { settleInterruptedItems } from "../../../services/transcriptSettle";
import { activePlannerOutput, plannerOutputStartsAtActiveGoal } from "../../../lib/plannerOutput";
import { plannerBranch, plannerHistoryIds, reviewPlanningIds } from "../../../lib/plannerHistory";
import { cachedPlanningOutput } from "../../../services/transcriptCache";
import {
  firstPlannerUserIsSteer,
  plannerHistoryMessageSources,
  plannerUserTurnKey,
  plannerUserTurns,
  skipsFirstPersistedTurn,
  withoutLiveFirstTurn,
} from "../../../services/plannerUserTurns";
import { legacyPlannerReceipts } from "../../../services/plannerText";
import { plannerSteerRows, planningOutputSteerIds } from "../../../services/plannerSteers";
import { mergePlannerTurns, plannerTurnSummaries } from "../../../services/sessionMetrics";

interface UsePlannerConversationStateParams {
  state: Snapshot;
  routeType: PlanRouteType;
  isPlanning: boolean;
  plannerStream: PlannerStreamState;
  recoveredPlanningId?: string;
  failedPlanning?: PlanningSummary | null;
  transcriptRunId: string;
  provisionalRunIdRef: MutableRefObject<string | null>;
  effectiveMessages: readonly ChatMessage[];
  revertedPlannerSteerIds: ReadonlySet<string>;
}

const STEER_ID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function usePlannerConversationState({
  state,
  routeType,
  isPlanning,
  plannerStream,
  recoveredPlanningId: restoredPlanningId,
  failedPlanning,
  transcriptRunId,
  provisionalRunIdRef,
  effectiveMessages,
  revertedPlannerSteerIds,
}: UsePlannerConversationStateParams) {
  const transferLog = useMemo(() => {
    if (routeType !== "graph") return;
    const branch = state.events.find(event => event.type === "conversation_branched");
    if (!branch?.execution_id || branch.planner_history_bytes === undefined) return;
    return { id: branch.execution_id, node: "planner", status: "completed",
      completedAt: null, outputBytes: branch.planner_history_bytes };
  }, [routeType, state.events]);
  const followingLog = plannerStream.runId === state.runId ? plannerStream.recoveringPlanningId : undefined;
  const recoveredPlanningId = (isPlanning && followingLog) || restoredPlanningId;
  const backgroundReview = plannerStream.stage !== "planning" && state.events.some(event =>
    event.type === "planner_review_started" && event.planning?.planningId === state.planningId);
  const showLivePlanner = Boolean(!backgroundReview && !recoveredPlanningId && (isPlanning ||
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
  const interruptedLivePlanningId = !followingLog && !isPlanning && (plannerStream.stage === "error" || plannerStream.stage === "stopped")
    ? (failedPlanning?.planningId || state.planning?.planningId || state.planningId || "")
    : "";
  // A run owns one Planner conversation, although each planning attempt has
  // its own durable output log. Replay every recorded turn after a reload —
  // including aborted revision turns — excluding turns still live-streaming.
  const branch = useMemo(() => plannerBranch(state.events), [state.events]);
  const savedPlannerIds = useMemo(() => plannerHistoryIds({
    branch,
    events: state.events,
    savedPlannerId,
    planning: isPlanning,
    live: Boolean(showLivePlanner),
    continuation: plannerStream.isContinuation,
    backgroundReview,
    recoveredPlanningId,
    routeType,
    representedIds: plannerStream.representedPlanningIds,
  }).filter(id => id !== interruptedLivePlanningId), [branch, routeType, isPlanning, backgroundReview, recoveredPlanningId, state.events, savedPlannerId, showLivePlanner, plannerStream.isContinuation, plannerStream.representedPlanningIds, interruptedLivePlanningId]);
  const plannerReceipts = useMemo(() => legacyPlannerReceipts(state.events), [state.events]);
  const plannerEdits = branch.edits;
  // A post-task review continues this Planner conversation as a new section:
  // the saved replay separates its durable output from the graph's turns.
  const reviewPlannerIds = useMemo(() => reviewPlanningIds(state.events), [state.events]);
  const savedPlannerKey = savedPlannerIds.join(":");
  const [readySavedPlannerKey, setReadySavedPlannerKey] = useState("");
  const [readySavedPlannerViewKey, setReadySavedPlannerViewKey] = useState("");
  const [savedPlannerRecord, setSavedPlannerRecord] = useState({ key: "", text: "", hasLatestOutput: false });
  const savedPlannerOutput = savedPlannerRecord.key === savedPlannerKey ? savedPlannerRecord.text
    : cachedPlanningOutput(transcriptRunId, savedPlannerIds);
  const plannerMessages = useMemo(() => effectiveMessages.filter((msg) => !msg.node || msg.node === "planner"), [effectiveMessages]);
  // Local messages can outlive this mount, while history initially loads only
  // the newest pages. Keep a known follow-up with its own revision rather than
  // appending it after newer replies until the older page is fetched.
  const plannerMessageSources = useMemo(() => plannerHistoryMessageSources(
    plannerMessages, plannerTurnHistory, savedPlannerIds, reviewPlannerIds,
  ), [plannerMessages, plannerTurnHistory, savedPlannerIds, reviewPlannerIds]);
  const plannerSourceFallbacks = useMemo(() => {
    const sources = new Map<string, ChatMessage[]>();
    for (const message of plannerMessages) {
      const source = plannerMessageSources.get(message.id);
      if (source) sources.set(source, [...(sources.get(source) ?? []), message]);
    }
    return sources;
  }, [plannerMessages, plannerMessageSources]);
  const livePlannerItems = useMemo(() => {
    const items = plannerStream.items ?? [];
    // The first turn is always rendered above the transcript. A continuation
    // seeds the live stream with that same edited message, so keep the
    // canonical bubble instead of rendering it twice.
    const attachments = new Map(plannerMessages.filter(message => message.plannerSteerId).map(message => [message.id, message]));
    return withoutLiveFirstTurn(items, plannerMessages[0]?.id).map(item => {
      const message = attachments.get(item.id);
      return message ? { ...item, images: message.images ?? item.images, files: message.files } : item;
    });
  }, [plannerStream.items, plannerMessages]);
  const plannerActivityRunning = isPlanning || !!recoveredPlanningId;
  // The persisted running summary is the most recent turn. A foreground
  // Planner that has not emitted it yet must not borrow a previous turn's ID.
  const livePlanningId = plannerActivityRunning
    ? (isPlanning && followingLog) || (state.planning?.status === "running" ? state.planning.planningId : recoveredPlanningId)
    : undefined;
  // Stale live rows outlive a dropped stream. Once this browser no longer owns
  // a live turn, an unterminated call can only have been interrupted; never
  // leave its spinner running forever while saved history is still loading.
  const displayedLivePlannerItems = useMemo(() => plannerActivityRunning
    ? livePlannerItems : settleInterruptedItems(livePlannerItems),
    [plannerActivityRunning, livePlannerItems]);
  // The history is also what tells the saved replay to skip the turn already
  // rendered as the conversation header. A header-only conversation still has
  // one persisted turn, so this must not short-circuit to an empty list or the
  // replay renders the goal a second time.
  const activeSavedPlannerOutput = useMemo(
    () => activePlannerOutput(savedPlannerOutput, plannerEdits, { firstPlanningId: savedPlannerIds[0], planningIds: savedPlannerIds, receipts: plannerReceipts }),
    [savedPlannerOutput, plannerEdits, savedPlannerIds, plannerReceipts],
  );
  const persistedTurnHistory = useMemo(() => plannerUserTurns(activeSavedPlannerOutput, plannerReceipts), [activeSavedPlannerOutput, plannerReceipts]);
  // Only hide an optimistic turn when the transcript really replays that turn.
  // A partial window that starts at a steer keeps the header out of history, so
  // skipping its first row would drop the user's message instead of a duplicate.
  const firstPersistedUserIsSteer = useMemo(() => firstPlannerUserIsSteer(activeSavedPlannerOutput, plannerReceipts), [activeSavedPlannerOutput, plannerReceipts]);
  const historyStartsAtBeginning = useMemo(
    () => plannerOutputStartsAtActiveGoal(activeSavedPlannerOutput, savedPlannerIds[0], plannerEdits),
    [activeSavedPlannerOutput, savedPlannerIds, plannerEdits],
  );
  // After a transfer the first Planner prompt is always a follow-up, even
  // if its text is identical to the original Direct request.
  const skipFirstPersistedTurn = !transferLog && historyStartsAtBeginning && !firstPersistedUserIsSteer &&
    skipsFirstPersistedTurn(persistedTurnHistory, plannerMessages[0]?.text);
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
  const savedPlannerShowsUserTurns = !isPlanning || backgroundReview || !!recoveredPlanningId
    || Boolean(plannerStream.isContinuation);
  const plannerFollowUps = useMemo(() => {
    if (routeType === "serial") return [];
    const replaysUserTurns = useSavedPlanner && savedPlannerShowsUserTurns;
    // Count unmatched persisted turns by text, but consume those counts only
    // in this calculation, never in a child render that can run twice.
    const remaining = new Map<string, number>();
    if (replaysUserTurns) for (const text of skipFirstPersistedTurn ? persistedTurnHistory.slice(1) : persistedTurnHistory) {
      const key = plannerUserTurnKey(text);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    return plannerMessages.slice(1).filter(message => {
      if (message.plannerSteerId || (message.node && message.node !== "planner")) return false;
      if (replaysUserTurns && plannerMessageSources.has(message.id)) return false;
      if (renderLivePlanner && plannerStream.items?.some((item: TranscriptItem) =>
        item.role === "user" && item.id === message.id)) return false;
      const text = plannerUserTurnKey(message.text);
      const count = remaining.get(text) ?? 0;
      if (!count) return true;
      remaining.set(text, count - 1);
      return false;
    });
  }, [routeType, useSavedPlanner, savedPlannerShowsUserTurns, persistedTurnHistory, skipFirstPersistedTurn,
    plannerMessages, plannerMessageSources, renderLivePlanner, plannerStream.items]);
  const savedPlannerSteerIds = useMemo(() => planningOutputSteerIds(activeSavedPlannerOutput, plannerReceipts), [activeSavedPlannerOutput, plannerReceipts]);
  const visiblePlannerSteerIds = useMemo(() => {
    const ids = new Set<string>();
    if (renderLivePlanner) for (const item of livePlannerItems) {
      if (item.role !== "user" || !item.id.startsWith("msg-")) continue;
      const steerId = item.id.slice(4);
      if (STEER_ID_FORMAT.test(steerId)) ids.add(steerId);
    }
    if (useSavedPlanner && savedPlannerShowsUserTurns) for (const id of savedPlannerSteerIds) ids.add(id);
    return ids;
  }, [renderLivePlanner, livePlannerItems, useSavedPlanner, savedPlannerShowsUserTurns, savedPlannerSteerIds]);
  const pendingPlannerSteers = useMemo(() => plannerSteerRows(state.events, plannerMessages, {
    planning: plannerActivityRunning, activePlanningId: livePlanningId, visibleIds: visiblePlannerSteerIds,
    branch, revertedIds: revertedPlannerSteerIds,
  }), [branch, state.events, plannerMessages, plannerActivityRunning, livePlanningId, visiblePlannerSteerIds, revertedPlannerSteerIds]);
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
    savedPlannerIds,
    plannerEdits,
    plannerReceipts,
    reviewPlannerIds,
    savedPlannerKey,
    readySavedPlannerKey,
    setReadySavedPlannerKey,
    readySavedPlannerViewKey,
    setReadySavedPlannerViewKey,
    setSavedPlannerRecord,
    plannerMessages,
    plannerFollowUps,
    plannerSourceFallbacks,
    livePlannerItems,
    plannerActivityRunning,
    livePlanningId,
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
