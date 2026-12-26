import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { Snapshot, Execution, ChatMessage } from "../../../types";
import type { PlannerStreamState } from "../../../services/plannerStream";
import { ConversationReader } from "../../../services/conversationReader";
import { captureViewScrollState, type ViewScrollState } from "../../../services/conversationScroll";
import { useConversationPaneReflow } from "./useConversationPaneReflow";
import { useConversationGestures } from "./useConversationGestures";
import { useConversationLayout } from "./useConversationLayout";
import { useConversationReveal, type RevealOptions } from "./useConversationReveal";
import { useCardsTransition } from "./useCardsTransition";
import { useRecordExpansion } from "./useRecordExpansion";

interface ConversationViewportOptions extends RevealOptions {
  state: Snapshot;
  conversationViewKey: string;
  currentRunKey: string;
  selected: string;
  isUnrunNode: boolean;
  isPlanning: boolean;
  failureNoticeKey: string;
  hidePlannerResultCards: boolean;
  plannerStream: Pick<PlannerStreamState, "plannerText" | "plannerThinking" | "items">;
  effectiveMessages: readonly ChatMessage[];
  execution?: Execution;
  showExecutionOverview: boolean;
  cardsCollapsed: boolean;
  layout: Pick<Parameters<typeof useConversationPaneReflow>[0], "showRightPane" | "isResizing" | "reduceMotion">;
}

function capturePlannerPosition(el: HTMLElement, reading: boolean) {
  const saved = captureViewScrollState(el, reading);
  if (!saved.isUserScrolledUp) return saved;
  const viewport = el.getBoundingClientRect();
  let partial: ViewScrollState["anchor"];
  for (const row of el.querySelectorAll<HTMLElement>(".planning-activity [data-transcript-id]")) {
    const id = row.dataset.transcriptId;
    if (!id) continue;
    const bounds = row.getBoundingClientRect();
    if (bounds.top >= viewport.bottom) break;
    const top = bounds.top - viewport.top;
    if (top >= -4) {
      saved.anchor = { id, top };
      return saved;
    }
    if (bounds.bottom > viewport.top) partial ??= { id, top };
  }
  if (partial) saved.anchor = partial;
  return saved;
}

/** Planner history survives visits to a node or form, including measured row
 * heights. A node always starts at its latest output. Every visit gets new
 * gesture, reveal, loading and observer ownership, even on A → B → A. */
function useConversationReader(key: string, node: boolean, unrun: boolean) {
  const positions = useRef(new Map<string, ViewScrollState>());
  const plannerRowHeightsRef = useRef(new Map<string, number>());
  const active = useRef<{ key: string; generation: number; node: boolean; reader: ConversationReader } | null>(null);
  const visit = useMemo(() => {
    const previous = active.current;
    const el = previous?.reader.scrollRef.current;
    if (previous && !previous.node && previous.key && el) {
      // Capture before React replaces the outgoing rows.
      positions.current.set(previous.key, capturePlannerPosition(el, previous.reader.reading.current));
    }
    const saved = positions.current.get(key);
    const reader = new ConversationReader(saved, () => {
      if (positions.current.get(key) === saved) positions.current.delete(key);
    });
    return { key, generation: (previous?.generation ?? -1) + 1, node, reader, saved };
  }, [key]);
  const { reader } = visit;
  reader.unrun = unrun;
  useLayoutEffect(() => {
    active.current = visit;
    return () => reader.dispose();
  }, [visit, reader]);
  const updatePlannerRestoredScroll = useCallback((top: number | null) => {
    const saved = visit.saved;
    // A virtual row can restore from a child layout effect before the parent
    // commits. A replaced map entry still fences a late callback for this key.
    if (!saved?.isUserScrolledUp || positions.current.get(key) !== saved) return;
    if (top !== null) saved.scrollTop = top;
    delete saved.anchor;
  }, [key, visit]);
  return {
    reader, generation: visit.generation, saved: positions.current.get(key),
    planner: { conversationScrollStateRef: positions, plannerRowHeightsRef, updatePlannerRestoredScroll },
  };
}

export function useConversationViewport(options: ConversationViewportOptions) {
  const { state, conversationViewKey, currentRunKey, selected, isUnrunNode, isPlanning, failureNoticeKey,
    hidePlannerResultCards, plannerStream, effectiveMessages, execution, showExecutionOverview, cardsCollapsed, layout } = options;
  const { reader, generation, saved, planner } = useConversationReader(conversationViewKey, !!selected, isUnrunNode);
  const live = useRef({ key: currentRunKey, active: isPlanning });
  if (live.current.key !== currentRunKey) live.current = { key: currentRunKey, active: isPlanning };
  else if (isPlanning) live.current.active = true;

  useConversationGestures(reader);
  const { collapsedAttemptIds, openedAttemptIds, handleExpandableContentChange, handleToggleAttempt, isAttemptExpanded } =
    useRecordExpansion({ selected, runId: state.runId, reader });
  const failureNoticeRef = useConversationLayout(reader, failureNoticeKey, hidePlannerResultCards);
  // A settled transcript, a new message or a streaming Planner can grow
  // outside the virtualized rows. Share the reader's pin with ResizeObserver.
  useLayoutEffect(() => {
    reader.pinBottom();
  }, [reader, effectiveMessages, plannerStream.plannerText, plannerStream.items, plannerStream.plannerThinking,
    isPlanning, isUnrunNode, execution?.id, execution?.status, execution?.outputBytes, execution?.output,
    state.publication?.status, state.phase, showExecutionOverview]);
  const { conversationPaneRef, captureInstantPaneAnchor } = useConversationPaneReflow({
    ...layout, conversationViewKey, scrollLifecycle: reader.lifecycle, chatScrollRef: reader.scrollRef,
    isFollowingLayout: reader.followsLayout, recordPosition: reader.recordPosition,
  });
  const reveal = useConversationReveal(reader, saved, conversationViewKey, generation,
    layout.reduceMotion, collapsedAttemptIds, options);
  const cards = useCardsTransition(reader, cardsCollapsed, layout.reduceMotion);

  return {
    loadingExecutionIds: reveal.loadingExecutionIds, prepareSubmissionFollow: reader.prepareSubmissionFollow,
    conversationPaneRef, captureInstantPaneAnchor, wasLivePlanning: live.current.active,
    toggleCardsCollapsed: cards.toggleCardsCollapsed,
    conversation: {
      ...reveal.conversation, chatScrollRef: reader.scrollRef, handleChatScroll: reader.onScroll,
      isUserScrolledUpRef: reader.reading, handleExpandableContentChange, beginWorkspaceDetailsScroll: reader.beginDetails,
      effectiveCardsCollapsed: cards.effectiveCardsCollapsed, cardsTransition: cards.cardsTransition,
      scrollBottomBtnRef: reader.buttonRef, scrollToBottom: reader.scrollToBottom,
    },
    node: { ...reveal.node, collapsedAttemptIds, openedAttemptIds, isAttemptExpanded, handleToggleAttempt },
    main: { ...reveal.main, ...planner, failureNoticeRef },
  };
}
