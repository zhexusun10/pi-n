import type { ChatMessage, FileAttachment, ImageAttachment, Snapshot, GraphEvent, TranscriptItem } from "../types";
import { isExecutionSteer, nodeInstructionText, recordedMessageLookup, requestKey, sameImages, withdrawnSteerSequences } from "./steerDelivery";
import { numberSteers, positionCounter, textKey, type Position } from "./steerPositions";

/** Exact withdrawals are shared by local cards, cold replay and live markers.
 * Only an anonymous legacy marker needs its display position shifted. */
export function executionWithdrawals(events: readonly GraphEvent[]) {
  const removed = withdrawnSteerSequences(events);
  const recalled = new Map<string, (Position & { sequence: number })[]>();
  const requests = new Set<string>();
  if (!removed.size) return { removed, recalled, requests };
  const next = positionCounter();
  for (const event of events) {
    if (event.type !== "steered" || !event.execution_id) continue;
    if (event.request_id) {
      if (removed.has(event.sequence)) requests.add(requestKey(event.execution_id, event.request_id));
      continue;
    }
    const key = textKey(event.execution_id, event.instruction ?? "");
    const position = next(key, !!event.images?.length);
    if (!removed.has(event.sequence)) continue;
    const list = recalled.get(key) ?? [];
    list.push({ sequence: event.sequence, ...position });
    recalled.set(key, list);
  }
  // Keep the filtered event array stable across local draft changes.
  const visibleEvents = events.filter(event => !removed.has(event.sequence));
  return { removed, recalled, requests, visibleEvents, lookup: recordedMessageLookup(events) };
}

export type ExecutionWithdrawals = ReturnType<typeof executionWithdrawals>;

export function projectWithdrawnSteers(source: Snapshot, messages: readonly ChatMessage[],
  withdrawals = executionWithdrawals(source.events)) {
  const { visibleEvents, removed, lookup, recalled } = withdrawals;
  if (!visibleEvents) return { state: source, messages };
  const retained = (recalled.size ? numberSteers(messages) : messages).flatMap(message => {
    if (message.role !== "user" || message.plannerSteerId || (message.runId && message.runId !== source.runId)) return [message];
    const recorded = lookup(message);
    if (recorded && removed.has(recorded.sequence)) return [];
    if (message.steerRequestId || !isExecutionSteer(message)) return [message];
    const previous = recalled.get(textKey(message.executionId, message.text));
    const inline = message.inlineSteerOrdinal;
    if (!previous || inline === undefined) return [message];
    const text = message.steerOrdinal;
    return [{ ...message, inlineSteerOrdinal: inline - previous.filter(item => item.inlineSteerOrdinal < inline).length,
      steerOrdinal: text === undefined ? undefined : text - previous.filter(item =>
        item.steerOrdinal !== undefined && item.steerOrdinal < text).length }];
  });
  return { state: { ...source, events: visibleEvents }, messages: retained };
}

/** A live marker already reflects earlier recalls. Only shift it by the
 * additional positions removed since the previous snapshot. */
export function projectLiveSteerWithdrawals(markers: LiveSteerMarker[], source: readonly GraphEvent[] | ExecutionWithdrawals,
  previousRemoved: ReadonlySet<number>) {
  const { requests, recalled } = "removed" in source ? source : executionWithdrawals(source);
  return markers.flatMap(marker => {
    if (marker.requestId) return requests.has(requestKey(marker.executionId, marker.requestId)) ? [] : [marker];
    const key = textKey(marker.executionId, marker.text);
    const ordinal = Number(marker.key.slice(marker.key.lastIndexOf("\u0000") + 1));
    let prior = 0;
    let shift = 0;
    for (const item of recalled.get(key) ?? []) {
      if (previousRemoved.has(item.sequence)) { prior++; continue; }
      const position = item.inlineSteerOrdinal - prior;
      if (position === ordinal) return [];
      if (position < ordinal) shift++;
    }
    return [shift ? { ...marker, key: `${key}\u0000${ordinal - shift}`, occurrence: Math.max(1, marker.occurrence - shift) } : marker];
  });
}

/**
 * The user turns one execution's loaded transcript window parsed, plus whether
 * that window starts at the transcript's first byte. A tail page can omit an
 * earlier occurrence of a repeated instruction, so its turn list is not a
 * complete view of what Pi consumed.
 */
export interface InlineUserTurnWindow {
  /** Anonymous, text-only turns used for legacy inline matching. */
  texts: readonly string[];
  complete: boolean;
  /** Byte cursors of the loaded transcript, and user rows in that window. */
  start?: number;
  end?: number;
  turns?: readonly { text: string; offset?: number; requestId?: string }[];
  /** Full-log byte offset index of piNRequestId-tagged user turns. */
  steerOffsets?: Readonly<Record<string, number>>;
  /** Whether the offset index covers the full log, for placement outside a partial window. */
  steerOffsetsAuthoritative?: boolean;
}

