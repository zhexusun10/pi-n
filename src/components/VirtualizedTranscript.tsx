import { t } from "../i18n";
import React, { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from "react";
import { rowOffsets, rowAt, visibleRows, visibleTranscriptRows, activitySummaryAnchor, matchActivitySummary, stabilizeActivitySummaryIds, type ActivitySummaryAnchor } from "../services/transcriptLayout";
import { type ChatMessage, type FileAttachment, type ImageAttachment, TranscriptItem } from "../types";
import { plannerUserTurnKey } from "../services/plannerUserTurns";
import { distanceFromBottom, type TranscriptRestoreAnchor } from "../services/conversationScroll";
import type { ThinkingTagState } from "../services/thinkingTranscript";
import { isTranscriptPinned, notifyTranscriptFinalOutput, observeScrollGestures, transcriptScrollParent } from "../services/transcriptScroll";
import { parsePrependedTranscriptChunk, parseTranscriptChunkLines, type ParseTranscriptChunkState, type TranscriptParseOptions } from "../services/transcriptParser";
import { freshSegmentState, splitPlanningSegments, type PlanningSegment, type SegmentParseState } from "../services/planningSegments";
import type { NoticeTrackerState } from "../services/transcriptNotices";
import { finishTranscriptParseCacheLease, invalidateTranscriptParseCache, leaseTranscriptParseCache, readTranscriptParse, writeTranscriptParse } from "../services/transcriptParseCache";
import { settleInterruptedItems } from "../services/transcriptSettle";
import { lastMessagePartIndex } from "../services/transcriptUpdates";
import { Terminal } from "lucide-react";
import { shareJson } from "../services/structuralSharing";
import { VirtualizedList } from "./VirtualizedList";
import { TranscriptRow, type EditTranscriptUser } from "./TranscriptRow";
import { CodeModeViews } from "./ToolCallCard";
import { TranscriptStreamOrder } from "./TranscriptStreamOrder";
import type { CardsTransitionPhase } from "./ActivitySummaryRow";
import { markCardsPresented } from "../services/cardAnimations";
import { TranscriptCatchUp } from "../hooks/useTranscriptCatchUp";
import { useTranscriptCardExpansion } from "../hooks/useTranscriptCardExpansion";
import { TRANSCRIPT_VIEWPORT_BUFFER } from "../services/transcriptPaging";
import { observeElementResize } from "../services/sharedResizeObserver";
import type { InlineSteerAttachment, LiveSteerMarker } from "../lib/pendingSteers";
import {
  applyHydratedCardPatches,
  collectHydrationRanges,
  EAGER_SUMMARY_HYDRATION_MAX_BYTES,
  hydrationKeyForItem,
  itemHydrationRanges,
  totalHydrationRangeBytes,
  type HydratedCardPatch,
} from "../services/cardHydration";

const hot = (import.meta as ImportMeta & { hot?: { dispose(callback: () => void): void } }).hot;
hot?.dispose(() => invalidateTranscriptParseCache());

interface VirtualizedTranscriptProps {
  output: string;
  /** Run-prefixed owner of validated log bytes; never used as authority for content. */
  parseCacheKey?: string;
  /** Execution attempt owning tool calls in this transcript. */
  executionId?: string;
  /** Absolute cursor of the first loaded byte (it can start inside a JSONL record). */
  startOffset?: number;
  className?: string;
  emptyText?: string;
  /** Keep empty transcript spacing until the execution reader catches up. */
  awaitingOutput?: boolean;
  onUserResize?: (expanded?: boolean, card?: HTMLElement) => void;
  // Historical conversations stay in document flow, windowed against the shared
  // workbench viewport (including the transcript's offset below other content).
  inline?: boolean;
  // Execution transcripts grow with their parent conversation instead of reserving a viewport.
  compact?: boolean;
  showUserTurns?: boolean;
  skipFirstUser?: boolean;
  skipLeadingUserTurn?: boolean;
  /** When set, only these normalized user texts render as transcript rows.
   * Execution transcripts use it for steers without duplicating owned turns. */
  userTurnTexts?: readonly string[];
  /** Authoritative request IDs for steers rendered inline even if rewritten. */
  userTurnRequestIds?: readonly string[];
  /** The source execution is terminal: unterminated live markers display as interrupted, not running. */
  settled?: boolean;
  /** In a composed Planning transcript only this revision is still live. Older
   * revisions' unterminated rows stay interrupted even while a new turn runs. */
  liveSource?: string;
  /** Conversation order, including revisions whose first page is not loaded yet. */
  sourceOrder?: readonly string[];
  /** Composed sources that start a new section, such as a post-task Planner
   * review. A divider row precedes such a source once it has earlier content. */
  dividerSources?: ReadonlySet<string>;
  /** Cached prompts assigned to their durable planning revision. */
  sourceUserFallbacks?: ReadonlyMap<string, readonly ChatMessage[]>;
  /** Measurements retained while the Planner view is temporarily unmounted. */
  rowHeights?: Map<string, number>;
  restoreAnchor?: TranscriptRestoreAnchor;
  onRestoreScroll?: (scrollTop: number | null) => void;
  onDeferredReveal?: () => void;
  onEditUser?: EditTranscriptUser;
  /** Called when the user reaches the top of a shared history scroller. */
  onReachTop?: () => void;
  /** Reports whether the parsed stream sits inside a compaction (a
   * compaction_start seen without its matching compaction_end), so
   * conversation chrome can swap its working label for a compacting one. */
  onCompactingChange?: (compacting: boolean) => void;
  /** Reports the user turns actually present in the transcript, and whether the
   * loaded window starts at the transcript's first byte. Steer bubbles outside
   * the transcript stay visible until their inline copy is parsed. */
  onInlineUserTurnsChange?: (
    texts: string[],
    complete: boolean,
    turns: { text: string; offset?: number; requestId?: string }[],
    end?: number,
    start?: number,
    steerOffsets?: Readonly<Record<string, number>>,
    steerOffsetsAuthoritative?: boolean,
  ) => void;
  outputEndOffset?: number;
  steerOffsets?: Readonly<Record<string, number>>;
  steerOffsetsAuthoritative?: boolean;
  liveSteers?: readonly LiveSteerMarker[];
  inlineSteerAttachments?: readonly InlineSteerAttachment[];
  /** Collapse thinking/tool/error cards into inline Codex-style summary rows. */
  cardsCollapsed?: boolean;
  cardsTransition?: CardsTransitionPhase;
  /** Override whether Pi 1.6.1 cache/diagnostic notices & compaction costs render. */
  showNotices?: boolean;
  /** Called when a user expands an individual summary row so compact mode can
   * upgrade on demand to load full tool results and thinking bodies when the
   * backend does not provide per-record raw byte ranges. */
  onExpandSummary?: () => void;
  /** Hydrated card payloads keyed by `hydrationKeyForItem(item)`. */
  hydratedCards?: ReadonlyMap<string, HydratedCardPatch>;
  /** Keys currently awaiting targeted range hydration. */
  hydratingKeys?: ReadonlySet<string>;
  /** Targeted on-demand hydration for one or more omitted cards. */
  onHydrateItems?: (items: readonly TranscriptItem[]) => void;
  /** Skip entrance animations for already-running cards in the initial loaded
   * window when entering an ongoing execution; later live chunks still animate. */
  suppressInitialAppear?: boolean;
}

function MeasuredRow({ id, measure, children }: { id: string; measure: (id: string, height: number) => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    const update = () => measure(id, element.getBoundingClientRect().height);
    update();
    return observeElementResize(element, update);
  }, [id, measure]);
  return <div ref={ref} data-transcript-id={id} style={{ display: "flow-root" }}>{children}</div>;
}

// A standalone transcript may itself own the scroll range.
const getScrollParent = (node: HTMLElement | null) => transcriptScrollParent(node, true);
const TRANSCRIPT_BOTTOM_THRESHOLD = 20;

