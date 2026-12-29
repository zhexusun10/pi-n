import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TranscriptCatchUp } from "./useTranscriptCatchUp";
import { useReducedMotion } from "motion/react";

// Keep the beat fixed. A backlog changes the size of a phrase, not the
// frequency of Markdown commits. Slow deliveries never bank missed beats.
const REPLY_BATCH_INTERVAL_MS = 91;
const THINKING_BATCH_INTERVAL_MS = 110;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

// A delta can start with a combining mark, skin tone or the other half of a
// flag. Re-segment the unpainted boundary, never the entire reply.
export function appendStreamDelta(queue: string[], start: number, delta: string) {
  let text = queue.length > start ? queue.pop()! + delta : delta;
  // A split surrogate can itself be the last piece of a joined emoji.
  if (queue.length > start && /^[\uDC00-\uDFFF]/.test(delta)) text = queue.pop()! + text;
  if (graphemes && /[\p{M}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\uD800-\uDFFF]/u.test(text)) {
    for (const { segment } of graphemes.segment(text)) queue.push(segment);
  } else {
    for (const char of text) queue.push(char);
  }
}

const word = /^[a-zA-Z0-9_]+$/;
const closing = /^[，。、；：？！）》」』】…”’,.!?;:)]$/;
const opening = /^[（《「『【“‘(]$/;
export function streamBatchEnd(queue: string[], start: number, count: number) {
  let end = Math.min(queue.length, start + count);
  if (end < queue.length && opening.test(queue[end - 1])) end++;
  // If a whole word is available, commit it on one line rather than showing
  // its prefix against the right edge and moving it down a frame later.
  if (end < queue.length && word.test(queue[end - 1]) && word.test(queue[end])) {
    let boundary = end;
    while (boundary < queue.length && boundary - end < 8 && word.test(queue[boundary])) boundary++;
    if (boundary === queue.length || !word.test(queue[boundary])) end = boundary;
  }
  // In `**重点**。` the punctuation belongs to the last visible glyph. Don't
  // paint it a frame later and push that glyph onto the next line.
  for (let i = 0; i < 6 && end < queue.length; i++) {
    const char = queue[end];
    const paired = (char === "*" || char === "_") && (queue[end - 1] === char || queue[end + 1] === char);
    if (!paired && !closing.test(char)) break;
    end++;
  }
  return end;
}

export function createStreamPace() {
  return { batchSize: 0 };
}

// Prefer a nearby paragraph, sentence or clause ending. For an unbroken run
// use a short phrase (roughly five full-width glyphs) rather than one glyph.
// Retain a burst's batch size until it drains, so its tail doesn't trickle out.
export function nextStreamBatch(pace: ReturnType<typeof createStreamPace>, queue: string[], start: number,
  finishingThinking = false): number {
  const pending = queue.length - start;
  // Once reasoning ends, group even a long backlog into a handful of beats
  // before the reply. Ordinary replies have more room for a reading pace.
  pace.batchSize = Math.max(pace.batchSize, Math.ceil(pending / (finishingThinking ? 7 : 36)));
  let end = start;
  for (let width = 0; end < queue.length && width < 5; end++) {
    width += queue[end].charCodeAt(0) < 128 ? 0.5 : 1;
  }
  const size = Math.max(end - start, pace.batchSize);
  if (pending <= size + 2) return queue.length;
  // A clause may end just before the nominal phrase width. Do not borrow
  // the first glyph of the next sentence just to fill this batch.
  const min = Math.max(pace.batchSize, Math.ceil(size * 0.65));
  const limit = Math.min(queue.length, start + Math.ceil(size * 1.5));
  let boundary = start + size;
  for (let i = limit - 1; i >= start + min - 1; i--) {
    const char = queue[i];
    if (char === "\n") { boundary = i + 1; break; }
    if (/^[。！？；，、.!?;,]$/.test(char)) boundary = i + 1;
  }
  end = streamBatchEnd(queue, start, boundary - start);
  return queue.length - end <= 2 ? queue.length : end;
}

/**
 * 跨即时卸载/重挂（例如流式输出过程中切换「展开/收起卡片」）暂存未排空的打字机进度，
 * 避免文本跳变与流式状态闪烁。仅在极短切换窗口内且流式仍在进行时接续，
 * 防止收起缩略卡片条后思维链早已结束、再次展开时从旧进度重播打字机。
 */
const MAX_SMOOTH_STREAM_CACHE = 64;
const SMOOTH_STREAM_HANDOFF_MAX_AGE_MS = 250;

interface SmoothStreamCacheEntry {
  text: string;
  savedAt: number;
}

const smoothStreamCache = new Map<string, SmoothStreamCacheEntry>();

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function saveSmoothStreamProgress(key: string, text: string) {
  smoothStreamCache.delete(key);
  smoothStreamCache.set(key, { text, savedAt: nowMs() });
  if (smoothStreamCache.size > MAX_SMOOTH_STREAM_CACHE) {
    const oldest = smoothStreamCache.keys().next().value;
    if (oldest !== undefined) smoothStreamCache.delete(oldest);
  }
}

/**
 * 分批揭示流式模型输出：生产者-消费者模型。
 *
 * 生产者：`targetText` 增长时，把新增字符按字素簇拆开压入队列。
 * 消费者：requestAnimationFrame 循环，按固定节奏揭示短句，积压时扩大分段；
 * 队列为空或页面隐藏时立即停帧，杜绝空转 CPU 消耗。
 */
export function useSmoothStreamText(
  targetText: string,
  isStreaming: boolean,
  { enabled = true, initialBackfillSnapChars = 0, streamKey, revealInitial = false, thinking = false }: {
    enabled?: boolean;
    thinking?: boolean;
    initialBackfillSnapChars?: number;
    streamKey?: string;
    revealInitial?: boolean;
  } = {},
): string {
  const catchUp = useContext(TranscriptCatchUp);
  const reduceMotion = useReducedMotion() || (catchUp && !isStreaming);
  const initialDisplayedRef = useRef<string | null>(null);
  if (initialDisplayedRef.current === null) {
    const cached = streamKey ? smoothStreamCache.get(streamKey) : undefined;
    const isFreshHandoff =
      cached !== undefined &&
      nowMs() - cached.savedAt <= SMOOTH_STREAM_HANDOFF_MAX_AGE_MS;
    if (cached !== undefined && (!isStreaming || !isFreshHandoff)) {
      smoothStreamCache.delete(streamKey!);
    }
    initialDisplayedRef.current =
      isStreaming &&
      isFreshHandoff &&
      enabled &&
      !reduceMotion &&
      targetText.startsWith(cached.text) &&
      cached.text.length < targetText.length
        ? cached.text
        : revealInitial && enabled && !reduceMotion && typeof document !== "undefined" && !document.hidden
          ? "" : targetText;
  }
  const initialDisplayed = initialDisplayedRef.current;
  const [displayedText, setDisplayedText] = useState(initialDisplayed);
  const [prevEnabled, setPrevEnabled] = useState(enabled);
  if (enabled !== prevEnabled) {
    setPrevEnabled(enabled);
    if (enabled && displayedText !== targetText) {
      setDisplayedText(targetText);
    }
  }

  const displayedRef = useRef(initialDisplayed);
  const queueRef = useRef<string[]>([]);
  const queueIndexRef = useRef(0);
  const enqueuedRef = useRef(initialDisplayed);
  const targetRef = useRef(targetText);
  const streamingRef = useRef(isStreaming);
  const liveRevealRef = useRef(isStreaming);
  const enabledRef = useRef(enabled);
  const wasEnabledRef = useRef(enabled);
  const reduceMotionRef = useRef(Boolean(reduceMotion));
  const streamKeyRef = useRef(streamKey);
  const paceRef = useRef(createStreamPace());
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef(-Infinity);
  const waitForCluster = useRef(false);

  targetRef.current = targetText;
  streamingRef.current = isStreaming;
  if (isStreaming) liveRevealRef.current = true;
  enabledRef.current = enabled;
  reduceMotionRef.current = Boolean(reduceMotion);
  streamKeyRef.current = streamKey;

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const snapToTarget = useCallback((target: string, updateState = true) => {
    queueRef.current = [];
    queueIndexRef.current = 0;
    enqueuedRef.current = target;
    displayedRef.current = target;
    paceRef.current = createStreamPace();
    waitForCluster.current = false;
    lastTickRef.current = -Infinity;
    stopLoop();
    if (updateState) setDisplayedText(target);
  }, [stopLoop]);

  const tick = useCallback((now: number) => {
    rafRef.current = null;
    if (!enabledRef.current || reduceMotionRef.current) return;
    if (typeof document !== "undefined" && document.hidden) return;

    const queue = queueRef.current;
    let pending = queue.length - queueIndexRef.current;
    // 队列为空时立即停止 rAF，等生产者入队新字符时再唤醒，避免 60–120fps 空转。
    if (pending <= 0) return;

    const interval = thinking ? THINKING_BATCH_INTERVAL_MS : REPLY_BATCH_INTERVAL_MS;
    if (now - lastTickRef.current >= interval) {
      // Carry one frame of rounding error so 91 ms doesn't always round up to 100 ms at 60 Hz.
      const lateBy = now - lastTickRef.current - interval;
      lastTickRef.current = !thinking && lateBy <= 1000 / 60 ? now - lateBy : now;
      const start = queueIndexRef.current;
      let end = nextStreamBatch(paceRef.current, queue, start, thinking && !streamingRef.current);
      // A trailing emoji may receive a joiner or modifier in the next event.
      // Give it one frame of lookahead. A dangling joiner or high surrogate
      // waits for the producer or stream end, without spinning rAF while idle.
      const atTail = streamingRef.current && end === queue.length;
      const incomplete = atTail && /[\u200d\uD800-\uDBFF]$/.test(queue[end - 1]);
      if (incomplete && end - start === 1) return;
      if (atTail && (incomplete || (!waitForCluster.current &&
          /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(queue[end - 1])))) {
        waitForCluster.current = !incomplete;
        if (--end === start) { rafRef.current = requestAnimationFrame(tick); return; }
      } else waitForCluster.current = false;
      displayedRef.current += queue.slice(start, end).join("");
      queueIndexRef.current = end;
      pending = queue.length - end;
      setDisplayedText(displayedRef.current);
      if (end === queue.length) {
        paceRef.current = createStreamPace();
        queueRef.current = [];
        queueIndexRef.current = 0;
        if (streamKeyRef.current) {
          smoothStreamCache.delete(streamKeyRef.current);
        }
      } else if (streamingRef.current && streamKeyRef.current) {
        saveSmoothStreamProgress(streamKeyRef.current, displayedRef.current);
      }
    }

    if (pending > 0) {
      rafRef.current = requestAnimationFrame(tick);
    }
  }, [thinking]);

  const ensureLoop = useCallback(() => {
    if (rafRef.current !== null) return;
    if (!enabledRef.current || reduceMotionRef.current) return;
    if (typeof document !== "undefined" && document.hidden) return;
    if (queueRef.current.length <= queueIndexRef.current) return;
    rafRef.current = requestAnimationFrame(tick);
  }, [tick]);

  // 折叠态切换时立刻把队列与游标对齐到当前完整文本，避免折叠期间积压的旧字符在展开后重播打字机。
  useLayoutEffect(() => {
    const wasEnabled = wasEnabledRef.current;
    wasEnabledRef.current = enabled;
    if (enabled !== wasEnabled) {
      snapToTarget(targetRef.current, enabled);
      if (!enabled && streamKeyRef.current) {
        smoothStreamCache.delete(streamKeyRef.current);
      }
    }
  }, [enabled, snapToTarget]);

  // Once a card has actually settled, a later message_end correction is a
  // backfill, not another reveal that can race a newly arriving reply.
  useLayoutEffect(() => {
    if (!isStreaming && displayedText === targetText) liveRevealRef.current = false;
  }, [isStreaming, displayedText, targetText]);

  // Render the first phrase with the new reply. Waiting for the first rAF
  // lets a pinned conversation scroll once for an empty bubble and again for
  // its first line. Use the normal tick so pacing and emoji lookahead survive.
  useLayoutEffect(() => {
    if (!revealInitial || thinking || !targetText || enqueuedRef.current || !enabled || reduceMotion) return;
    appendStreamDelta(queueRef.current, 0, targetText);
    enqueuedRef.current = targetText;
    tick(performance.now());
  }, [revealInitial, thinking, targetText, enabled, reduceMotion, tick]);

  // 生产者：目标文本增长时把增量字符入队。
  useEffect(() => {
    const target = targetText;
    if (reduceMotionRef.current) {
      if (
        displayedRef.current !== target ||
        enqueuedRef.current !== target ||
        queueRef.current.length > queueIndexRef.current
      ) {
        snapToTarget(target, true);
      }
      return;
    }
    if (!enabledRef.current) {
      snapToTarget(target, false);
      return;
    }
    const isSettledBackfill =
      initialBackfillSnapChars > 0 && !streamingRef.current && !liveRevealRef.current;
    const isLargeInitialBackfill =
      initialBackfillSnapChars > 0 &&
      enqueuedRef.current.length === 0 &&
      target.length >= initialBackfillSnapChars;
    if (!target.startsWith(enqueuedRef.current) || isSettledBackfill || isLargeInitialBackfill) {
      // 内容被替换、已结束卡片延迟水合回填，或从空摘要一次性回填大段已有内容时直接展示，
      // 避免已结束的思维链重新打出或从 shimmer 骤缩成单行引起卡片高度反复抖动。
      snapToTarget(target, true);
      return;
    }
    if (target.length > enqueuedRef.current.length) {
      appendStreamDelta(queueRef.current, queueIndexRef.current, target.slice(enqueuedRef.current.length));
      enqueuedRef.current = target;
      if (
        streamingRef.current &&
        streamKeyRef.current &&
        displayedRef.current.length > 0 &&
        displayedRef.current.length < target.length
      ) {
        saveSmoothStreamProgress(streamKeyRef.current, displayedRef.current);
      }
      ensureLoop();
    }
  }, [targetText, ensureLoop, snapToTarget, initialBackfillSnapChars]);

  // 后端结束时清理跨挂载缓存；若当前可见且仍有未消费积压，唤醒消费以收尾档清空。
  useEffect(() => {
    if (!isStreaming) {
      if (streamKeyRef.current) smoothStreamCache.delete(streamKeyRef.current);
      if (!enabledRef.current) {
        snapToTarget(targetRef.current, false);
      } else if (typeof document !== "undefined" && document.hidden) {
        snapToTarget(targetRef.current, true);
      } else if (queueRef.current.length > queueIndexRef.current) {
        ensureLoop();
      }
    }
  }, [isStreaming, ensureLoop, snapToTarget]);

  // 减少动态效果开关。
  useEffect(() => {
    if (reduceMotion) {
      snapToTarget(targetRef.current, true);
      return;
    }
    if (enabled) ensureLoop();
  }, [enabled, reduceMotion, ensureLoop, snapToTarget]);

  // 页面隐藏时暂停打字循环，已结束的内容在返回时直接展示，不补播动画。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else if (
        !streamingRef.current &&
        queueRef.current.length > queueIndexRef.current
      ) {
        snapToTarget(targetRef.current, true);
      } else {
        ensureLoop();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [ensureLoop, snapToTarget, stopLoop]);

  useEffect(() => () => {
    stopLoop();
    const key = streamKeyRef.current;
    if (!key) return;
    if (
      streamingRef.current &&
      enabledRef.current &&
      displayedRef.current.length > 0 &&
      displayedRef.current.length < targetRef.current.length
    ) {
      saveSmoothStreamProgress(key, displayedRef.current);
    } else {
      smoothStreamCache.delete(key);
    }
  }, [stopLoop]);

  const isSettledBackfill =
    initialBackfillSnapChars > 0 && !isStreaming && !liveRevealRef.current;
  const isLargeInitialBackfill =
    initialBackfillSnapChars > 0 &&
    enqueuedRef.current.length === 0 &&
    targetText.length >= initialBackfillSnapChars;

  return reduceMotion || !enabled || isSettledBackfill || isLargeInitialBackfill
    ? targetText
    : displayedText;
}

export default useSmoothStreamText;