/** Presentation-only marker captured when a steer is sent in this view. */
export interface LiveSteerMarker {
  key: string;
  requestId?: string;
  executionId: string;
  text: string;
  afterOffset: number;
  occurrence: number;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

/** Durable metadata for steers rendered inline after reload or view switch. */
export interface InlineSteerAttachment {
  requestId?: string;
  text: string;
  inlineSteerOrdinal?: number;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

type Turn = NonNullable<InlineUserTurnWindow["turns"]>[number];

function liveOccurrence(marker: LiveSteerMarker, turns: readonly Turn[]) {
  let remaining = marker.occurrence;
  return turns.findIndex(turn => !turn.requestId && turn.text === marker.text && turn.offset !== undefined &&
    turn.offset >= marker.afterOffset && --remaining === 0);
}

/** Only rendered execution user rows participate in handoff. An anonymous
 * tail has no absolute ordinal: it needs a live cursor, not a first-text hit. */
export function inlineSteerRows(items: readonly TranscriptItem[], recorded: readonly InlineSteerAttachment[] = [],
  live: readonly LiveSteerMarker[] = [], start: number, executionId?: string) {
  const users = items.filter(item => item.role === "user" && item.type === "text" && !item.plannerSteerId);
  const turns = users.map(item => ({ text: item.content ?? "", offset: item.userTurnOffset, requestId: item.steerRequestId }));
  const attachments = new Map<TranscriptItem, InlineSteerAttachment>();
  const byRequest = new Map<string, InlineSteerAttachment>();
  const anonymous = new Map<string, TranscriptItem[]>();
  for (const item of users) {
    if (item.steerRequestId) continue;
    const text = item.content ?? "";
    const list = anonymous.get(text) ?? [];
    list.push(item);
    anonymous.set(text, list);
  }
  for (const marker of live) {
    if (marker.executionId !== executionId) continue;
    if (marker.requestId) byRequest.set(marker.requestId, marker);
    else if (marker.afterOffset >= start) {
      const item = users[liveOccurrence(marker, turns)];
      if (item && (!item.images?.length || sameImages(item.images, marker.images))) attachments.set(item, marker);
    }
  }
  for (const steer of recorded) {
    if (steer.requestId) {
      const marker = byRequest.get(steer.requestId);
      byRequest.set(steer.requestId, marker ? { ...steer, images: steer.images ?? marker.images, files: steer.files ?? marker.files } : steer);
    } else if (start === 0 && steer.inlineSteerOrdinal !== undefined) {
      const item = anonymous.get(steer.text)?.[steer.inlineSteerOrdinal];
      if (item && !attachments.has(item) && (!item.images?.length || sameImages(item.images, steer.images))) attachments.set(item, steer);
    }
  }
  const texts: string[] = [];
  for (const item of users) {
    if (item.steerRequestId) {
      const steer = byRequest.get(item.steerRequestId);
      if (steer) attachments.set(item, steer);
      continue;
    }
    const metadata = attachments.get(item);
    if (!item.images?.length && !item.files?.length && !metadata?.images?.length && !metadata?.files?.length) {
      texts.push(item.content ?? "");
    }
  }
  return { attachments, texts, turns };
}

// Windows are immutable reports. Index each once, including when the queue
// controls query the same turns again after rendering the fallback cards.
const visibleRequests = new WeakMap<readonly Turn[], Set<string>>();

function steerEvidence(message: ChatMessage | LiveSteerMarker, window?: InlineUserTurnWindow) {
  const id = "key" in message ? message.requestId : message.steerRequestId;
  const turns = window?.turns;
  let visible = turns && visibleRequests.get(turns);
  if (id && turns && !visible) {
    visible = new Set<string>();
    for (const turn of turns) if (turn.requestId) visible.add(turn.requestId);
    visibleRequests.set(turns, visible);
  }
  const offset = id && window?.steerOffsets && Object.hasOwn(window.steerOffsets, id)
    ? window.steerOffsets[id] : undefined;
  return { inline: !!id && !!visible?.has(id), offset, authoritative: !!id && !!window?.steerOffsetsAuthoritative };
}

export function liveSteerConsumed(marker: LiveSteerMarker, window?: InlineUserTurnWindow): boolean {
  if (!window?.turns) return false;
  if (marker.requestId) return steerEvidence(marker, window).inline;
  return (window.start ?? 0) <= marker.afterOffset && liveOccurrence(marker, window.turns) >= 0;
}

function legacyVisible(message: ChatMessage, window?: InlineUserTurnWindow) {
  if (!window) return false;
  const text = nodeInstructionText(message.text);
  const anonymous = window.turns?.filter(turn => !turn.requestId && turn.text === text).length;
  const plain = window.texts.filter(item => item === text).length;
  if (message.images?.length || message.files?.length) {
    return (anonymous ?? 0) > (window.complete ? message.inlineSteerOrdinal ?? 0 : plain);
  }
  return Math.min(anonymous ?? plain, plain) > (window.complete ? message.steerOrdinal ?? 0 : 0);
}

/** Pending controls are separate from visibility: an indexed turn outside
 * the loaded page still needs its card, but is no longer queued. */
export function isPendingSteer(message: ChatMessage, windows: Record<string, InlineUserTurnWindow>): boolean {
  if (!isExecutionSteer(message)) return false;
  const window = windows[message.executionId];
  if (!message.steerRequestId) return !legacyVisible(message, window);
  const { inline, offset } = steerEvidence(message, window);
  return !inline && offset === undefined;
}

export function steerFallbackPosition(
  message: ChatMessage,
  windows: Record<string, InlineUserTurnWindow>,
  running: boolean,
  expanded = true,
  live?: LiveSteerMarker,
): "before" | "after" | null {
  if (!isExecutionSteer(message)) return null;
  const window = windows[message.executionId];
  const { inline, offset, authoritative } = steerEvidence(message, window);
  if (!expanded) return "before";
  if (inline) return null;
  if (offset !== undefined) return offset < (window?.start ?? 0) ? "before" : "after";
  if (authoritative) return "after";
  if (live && live.executionId === message.executionId && live.requestId === message.steerRequestId) {
    return liveSteerConsumed(live, window) ? null : "after";
  }
  if (!message.steerRequestId && legacyVisible(message, window)) return null;
  if (message.images?.length || message.files?.length) return window?.complete && window.turns ? "after" : "before";
  return (window ? window.complete : running) ? "after" : "before";
}