/** Record forward arrivals without turning historical reads into live rows. */
function annotateTranscriptItems(
  items: TranscriptItem[], previousItems: TranscriptItem[],
  mode: "live" | "prepend" | "fresh", allowAppear: boolean, inline: boolean,
  suppressInitialAppear = false,
): TranscriptItem[] {
  const previousIds = mode === "live" ? new Set(previousItems.map(item => item.id)) : null;
  return items.map((item, index) => {
    // Completed rows are shared with the previous parse. Keep them memoizable.
    if (previousIds && previousItems[index] === item) return item;
    const isNewInLiveChunk = previousIds !== null && !previousIds.has(item.id);
    if ((item.type === "thinking" || item.type === "tool_call" || item.type === "compaction" || item.type === "notice") && item.animateAppear === undefined) {
      const shouldAnimate = allowAppear && (inline || suppressInitialAppear ? isNewInLiveChunk : (item.status === "running" || isNewInLiveChunk));
      item = { ...item, animateAppear: shouldAnimate };
    }
    if (item.role === "user" && item.animateAppear === undefined) {
      item = { ...item, animateAppear: allowAppear && previousItems.length > 0 && isNewInLiveChunk };
    }
    if (item.type !== "thinking") return item;
    // A single live read can include both thinking_start and thinking_end.
    // Fetching another page of an old conversation isn't such a read.
    const defaultExpanded = allowAppear && isNewInLiveChunk;
    return item.defaultExpanded === defaultExpanded ? item : { ...item, defaultExpanded };
  });
}

function cloneSegmentTail(items: TranscriptItem[]): TranscriptItem[] {
  return items.map((item, index) => index === items.length - 1 ||
    (item.type === "tool_call" && item.status === "running") ? { ...item } : item);
}

// Execution logs don't attach a running status to text deltas. Keep just the
// open message's tail in preview mode until message_end advances the boundary,
// even if the typewriter catches up between two network chunks.
function openTextId(items: TranscriptItem[], messageStart: number): string | undefined {
  const last = items[lastMessagePartIndex(items, messageStart)];
  if (last?.type === "text" && last.role === "assistant" && !last.reply && !last.rawOutput && !last.finalResponseCopy) {
    return last.id;
  }
}

/** Detect output arriving in a forward read, including a delta and message_end
 * in the same chunk. Historical mounts and prepends must not reclaim follow. */
function hasNewAssistantText(previous: TranscriptItem[], current: TranscriptItem[]): boolean {
  const before = new Map(previous.map(item => [item.id, item.content]));
  return current.some(item => item.type === "text" && item.role === "assistant" && !item.rawOutput &&
    Boolean(item.content) && item.content !== before.get(item.id));
}

export const VirtualizedTranscript: React.FC<VirtualizedTranscriptProps> = React.memo(({
  output,
  parseCacheKey,
  executionId,
  startOffset = 0,
  className = "",
  emptyText = t("工作区就绪，等待节点指令输出…"),
  awaitingOutput = false,
  onUserResize,
  inline = false,
  compact = false,
  showUserTurns = false,
  skipFirstUser = false,
  skipLeadingUserTurn = false,
  userTurnTexts,
  userTurnRequestIds,
  settled = false,
  liveSource,
  sourceOrder,
  dividerSources,
  sourceUserFallbacks,
  rowHeights,
  restoreAnchor,
  onRestoreScroll,
  onDeferredReveal,
  onEditUser,
  onReachTop,
  onCompactingChange,
  onInlineUserTurnsChange,
  outputEndOffset,
  steerOffsets,
  steerOffsetsAuthoritative,
  liveSteers,
  inlineSteerAttachments,
  cardsCollapsed = false,
  cardsTransition = "idle",
  showNotices,
  onExpandSummary,
  hydratedCards,
  hydratingKeys,
  onHydrateItems,
  suppressInitialAppear = false,
}) => {
  const [editingUser, setEditingUser] = useState<string | null>(null);
  const [userDraft, setUserDraft] = useState("");
  // Catch-up pages append to a cached window just like live output. Record
  // their provenance now, even for cards that virtualize into view later.
  const catchingUp = React.useContext(TranscriptCatchUp);
  const allowAppear = !settled && !catchingUp;
  const animateNotices = showNotices === undefined && cardsTransition !== "idle";
  const effectiveShowNotices = showNotices ?? (!cardsCollapsed || animateNotices);
  const containerRef = useRef<HTMLDivElement>(null);
  const expandedRows = useRef(new Map<string, boolean>());
  const expandedSummaryMetaRef = useRef(new Map<string, ActivitySummaryAnchor>());
  const previousSummariesRef = useRef<TranscriptItem[]>([]);
  const attemptedHydrationRangesRef = useRef(new Map<string, string>());
  const itemsSnapshotRef = useRef<TranscriptItem[]>([]);
  const isUserScrolledUpRef = useRef(false);
  const suppressAutoFollowRef = useRef(false);
  const resumeAutoFollowFrameRef = useRef<number | null>(null);
  const collapseFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Incremental parse state
  const lastProcessedPosRef = useRef<number>(0);
  const itemsRef = useRef<TranscriptItem[]>([]);
  const pendingToolsRef = useRef<Map<string, TranscriptItem>>(new Map());
  const sourceRef = useRef("output");
  const byteOffsetRef = useRef(startOffset);
  const leadingFragmentRef = useRef(startOffset > 0);
  const inputStartRef = useRef(startOffset);
  const userTurnTextsKey = JSON.stringify(userTurnTexts ?? null);
  const userTurnRequestIdsKey = JSON.stringify(userTurnRequestIds ?? null);
  // Divider placement is part of the parse identity: a newly known review turn
  // must rebuild the composed rows even when every loaded segment is unchanged.
  const dividerKey = dividerSources?.size ? `:${[...dividerSources].sort().join("\u0000")}` : "";
  const parseOptionsRef = useRef(`${showUserTurns}:${skipFirstUser}:${skipLeadingUserTurn}:${userTurnTextsKey}:${userTurnRequestIdsKey}:${executionId ?? ""}${dividerKey}`);
  const settledRef = useRef(settled);
  const liveSourceRef = useRef(liveSource);
  const sharedViewport = inline || compact;
  const thinkingTagsRef = useRef<ThinkingTagState>({ inTagThinking: false });
  const seenFirstUserRef = useRef(false);
  const userMessageStartsRef = useRef(new Set<string>());
  const pendingUserStartRef = useRef(false);
  const assistantStartIndexRef = useRef(0);
  const settleBoundaryRef = useRef<ParseTranscriptChunkState["settleBoundary"]>(undefined);
  const leadingToolIdsRef = useRef<ParseTranscriptChunkState["leadingToolIds"]>(undefined);
  const inFinalResponseRef = useRef<boolean>(false);
  const finalResponseSuppressedRef = useRef<boolean>(false);
  const lastRawOutputRef = useRef("");
  const itemsVersionRef = useRef(0);
  const liveTextVersionRef = useRef(0);
  // Per-revision parse cache for composed planning transcripts: paging re-parses
  // only the revision whose window changed instead of the whole composition.
  const segmentStatesRef = useRef(new Map<string, SegmentParseState>());
  const segmentStartsRef = useRef(new Map<string, number>());
  const segmentedRef = useRef(false);
  // Auto-compaction visibility: parse state survives incremental chunks and
  // re-parses; reporting is deferred to an effect so a parent never setState
  // during this component's render.
  const compactingRef = useRef(false);
  const noticeTrackerRef = useRef<NoticeTrackerState>({});
  const lastSegmentSourceRef = useRef("");
  const reportedCompactingRef = useRef<boolean | null>(null);
  const onCompactingChangeRef = useRef(onCompactingChange);
  const onInlineUserTurnsChangeRef = useRef(onInlineUserTurnsChange);

  // Height cache for virtualization
  const itemHeightsRef = useRef<Map<string, number>>(new Map());
  const [, setScrollTop] = useState(0);
  const [heightVersion, setHeightVersion] = useState(0);
  const [expansionVersion, setExpansionVersion] = useState(0);
  const prevOffsetsRef = useRef<number[]>([0]);

  // Schedule a single heightVersion bump per microtask batch.
  // Microtasks fire before the browser paints (unlike RAF which fires
  // after paint), so the re-render with corrected offsets happens in
  // the same frame as the DOM measurements, eliminating flicker.
  const heightFlushScheduledRef = useRef(false);

  const measure = useCallback((id: string, height: number) => {
    if (sharedViewport || height <= 0 || itemHeightsRef.current.get(id) === height) return;
    itemHeightsRef.current.set(id, height);
    if (!heightFlushScheduledRef.current) {
      heightFlushScheduledRef.current = true;
      queueMicrotask(() => {
        heightFlushScheduledRef.current = false;
        setHeightVersion(value => value + 1);
      });
    }
  }, [sharedViewport]);
  const [containerHeight, setContainerHeight] = useState(600);

  const parseAvailableOutput = useCallback((rawOutput: string): boolean => {
    if (!rawOutput) {
      if (lastProcessedPosRef.current > 0 || itemsRef.current.length > 0 || segmentStatesRef.current.size > 0) {
        lastProcessedPosRef.current = 0;
        itemsRef.current = [];
        pendingToolsRef.current.clear();
        thinkingTagsRef.current = { inTagThinking: false };
        seenFirstUserRef.current = false;
        userMessageStartsRef.current.clear();
        pendingUserStartRef.current = false;
        assistantStartIndexRef.current = 0;
        settleBoundaryRef.current = undefined;
        leadingToolIdsRef.current = undefined;
        inFinalResponseRef.current = false;
        finalResponseSuppressedRef.current = false;
        lastRawOutputRef.current = "";
        segmentStatesRef.current.clear();
        segmentStartsRef.current.clear();
        segmentedRef.current = false;
        compactingRef.current = false;
        lastSegmentSourceRef.current = "";
        return true;
      }
      return false;
    }

    const parseOptions = `${showUserTurns}:${skipFirstUser}:${skipLeadingUserTurn}:${userTurnTextsKey}:${userTurnRequestIdsKey}:${executionId ?? ""}${dividerKey}`;
    // Steady-state renders hand back the identical string; skip all scanning.
    // A changed live revision still rebuilds the composed rows from cached
    // segment states so older turns can settle without re-reading their JSONL.
    if (rawOutput === lastRawOutputRef.current && parseOptions === parseOptionsRef.current &&
      startOffset === inputStartRef.current && settled === settledRef.current &&
      liveSource === liveSourceRef.current) return false;
    const previousLiveSource = liveSourceRef.current;
    settledRef.current = settled;
    liveSourceRef.current = liveSource;

    const segments = splitPlanningSegments(rawOutput);
    if (segments) {
      segmentedRef.current = true;
      const states = segmentStatesRef.current;
      // A parse-option change (for example the header turn becoming skippable
      // once the first window reaches byte zero) must re-parse even when a
      // segment's text is unchanged; otherwise its cached rows keep the user
      // turn the new options would have dropped.
      if (parseOptions !== parseOptionsRef.current) states.clear();
      const live = new Set(segments.map(segment => segment.source));
      for (const source of states.keys()) if (!live.has(source)) states.delete(source);
      let changed = false;
      const combined: TranscriptItem[] = [];
      const starts = new Map<string, number>();
      let hasContent = false;
      // A review turn is its own section of the conversation. The divider is
      // emitted between segments rather than parsed into the review's rows, so
      // paging inside that turn can never duplicate or misplace it.
      const pushSegment = (segment: PlanningSegment, rows: TranscriptItem[]) => {
        if (rows.length && hasContent && dividerSources?.has(segment.source)) {
          combined.push({ id: `divider_${segment.source}`, type: "divider", role: "assistant", timestamp: 0 });
        }
        starts.set(segment.source, combined.length);
        combined.push(...rows);
        if (rows.length) hasContent = true;
      };
      // A composed transcript is durable history. Once the caller is live, a
      // segment that is not named by the live revision has already ended; an
      // as-yet-unknown live revision (undefined) leaves every segment settled
      // because the live transcript is rendered separately.
      const segmentItems = (state: SegmentParseState) =>
        settled || liveSource === undefined || state.source !== liveSource
          ? settleInterruptedItems(state.items) : state.items;
      const parseFresh = (segment: PlanningSegment, segmentOptions: TranscriptParseOptions) => {
        const cached = readTranscriptParse(parseCacheKey, segment.source, segment.text, segment.startOffset, segmentOptions);
        const state = freshSegmentState(segment);
        states.set(segment.source, state);
        if (cached) {
          Object.assign(state, cached.state);
          state.parsedChars = cached.parsedChars;
          state.items = annotateTranscriptItems(cached.items, [], "fresh", allowAppear, inline, suppressInitialAppear);
          state.pendingTools = new Map(state.items.filter(item => item.type === "tool_call" && item.status === "running" && item.toolCallId)
            .map(item => [item.toolCallId!, item]));
          changed = true;
          return state;
        }
        const lastNewline = segment.text.lastIndexOf("\n");
        if (lastNewline !== -1) {
          const lines = segment.text.slice(0, lastNewline).split("\n");
          const parsed = parseTranscriptChunkLines(lines, [], state.pendingTools, state, segmentOptions);
          state.byteOffset = parsed.endByteOffset;
          state.parsedChars = lastNewline + 1;
          state.items = annotateTranscriptItems(parsed.currentItems, [], "fresh", allowAppear, inline, suppressInitialAppear);
        }
        changed = true;
        return state;
      };
      segments.forEach((segment, index) => {
        const segmentOptions: TranscriptParseOptions = {
          showUserTurns,
          // Only the first revision can hold the goal turn the conversation
          // already renders, and only when its window reaches byte zero.
          skipFirstUser: showUserTurns && skipFirstUser && index === 0 && segment.startOffset === 0,
          userTurnTexts,
          executionId,
        };
        const state = states.get(segment.source);
        const unchanged = !!state && segment.startOffset === state.startOffset && segment.text === state.text;
        const prependable = !!state && state.text.length > 0 && segment.text.length > state.text.length &&
          segment.text.endsWith(state.text);
        const appendable = !!state && state.text.length > 0 && segment.text.length > state.text.length &&
          segment.startOffset === state.startOffset && segment.text.startsWith(state.text);
        if (!state || (!unchanged && !prependable && !appendable)) {
          // Fresh revision, or a window we cannot relate to the cache: re-parse.
          const fresh = parseFresh(segment, segmentOptions);
          const forward = lastRawOutputRef.current.length > 0 && rawOutput.startsWith(lastRawOutputRef.current);
          if (forward && (segment.source === liveSource || segment.source === previousLiveSource) &&
              hasNewAssistantText(state?.items ?? [], fresh.items)) liveTextVersionRef.current += 1;
          pushSegment(segment, segmentItems(fresh));
          return;
        }
        if (unchanged) {
          // Unchanged revision: reuse the cached items verbatim.
        } else if (prependable) {
          // Older bytes were prepended to this revision. Parse only the new
          // front, extending through the junction line so chunks hold whole
          // lines; absolute byte offsets keep every row id stable.
          const prependedLength = segment.text.length - state.text.length;
          const prependedRaw = segment.text.slice(0, prependedLength);
          let chunkToProcess = prependedRaw;
          if (!prependedRaw.endsWith("\n")) {
            const firstNewline = state.text.indexOf("\n");
            if (firstNewline !== -1) chunkToProcess += state.text.slice(0, firstNewline + 1);
          }
          const lastNewline = chunkToProcess.lastIndexOf("\n");
          if (lastNewline === -1) {
            const fresh = parseFresh(segment, segmentOptions);
            pushSegment(segment, segmentItems(fresh));
            return;
          }
          const previousItems = state.items;
          const lines = chunkToProcess.slice(0, lastNewline).split("\n");
          const items = parsePrependedTranscriptChunk(lines, segment.startOffset, previousItems, state.pendingTools, state, segmentOptions);
          const merged = annotateTranscriptItems(items, previousItems,
            "prepend", allowAppear, inline, suppressInitialAppear);
          state.items = shareJson(previousItems, merged);
          // The prepended bytes end exactly where the old window began, so the
          // old parse cursor stays valid after shifting by the prepend length.
          state.parsedChars = prependedLength + state.parsedChars;
          state.startOffset = segment.startOffset;
          state.text = segment.text;
          changed = true;
        } else {
          // Live growth at the tail: continue the revision's own parse state.
          const chunkText = segment.text.slice(state.parsedChars);
          const lastNewline = chunkText.lastIndexOf("\n");
          if (lastNewline !== -1) {
            const chunk = chunkText.slice(0, lastNewline + 1);
            const lines = chunk.slice(0, -1).split("\n");
            const previousItems = state.items;
            const parsed = parseTranscriptChunkLines(lines, cloneSegmentTail(previousItems),
              state.pendingTools, state, segmentOptions);
            state.byteOffset = parsed.endByteOffset;
            state.parsedChars += chunk.length;
            state.items = annotateTranscriptItems(parsed.currentItems, previousItems, "live",
              allowAppear && state.source === liveSource, inline, suppressInitialAppear);
            if ((state.source === liveSource || state.source === previousLiveSource) &&
                hasNewAssistantText(previousItems, state.items)) liveTextVersionRef.current += 1;
            changed = true;
          }
          state.startOffset = segment.startOffset;
          state.text = segment.text;
        }
        pushSegment(segment, segmentItems(state));
      });
      const previousCombined = itemsRef.current;
      const shared = shareJson(previousCombined, combined);
      segmentStartsRef.current = starts;
      itemsRef.current = shared;
      lastRawOutputRef.current = rawOutput;
      parseOptionsRef.current = parseOptions;
      inputStartRef.current = startOffset;
      // Compaction is per-session and each planning revision owns a session, so
      // only the newest revision can be compacting right now.
      lastSegmentSourceRef.current = segments.at(-1)?.source ?? "";
      return changed || shared !== previousCombined;
    }
    if (segmentedRef.current) {
      // A non-composed output cannot reuse per-revision state.
      segmentStatesRef.current.clear();
      segmentStartsRef.current.clear();
      segmentedRef.current = false;
      compactingRef.current = false;
      lastSegmentSourceRef.current = "";
    }

    const isPrepend = parseOptions === parseOptionsRef.current &&
      itemsRef.current.length > 0 &&
      lastRawOutputRef.current.length > 0 &&
      startOffset < inputStartRef.current &&
      rawOutput.length > lastRawOutputRef.current.length &&
      rawOutput.endsWith(lastRawOutputRef.current);

    if (isPrepend) {
      const prependedLength = rawOutput.length - lastRawOutputRef.current.length;
      const prependedRaw = rawOutput.slice(0, prependedLength);
      let chunkToProcess = prependedRaw;
      if (!prependedRaw.endsWith("\n")) {
        const firstNewlineInPrevious = rawOutput.indexOf("\n", prependedLength);
        if (firstNewlineInPrevious !== -1) {
          chunkToProcess = rawOutput.slice(0, firstNewlineInPrevious + 1);
        } else {
          chunkToProcess = rawOutput;
        }
      }

      const lines = chunkToProcess.slice(0, -1).split("\n");
      const previousItems = itemsRef.current;
      const tailState = {
        source: sourceRef.current,
        assistantStartIndex: assistantStartIndexRef.current,
        settleBoundary: settleBoundaryRef.current, leadingToolIds: leadingToolIdsRef.current,
      };
      let currentItems = parsePrependedTranscriptChunk(
        lines, startOffset, previousItems, pendingToolsRef.current, tailState,
        { showUserTurns, skipFirstUser: skipFirstUser && startOffset === 0, skipLeadingUserTurn: skipLeadingUserTurn && startOffset === 0, userTurnTexts, userTurnRequestIds, executionId },
      );

      currentItems = annotateTranscriptItems(currentItems, previousItems, "prepend", false, inline);
      itemsRef.current = shareJson(previousItems, currentItems);
      inputStartRef.current = startOffset;
      lastRawOutputRef.current = rawOutput;
      lastProcessedPosRef.current = prependedLength + lastProcessedPosRef.current;
      assistantStartIndexRef.current = tailState.assistantStartIndex;
      settleBoundaryRef.current = tailState.settleBoundary;
      leadingToolIdsRef.current = tailState.leadingToolIds;
      return itemsRef.current !== previousItems;
    }

    if (parseOptions !== parseOptionsRef.current || startOffset !== inputStartRef.current || rawOutput.length < lastProcessedPosRef.current ||
      (lastRawOutputRef.current.length > 0 && !rawOutput.startsWith(lastRawOutputRef.current))) {
      lastProcessedPosRef.current = 0;
      itemsRef.current = [];
      pendingToolsRef.current.clear();
      thinkingTagsRef.current = { inTagThinking: false };
      seenFirstUserRef.current = false;
      userMessageStartsRef.current.clear();
      pendingUserStartRef.current = false;
      assistantStartIndexRef.current = 0;
      settleBoundaryRef.current = undefined;
      leadingToolIdsRef.current = undefined;
      inFinalResponseRef.current = false;
      finalResponseSuppressedRef.current = false;
      lastRawOutputRef.current = "";
      compactingRef.current = false;
      noticeTrackerRef.current = {};
    }

    if (lastProcessedPosRef.current === 0) {
      inputStartRef.current = startOffset;
      parseOptionsRef.current = parseOptions;
      byteOffsetRef.current = startOffset;
      sourceRef.current = "output";
      leadingFragmentRef.current = startOffset > 0;
      const cached = readTranscriptParse(parseCacheKey, "output", rawOutput, startOffset, { showUserTurns, skipFirstUser, skipLeadingUserTurn, userTurnTexts, userTurnRequestIds, executionId });
      if (cached) {
        const state = cached.state;
        lastProcessedPosRef.current = cached.parsedChars;
        sourceRef.current = state.source;
        byteOffsetRef.current = state.byteOffset;
        leadingFragmentRef.current = state.leadingFragment;
        thinkingTagsRef.current = { inTagThinking: state.inTagThinking, markdownCode: state.markdownCode };
        inFinalResponseRef.current = state.inFinalResponse;
        finalResponseSuppressedRef.current = state.finalResponseSuppressed;
        seenFirstUserRef.current = state.seenFirstUser;
        pendingUserStartRef.current = state.pendingUserStart;
        assistantStartIndexRef.current = state.assistantStartIndex;
        settleBoundaryRef.current = state.settleBoundary;
        leadingToolIdsRef.current = state.leadingToolIds;
        userMessageStartsRef.current = state.userMessageStarts;
        compactingRef.current = state.compacting;
        noticeTrackerRef.current = state.noticeTracker ?? {};
        itemsRef.current = annotateTranscriptItems(cached.items, [], "fresh", allowAppear, inline, suppressInitialAppear);
        lastRawOutputRef.current = rawOutput;
        return true;
      }
    }
    const unparsed = rawOutput.slice(lastProcessedPosRef.current);
    if (!unparsed) return false;

    const lastNewlineIdx = unparsed.lastIndexOf("\n");
    if (lastNewlineIdx === -1) return false;

    const isIncrementalLive = lastProcessedPosRef.current > 0;
    const chunkToProcess = unparsed.slice(0, lastNewlineIdx + 1);
    lastProcessedPosRef.current += chunkToProcess.length;

    const lines = chunkToProcess.slice(0, -1).split("\n");
    // Only the tail and unfinished tools are mutated by the parser. Completed
    // history must keep its identity so memoized rows can skip live updates.
    const previousItems = itemsRef.current;
    let currentItems = previousItems.map((item, index) => index === previousItems.length - 1 ||
      (item.type === "tool_call" && item.status === "running") ? { ...item } : item);
    const pendingTools = new Map(currentItems
      .filter(item => item.type === "tool_call" && item.status === "running" && item.toolCallId)
      .map(item => [item.toolCallId!, item]));
    pendingToolsRef.current = pendingTools;

    const forwardState: ParseTranscriptChunkState = {
      source: sourceRef.current,
      byteOffset: byteOffsetRef.current,
      leadingFragment: leadingFragmentRef.current,
      ...thinkingTagsRef.current,
      inFinalResponse: inFinalResponseRef.current,
      finalResponseSuppressed: finalResponseSuppressedRef.current,
      seenFirstUser: seenFirstUserRef.current,
      pendingUserStart: pendingUserStartRef.current,
      assistantStartIndex: assistantStartIndexRef.current,
      settleBoundary: settleBoundaryRef.current, leadingToolIds: leadingToolIdsRef.current,
      userMessageStarts: userMessageStartsRef.current,
      compacting: compactingRef.current,
      noticeTracker: noticeTrackerRef.current,
    };

    const result = parseTranscriptChunkLines(
      lines,
      currentItems,
      pendingTools,
      forwardState,
      { showUserTurns, skipFirstUser, skipLeadingUserTurn: skipLeadingUserTurn && startOffset === 0, userTurnTexts, userTurnRequestIds, executionId },
    );

    sourceRef.current = result.endSource;
    byteOffsetRef.current = result.endByteOffset;
    leadingFragmentRef.current = forwardState.leadingFragment;
    thinkingTagsRef.current = { inTagThinking: forwardState.inTagThinking, markdownCode: forwardState.markdownCode };
    inFinalResponseRef.current = forwardState.inFinalResponse;
    finalResponseSuppressedRef.current = forwardState.finalResponseSuppressed;
    seenFirstUserRef.current = forwardState.seenFirstUser;
    pendingUserStartRef.current = forwardState.pendingUserStart;
    assistantStartIndexRef.current = forwardState.assistantStartIndex;
    settleBoundaryRef.current = forwardState.settleBoundary;
    leadingToolIdsRef.current = forwardState.leadingToolIds;
    compactingRef.current = forwardState.compacting;
    noticeTrackerRef.current = forwardState.noticeTracker ?? {};

    currentItems = annotateTranscriptItems(result.currentItems, previousItems, isIncrementalLive ? "live" : "fresh",
      allowAppear, inline, suppressInitialAppear);

    if (isIncrementalLive && hasNewAssistantText(previousItems, currentItems)) liveTextVersionRef.current += 1;
    if (isIncrementalLive) {
      let changed = currentItems.length !== previousItems.length;
      const shared = currentItems.map((item, index) => {
        const prev = previousItems[index];
        if (prev === item) return prev;
        const next = prev ? shareJson(prev, item) : item;
        if (next !== prev) changed = true;
        return next;
      });
      itemsRef.current = changed ? shared : previousItems;
    } else {
      itemsRef.current = shareJson(previousItems, currentItems);
    }
    lastRawOutputRef.current = rawOutput;
    return itemsRef.current !== previousItems;
  }, [showUserTurns, skipFirstUser, skipLeadingUserTurn, userTurnTextsKey, userTurnRequestIdsKey, executionId, dividerKey, startOffset, settled, liveSource, inline, suppressInitialAppear, allowAppear, parseCacheKey]);

  const computeCompacting = (): boolean => {
    if (segmentedRef.current) {
      const state = lastSegmentSourceRef.current
        ? segmentStatesRef.current.get(lastSegmentSourceRef.current)
        : undefined;
      return !!state?.compacting;
    }
    return compactingRef.current;
  };

  useEffect(() => {
    onCompactingChangeRef.current = onCompactingChange;
    onInlineUserTurnsChangeRef.current = onInlineUserTurnsChange;
  });

  // Report after the parse commit, never during render: parents own state that
  // this callback feeds.
  useEffect(() => {
    const value = computeCompacting();
    if (reportedCompactingRef.current === value) return;
    reportedCompactingRef.current = value;
    onCompactingChangeRef.current?.(value);
  });

  // A stream this parser last reported as compacting must not outlive it.
  useEffect(() => () => {
    if (reportedCompactingRef.current === true) {
      reportedCompactingRef.current = false;
      onCompactingChangeRef.current?.(false);
    }
  }, []);

  // Parse before deriving rows. A prepend used to measure the old DOM first,
  // then replace it in a nested layout update, breaking the scroll anchor.
  if (parseAvailableOutput(output)) itemsVersionRef.current += 1;
  // Save only when leaving a mounted view, not on every append/prepend. Readers
  // own live state; only terminal executions/revisions enter this shared cache.
  const cacheOwnerRef = useRef(parseCacheKey);
  cacheOwnerRef.current = parseCacheKey;
  const saveParseRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    saveParseRef.current = () => {
      if (!parseCacheKey || lastRawOutputRef.current !== output || inputStartRef.current !== startOffset ||
        parseOptionsRef.current !== `${showUserTurns}:${skipFirstUser}:${skipLeadingUserTurn}:${userTurnTextsKey}:${userTurnRequestIdsKey}:${executionId ?? ""}${dividerKey}`) return;
      if (segmentedRef.current) {
        const first = segmentStartsRef.current.keys().next().value;
        // Chronological writes keep the newest revisions most recent in LRU.
        for (const source of segmentStartsRef.current.keys()) {
          const state = segmentStatesRef.current.get(source);
          if (!state || (!settled && (!liveSource || source === liveSource))) continue;
          writeTranscriptParse(parseCacheKey, source, { text: state.text, startOffset: state.startOffset,
            parsedChars: state.parsedChars, items: state.items, state }, {
            showUserTurns, skipFirstUser: showUserTurns && skipFirstUser && source === first && state.startOffset === 0, userTurnTexts,
            executionId,
          });
        }
      } else if (settled) {
        writeTranscriptParse(parseCacheKey, "output", { text: output, startOffset, parsedChars: lastProcessedPosRef.current,
          items: itemsRef.current, state: {
            source: sourceRef.current, byteOffset: byteOffsetRef.current, leadingFragment: leadingFragmentRef.current,
            ...thinkingTagsRef.current, inFinalResponse: inFinalResponseRef.current,
            finalResponseSuppressed: finalResponseSuppressedRef.current, seenFirstUser: seenFirstUserRef.current,
            pendingUserStart: pendingUserStartRef.current, assistantStartIndex: assistantStartIndexRef.current,
            settleBoundary: settleBoundaryRef.current, leadingToolIds: leadingToolIdsRef.current,
            userMessageStarts: userMessageStartsRef.current, compacting: compactingRef.current,
            noticeTracker: noticeTrackerRef.current,
          } }, { showUserTurns, skipFirstUser, skipLeadingUserTurn, userTurnTexts, userTurnRequestIds, executionId });
      }
    };
  });
  useLayoutEffect(() => {
    if (!parseCacheKey) return;
    const lease = leaseTranscriptParseCache(parseCacheKey);
    return () => {
      if (cacheOwnerRef.current !== parseCacheKey) { lease.release(); return; }
      finishTranscriptParseCacheLease(lease, saveParseRef.current);
    };
  }, [parseCacheKey]);
  const itemsVersion = itemsVersionRef.current;
  const liveTextVersion = liveTextVersionRef.current;
  useLayoutEffect(() => {
    if (liveTextVersion > 0) notifyTranscriptFinalOutput(containerRef.current);
  }, [liveTextVersion]);

  const parsedItems = itemsRef.current;
  const liveSegment = liveSource === undefined ? undefined : segmentStatesRef.current.get(liveSource);
  // A finished execution can still be waiting for its final page. Conversely,
  // loaded Planner history is complete if the live revision is rendered separately.
  const pendingReply = awaitingOutput || (!settled && (!segmentedRef.current || !!liveSegment));
  const streamingTextId = settled ? undefined : !segmentedRef.current
    ? openTextId(parsedItems, assistantStartIndexRef.current)
    : liveSegment && openTextId(liveSegment.items, liveSegment.assistantStartIndex);
  // A forward read can contain both the first delta and message_end, even
  // just after the execution settles. Only pace a newly appended row, never
  // the first fetch of persisted history or a remount of an existing reply.
  const liveItems = segmentedRef.current ? liveSegment?.items : parsedItems;
  const tail = liveItems?.[lastMessagePartIndex(liveItems, 0)];
  const tailId = tail?.type === "text" && tail.role === "assistant" &&
    !tail.rawOutput && !tail.finalResponseCopy && !tail.isError ? tail.id : undefined;
  // The first output of an empty live execution has no parse cursor to advance.
  const version = !output && !suppressInitialAppear ? -1 : liveTextVersion;
  const presented = useRef({ version, tailId, live: !settled });
  const revealInitialId = presented.current.live && presented.current.version !== version &&
    presented.current.tailId !== tailId ? tailId : undefined;
  useLayoutEffect(() => {
    presented.current = { version, tailId, live: !settled || (awaitingOutput && presented.current.live) };
  }, [version, tailId, settled, awaitingOutput]);
  // A local prompt whose durable revision has not loaded must not appear at
  // the end of the conversation. If that revision starts at byte zero but its
  // log omitted the user row, insert the fallback at the revision boundary,
  // without changing the byte offsets or the parser's cached items.
  const projected = useMemo(() => {
    // A terminal snapshot can precede the final tool results. Until the last
    // page arrives, don't mark tools interrupted or expose a lone command
    // that the next call will replace with a compact count.
    const outputComplete = settled && !pendingReply;
    let rows = outputComplete ? settleInterruptedItems(parsedItems) : parsedItems;
    const starts = new Map(segmentStartsRef.current);
    const insertions: Array<{ index: number; rows: TranscriptItem[] }> = [];
    let added = 0;
    if (segmentedRef.current && sourceUserFallbacks?.size) {
      for (const [source, index] of segmentStartsRef.current) {
        const segment = segmentStatesRef.current.get(source);
        const fallbacks = sourceUserFallbacks.get(source);
        starts.set(source, index + added);
        if (!segment || segment.startOffset !== 0 || !fallbacks?.length) continue;
        const recorded = segment.items.filter(item => item.role === "user" && !/^msg-[0-9a-f-]{36}$/i.test(item.id));
        const missing = fallbacks.filter(message => {
          const match = recorded.findIndex(item => plannerUserTurnKey(item.content || "") === plannerUserTurnKey(message.text));
          if (match < 0) return true;
          recorded.splice(match, 1);
          return false;
        }).map((message): TranscriptItem => ({
          id: `planner-local-${message.id}`, type: "text", role: "user", content: message.text,
          images: message.images, files: message.files, timestamp: message.timestamp ?? 0, animateAppear: false,
        }));
        if (missing.length) { insertions.push({ index, rows: missing }); added += missing.length; }
      }
    }
    if (insertions.length) {
      rows = [...rows];
      for (const insertion of insertions.reverse()) rows.splice(insertion.index, 0, ...insertion.rows);
    }
    rows = applyHydratedCardPatches(rows, hydratedCards, hydratingKeys);
    const firstSegmentSource = segmentedRef.current ? segmentStartsRef.current.keys().next().value : undefined;
    const canPrepend = segmentedRef.current
      ? (firstSegmentSource ? (segmentStatesRef.current.get(firstSegmentSource)?.startOffset ?? 0) > 0 : false)
      : startOffset > 0;
    const raw = visibleTranscriptRows(rows, starts, {
      collapseCards: cardsCollapsed, live: !outputComplete, pendingReply, canPrepend, showNotices: effectiveShowNotices, animateNotices,
    });
    if (!cardsCollapsed || previousSummariesRef.current.length === 0) return raw;
    const stabilized = stabilizeActivitySummaryIds(raw.rows, previousSummariesRef.current);
    return stabilized === raw.rows ? raw : { ...raw, rows: stabilized };
  }, [parsedItems, settled, pendingReply, sourceUserFallbacks, output, startOffset, cardsCollapsed, hydratedCards, hydratingKeys, effectiveShowNotices, animateNotices]);
  const hasRangeSupportRef = useRef(false);
  hasRangeSupportRef.current = parsedItems.some(
    item => Boolean(item.rawRange || item.rawArgsRange || item.rawResultRange),
  );
  const items = projected.rows;
  const getChildExpanded = useTranscriptCardExpansion(items, expandedRows.current, cardsTransition, expansionVersion);
  const prevCardsCollapsedRef = useRef(cardsCollapsed);
  if (prevCardsCollapsedRef.current && !cardsCollapsed) {
    markCardsPresented(
      items
        .filter(item => item.type === "tool_call" || item.type === "thinking" || item.type === "compaction" || item.type === "notice")
        .map(item => item.id),
    );
  }
  prevCardsCollapsedRef.current = cardsCollapsed;
  useLayoutEffect(() => {
    previousSummariesRef.current = cardsCollapsed
      ? items.filter(row => row.type === "activity_summary")
      : [];
  }, [cardsCollapsed, items]);
  useEffect(() => {
    attemptedHydrationRangesRef.current.clear();
  }, [parseCacheKey]);
  useEffect(() => {
    if (!onHydrateItems) return;
    const needed: TranscriptItem[] = [];
    const consider = (item: TranscriptItem) => {
      if (!item.bodyOmitted || item.hydrating) return;
      // A wide summary can remain mounted in detailed mode. A live thinking
      // card may already be open when its omitted final body arrives.
      if (!getChildExpanded(item.id)) return;
      const ranges = itemHydrationRanges(item);
      if (ranges.length === 0) return;
      const key = hydrationKeyForItem(item) ?? item.id;
      const signature = ranges.map(([start, end]) => `${start}:${end}`).join(",");
      if (attemptedHydrationRangesRef.current.get(key) === signature) return;
      attemptedHydrationRangesRef.current.set(key, signature);
      needed.push(item);
    };
    const considerCard = (card: TranscriptItem) => {
      consider(card);
      // A nested result may arrive after the user opened its running call.
      if (card.codeModeChildren && expandedRows.current.get(card.id)) {
        for (const child of card.codeModeChildren) consider(child);
      }
    };
    for (const row of items) {
      if (row.type === "activity_summary") {
        if (!expandedRows.current.get(row.id) || row.summaryItems?.[0]?.readImage) continue;
        for (const child of row.summaryItems ?? []) considerCard(child);
      } else {
        considerCard(row);
      }
    }
    if (needed.length > 0) onHydrateItems(needed);
  }, [items, onHydrateItems, expansionVersion, getChildExpanded]);
  // Missing revisions keep a boundary before the next loaded revision, even
  // when their rows have not loaded or have been virtualized out of the DOM.
  const sourceStarts: Array<{ source: string; index: number }> = [];
  if (segmentedRef.current) {
    let next = items.length;
    for (const source of [...(sourceOrder ?? projected.starts.keys())].reverse()) {
      next = projected.starts.get(source) ?? next;
      sourceStarts.push({ source, index: next });
    }
    sourceStarts.reverse();
  }
  const steerRowAttachments = useMemo(() => {
    const rows = new Map<string, { text?: string; images?: ImageAttachment[]; files?: FileAttachment[] }>();
    const hasLive = Boolean(liveSteers?.length);
    const hasInline = Boolean(inlineSteerAttachments?.length);
    if (!hasLive && !hasInline) return rows;
    const byRequestId = new Map<string, { text?: string; images?: ImageAttachment[]; files?: FileAttachment[] }>();
    for (const steer of inlineSteerAttachments ?? []) {
      if (steer.requestId) byRequestId.set(steer.requestId, steer);
    }
    for (const steer of liveSteers ?? []) {
      if (steer.requestId) byRequestId.set(steer.requestId, { ...byRequestId.get(steer.requestId), ...steer });
    }
    const matchedRequestIds = new Set<string>();
    const unmarkedUserItems: TranscriptItem[] = [];
    for (const item of items) {
      if (item.role !== "user") continue;
      if (item.steerRequestId) {
        matchedRequestIds.add(item.steerRequestId);
        const meta = byRequestId.get(item.steerRequestId);
        if (meta) rows.set(item.id, meta);
      } else {
        unmarkedUserItems.push(item);
      }
    }
    if (unmarkedUserItems.length > 0) {
      for (const steer of liveSteers ?? []) {
        if (steer.requestId && matchedRequestIds.has(steer.requestId)) continue;
        const matches = unmarkedUserItems.filter(item => item.content === steer.text &&
          item.userTurnOffset !== undefined && item.userTurnOffset >= steer.afterOffset);
        const item = matches[steer.occurrence - 1];
        if (item && !rows.has(item.id)) rows.set(item.id, steer);
      }
      for (const steer of inlineSteerAttachments ?? []) {
        if (!steer.images?.length && !steer.files?.length) continue;
        if (steer.requestId && matchedRequestIds.has(steer.requestId)) continue;
        const matches = unmarkedUserItems.filter(item => item.content === steer.text);
        const item = startOffset === 0
          ? matches[steer.inlineSteerOrdinal]
          : (matches.find(candidate => !rows.has(candidate.id) && (steer.images?.length ? !!candidate.images?.length : true))
              ?? matches.find(candidate => !rows.has(candidate.id)));
        if (item && !rows.has(item.id)) rows.set(item.id, steer);
      }
    }
    return rows;
  }, [items, liveSteers, inlineSteerAttachments, startOffset]);
  // Pause recovery counts text-only turns; an attachment with the same text
  // must not make a later unread text steer look consumed.
  const inlineUserTurns = useMemo(() => items
    .filter(item => {
      const attachment = steerRowAttachments.get(item.id);
      return item.role === "user" && !item.images?.length && !item.files?.length &&
        !attachment?.images?.length && !attachment?.files?.length;
    })
    .map(item => (item.steerRequestId && steerRowAttachments.get(item.id)?.text) || item.content || ""), [items, steerRowAttachments]);
  const inlineUserTurnsKey = inlineUserTurns.join("\u0000");
  // A window that starts at byte 0 is a complete view of the conversation; a
  // tail page cannot prove which repeated turns Pi already consumed.
  const inlineUserTurnsComplete = startOffset === 0;
  const inlineTurnsWithOffsets = useMemo(() => items.filter(item => item.role === "user")
    .map(item => ({ text: item.content || "", offset: item.userTurnOffset, requestId: item.steerRequestId })), [items]);
  const inlineOffsetsKey = inlineTurnsWithOffsets.map(turn => `${turn.offset ?? ""}:${turn.requestId ?? ""}:${turn.text}`).join("\u0000");
  const steerOffsetsKey = steerOffsets ? JSON.stringify(steerOffsets) : "";
  useLayoutEffect(() => {
    onInlineUserTurnsChangeRef.current?.(
      inlineUserTurns, inlineUserTurnsComplete, inlineTurnsWithOffsets, outputEndOffset,
      startOffset, steerOffsets, steerOffsetsAuthoritative,
    );
  }, [inlineUserTurnsKey, inlineOffsetsKey, showUserTurns, inlineUserTurnsComplete, outputEndOffset, startOffset, steerOffsetsKey, steerOffsetsAuthoritative]);

  const lastScrollTopRef = useRef(0);
  const prevItemsVersionRef = useRef(itemsVersion);

  const getTranscriptRelativeScroll = useCallback((): number => {
    const el = containerRef.current;
    if (!el) return 0;
    const scrollParent = getScrollParent(el) || el;
    if (el === scrollParent) return scrollParent.scrollTop;
    const elRect = el.getBoundingClientRect();
    const parentRect = scrollParent.getBoundingClientRect();
    const topInParent = elRect.top - parentRect.top + scrollParent.scrollTop;
    return scrollParent.scrollTop - topInParent;
  }, []);

  const requestOlderNearTop = useCallback((scrollParent: HTMLElement, nextScrollTop = scrollParent.scrollTop) => {
    if (!onReachTop || isTranscriptPinned(scrollParent)) return;
    // Replacing estimated row heights with measured ones clamps scrollTop
    // upwards during the initial fill. That is layout motion, not the reader
    // asking for earlier bytes: reading history while the view still follows
    // the newest output would lock the conversation out of following a
    // streaming turn. A reader's own wheel/touch/key gesture clears these
    // before the resulting scroll event reaches this listener.
    const relativeTop = getTranscriptRelativeScroll() + nextScrollTop - scrollParent.scrollTop;
    const threshold = Math.max(480, scrollParent.clientHeight * TRANSCRIPT_VIEWPORT_BUFFER);
    const nearTranscriptTop = relativeTop >= -threshold && relativeTop <= threshold;
    const owner = containerRef.current?.closest("[data-execution-id]");
    const firstExecution = scrollParent.querySelector("[data-execution-id]");
    const nearPaneTop = !inline && owner && owner === firstExecution && nextScrollTop <= 160;
    if (nearTranscriptTop || nearPaneTop) onReachTop();
  }, [getTranscriptRelativeScroll, inline, onReachTop]);

  const syncScrollState = useCallback(() => {
    const scrollParent = getScrollParent(containerRef.current) || containerRef.current;
    if (!scrollParent) return;

    const currentScrollTop = scrollParent.scrollTop;
    const remaining = distanceFromBottom(scrollParent);
    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentScrollTop;

    const isScrollingUp = currentScrollTop < prevScrollTop - 1;
    if (isScrollingUp) requestOlderNearTop(scrollParent);
    if (!sharedViewport) {
      setScrollTop(currentScrollTop);
    }

    // If near bottom, definitely lock to bottom state (prevent elastic bounce from locking scrolled-up)
    if (remaining <= TRANSCRIPT_BOTTOM_THRESHOLD) {
      isUserScrolledUpRef.current = false;
      return;
    }

    // If user scrolled upwards, immediately lock scrolled-up state
    if (currentScrollTop < prevScrollTop - 1) {
      isUserScrolledUpRef.current = true;
      return;
    }

  }, [requestOlderNearTop, sharedViewport]);

  const handleExpandedChange = useCallback((id: string, expanded: boolean, card?: HTMLElement) => {
    expandedRows.current.set(id, expanded);
    if (id.startsWith("summary_")) {
      if (expanded) {
        const summaries = itemsSnapshotRef.current.filter(row => row.type === "activity_summary");
        const summaryIndex = summaries.findIndex(row => row.id === id);
        let target: TranscriptItem | undefined;
        if (summaryIndex >= 0) {
          target = summaries[summaryIndex];
          expandedSummaryMetaRef.current.set(id, activitySummaryAnchor(summaries, summaryIndex));
        }
        const children = target?.summaryItems ?? [];
        // A compact image row opens just its preview. Its tool text and
        // arguments are only needed when expanding the detailed card.
        const imageOnly = children.length === 1 && children[0].readImage;
        const omittedChildren = imageOnly ? [] : children.filter(child => child.bodyOmitted);
        const ranges = collectHydrationRanges(omittedChildren);
        if (onHydrateItems && ranges.length > 0) {
          // Eagerly hydrate reasonably-sized groups in parallel with the 260ms
          // open animation; huge groups defer hydration to individual child clicks.
          if (totalHydrationRangeBytes(ranges) <= EAGER_SUMMARY_HYDRATION_MAX_BYTES) {
            onHydrateItems(omittedChildren);
          }
        } else if (!imageOnly && !hasRangeSupportRef.current) {
          // Older backend or mock summary without per-record raw ranges: fall
          // back to upgrading the window so expanding still exposes full bodies.
          onExpandSummary?.();
        }
      } else {
        expandedSummaryMetaRef.current.delete(id);
      }
    } else if (expanded) {
      const target = itemsSnapshotRef.current.find(row => row.id === id);
      if (target?.bodyOmitted) {
        if (onHydrateItems && itemHydrationRanges(target).length > 0) {
          onHydrateItems([target]);
        } else {
          onExpandSummary?.();
        }
      }
    }
    suppressAutoFollowRef.current = true;
    isUserScrolledUpRef.current = true;
    setExpansionVersion(value => value + 1);
    onUserResize?.(expanded, card);

    if (resumeAutoFollowFrameRef.current !== null) {
      cancelAnimationFrame(resumeAutoFollowFrameRef.current);
      resumeAutoFollowFrameRef.current = null;
    }
    if (collapseFollowTimerRef.current !== null) {
      clearTimeout(collapseFollowTimerRef.current);
      collapseFollowTimerRef.current = null;
    }

    collapseFollowTimerRef.current = setTimeout(() => {
      collapseFollowTimerRef.current = null;
      suppressAutoFollowRef.current = false;
      syncScrollState();
    }, 260);
  }, [onExpandSummary, onHydrateItems, onUserResize, syncScrollState]);

  const handleChildExpandedChange = useCallback((child: TranscriptItem, expanded: boolean) => {
    expandedRows.current.set(child.id, expanded);
    // Recheck children that finished while this script was folded.
    if (expanded && child.codeModeChildren?.length) setExpansionVersion(value => value + 1);
    if (!expanded || !child.bodyOmitted) return;
    if (onHydrateItems && itemHydrationRanges(child).length > 0) {
      onHydrateItems([child]);
    } else {
      onExpandSummary?.();
    }
  }, [onExpandSummary, onHydrateItems]);

  useEffect(() => {
    if (cardsCollapsed && cardsTransition !== "collapsing") return;
    let removed = false;
    expandedSummaryMetaRef.current.clear();
    for (const id of [...expandedRows.current.keys()]) {
      if (id.startsWith("summary_")) {
        expandedRows.current.delete(id);
        removed = true;
      }
    }
    if (removed) setExpansionVersion(value => value + 1);
  }, [cardsCollapsed, cardsTransition]);

  useEffect(() => () => {
    if (resumeAutoFollowFrameRef.current !== null) {
      cancelAnimationFrame(resumeAutoFollowFrameRef.current);
    }
    if (collapseFollowTimerRef.current !== null) {
      clearTimeout(collapseFollowTimerRef.current);
    }
  }, []);

  useLayoutEffect(() => {
    if (sharedViewport) return;
    if (containerRef.current) {
      const scrollParent = getScrollParent(containerRef.current) || containerRef.current;
      if (scrollParent) {
        if (scrollParent.clientHeight && scrollParent.clientHeight !== containerHeight) {
          setContainerHeight(scrollParent.clientHeight);
        }
        const hasNewItems = itemsVersion !== prevItemsVersionRef.current;
        prevItemsVersionRef.current = itemsVersion;
        // Only auto-scroll to bottom if new items were actually added, not on simple height recalculation
        if (hasNewItems && !isUserScrolledUpRef.current && !suppressAutoFollowRef.current) {
          scrollParent.scrollTop = scrollParent.scrollHeight;
        }
        setScrollTop(scrollParent.scrollTop);
      }
    }
  }, [itemsVersion, heightVersion, containerHeight, sharedViewport]);

  // Track container height & scroll position
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    
    const scrollParent = getScrollParent(el) || el;

    const updateDimensions = () => {
      if (!sharedViewport) setContainerHeight(scrollParent.clientHeight || 600);
    };
    updateDimensions();

    const unobserve = sharedViewport ? undefined : observeElementResize(scrollParent, updateDimensions);
    const releaseGestures = observeScrollGestures(scrollParent, ({ event, deltaY }) => {
      const wheel = event.type === "wheel";
      if (deltaY >= (wheel ? -0.5 : -1) || distanceFromBottom(scrollParent) <= TRANSCRIPT_BOTTOM_THRESHOLD) return;
      isUserScrolledUpRef.current = true;
      requestOlderNearTop(scrollParent, wheel ? Math.max(0, scrollParent.scrollTop + deltaY) : undefined);
    });
    scrollParent.addEventListener("scroll", syncScrollState, { passive: true });
    return () => {
      unobserve?.();
      releaseGestures();
      scrollParent.removeEventListener("scroll", syncScrollState);
    };
  }, [syncScrollState, sharedViewport, requestOlderNearTop]);

  // Virtualization calculations
  const totalCount = items.length;
  const isVirtual = !sharedViewport && totalCount > 35;

  // Inline rows have their own shared-viewport window; do not also build
  // private-viewport offsets or read geometry during their render.
  const offsets = useMemo(() => sharedViewport ? [0] : rowOffsets(items.map(item => item.id), itemHeightsRef.current), [items, heightVersion, sharedViewport]);
  const totalOffsetsHeight = offsets[offsets.length - 1] ?? 0;

  // Scroll correction: when height measurements cause offsets to change,
  // adjust scrollTop synchronously (before paint) so content above the
  // viewport doesn't visually shift. This runs in the same paint frame
  // as the paddingTop change, eliminating the two-frame jitter.
  // We do NOT call setScrollTop here to avoid a cascading re-render;
  // the passive scroll listener will pick up the change naturally.
  useLayoutEffect(() => {
    if (!isUserScrolledUpRef.current || suppressAutoFollowRef.current) {
      prevOffsetsRef.current = offsets;
      return;
    }
    const prev = prevOffsetsRef.current;
    const scrollParent = getScrollParent(containerRef.current) || containerRef.current;
    if (scrollParent && prev.length > 1 && offsets.length > 1) {
      // Find which row is at the current scroll position using the OLD offsets
      const relativeTop = getTranscriptRelativeScroll();
      const viewportTopRow = rowAt(prev, relativeTop);
      // Compute how much the offset of that row shifted
      if (viewportTopRow < offsets.length - 1 && viewportTopRow < prev.length - 1) {
        const delta = Math.round(offsets[viewportTopRow] - prev[viewportTopRow]);
        if (delta !== 0) {
          scrollParent.scrollTop += delta;
        }
      }
    }
    prevOffsetsRef.current = offsets;
  }, [offsets, getTranscriptRelativeScroll]);

  const relativeScrollTop = sharedViewport ? 0 : getTranscriptRelativeScroll();
  itemsSnapshotRef.current = items;
  if (cardsCollapsed && expandedSummaryMetaRef.current.size > 0) {
    const summaries = items.filter(row => row.type === "activity_summary");
    const summaryById = new Map(summaries.map((row, index) => [row.id, index]));
    for (const [savedId, meta] of [...expandedSummaryMetaRef.current.entries()]) {
      const existing = summaryById.get(savedId);
      if (existing !== undefined) {
        expandedSummaryMetaRef.current.set(savedId, activitySummaryAnchor(summaries, existing));
        continue;
      }
      const matched = matchActivitySummary(summaries, meta);
      if (matched) {
        expandedRows.current.delete(savedId);
        expandedRows.current.set(matched.id, true);
        expandedSummaryMetaRef.current.delete(savedId);
        const nextIndex = summaries.indexOf(matched);
        expandedSummaryMetaRef.current.set(matched.id, activitySummaryAnchor(summaries, nextIndex));
      }
    }
  }

  const maxScrollTop = Math.max(0, totalOffsetsHeight - containerHeight);
  const targetScrollTop = isUserScrolledUpRef.current
    ? Math.min(relativeScrollTop, maxScrollTop)
    : maxScrollTop;
  const { visibleItems, paddingTop, paddingBottom } = useMemo(() => {
    if (sharedViewport) return { visibleItems: [], paddingTop: 0, paddingBottom: 0 };
    const range = isVirtual ? visibleRows(offsets, targetScrollTop, containerHeight, 30)
      : { start: 0, end: totalCount, paddingTop: 0, paddingBottom: 0 };
    return { visibleItems: items.slice(range.start, range.end), ...range };
  }, [items, offsets, isVirtual, targetScrollTop, containerHeight, totalCount, sharedViewport]);

  const startEdit = useCallback((id: string, text: string) => { setEditingUser(id); setUserDraft(text); }, []);
  const cancelEdit = useCallback(() => setEditingUser(null), []);
  const renderRow = useCallback((item: TranscriptItem, _index?: number, allowTransition = true) => <TranscriptRow item={item}
    streamingText={item.id === streamingTextId} revealInitial={item.id === revealInitialId}
    expanded={getChildExpanded(item.id)} cardsTransition={allowTransition ? cardsTransition : "idle"} animateNotices={animateNotices}
    showNotices={effectiveShowNotices} getChildExpanded={getChildExpanded} onExpandedChange={handleExpandedChange} onChildResize={onUserResize}
    onChildExpandedChange={handleChildExpandedChange}
    editing={editingUser === item.id} draft={editingUser === item.id ? userDraft : ""}
    onDraftChange={setUserDraft} onStartEdit={startEdit} onCancelEdit={cancelEdit} onEditUser={onEditUser}
    steerAttachments={steerRowAttachments.get(item.id)} />,
    [streamingTextId, revealInitialId, cardsTransition, animateNotices, effectiveShowNotices, getChildExpanded, handleExpandedChange, handleChildExpandedChange, onUserResize, editingUser, userDraft, startEdit, cancelEdit, onEditUser, steerRowAttachments]);

  const isEmptyTranscript = settled && items.length === 0 && !awaitingOutput;
  // A virtual window or a partial history page can hide earlier cards.
  const isStandaloneReply = startOffset === 0 && items.length === 1 &&
    items[0].type === "text" && items[0].role === "assistant";

  return (
    <div
      className={`virtualized-transcript-container ${inline ? "transcript-inline" : ""} ${compact ? "transcript-compact" : ""} ${className}`}
      data-transcript-empty={isEmptyTranscript ? "true" : undefined}
      data-standalone-reply={isStandaloneReply || undefined}
    >
      <div
        ref={containerRef}
        className="transcript-scroll-area"
        style={{ overflowAnchor: "none", minHeight: inline || compact ? 0 : 200 }}
      >
        {!awaitingOutput && !output && items.length === 0 && emptyText && <div className="transcript-empty-state"><Terminal size={22} /><p>{emptyText}</p></div>}
        <CodeModeViews><TranscriptStreamOrder items={items}>
          {sharedViewport ? <VirtualizedList items={items} renderRow={renderRow} gap={10} overscan={cardsCollapsed ? 36 : 16} transitionPhase={cardsTransition} sourceStarts={sourceStarts} rowHeights={rowHeights}
            restoreAnchor={restoreAnchor} onRestoreScroll={onRestoreScroll} onDeferredReveal={onDeferredReveal} /> :
            <div style={{ flexShrink: 0, paddingTop: `${paddingTop}px`, paddingBottom: `${paddingBottom}px` }}>
              {visibleItems.map(item => <MeasuredRow key={item.id} id={item.id} measure={measure}>{renderRow(item)}</MeasuredRow>)}
            </div>}
        </TranscriptStreamOrder></CodeModeViews>
      </div>
    </div>
  );
});

export default VirtualizedTranscript;
