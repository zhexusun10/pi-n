import type { ChatMessage, FileAttachment, ImageAttachment, Snapshot, GraphEvent } from "../types";
import { nodeInstructionText, withdrawnSteerSequences } from "./steerDelivery";
import { numberSteers, positionCounter, textKey, type Position } from "./steerPositions";

/** Index the event array once. An exact receipt carries its retained position
 * even when an extension changed the text in a local bubble. Only legacy
 * markers without a request ID need to shift by text occurrence. */
export function executionWithdrawals(events: readonly GraphEvent[]) {
  const removed = withdrawnSteerSequences(events);
  const byId = new Map<string, Position | null>();
  const bySequence = new Map<number, { owner: string; position: Position | null }>();
  const recalled = new Map<string, (Position & { sequence: number })[]>();
  if (removed.size) {
    const raw = positionCounter();
    const visible = positionCounter();
    for (const event of events) {
      if (event.type !== "steered" || !event.execution_id) continue;
      const owner = event.execution_id;
      const key = textKey(owner, event.instruction ?? "");
      const original = raw(key, !!event.images?.length);
      const position = removed.has(event.sequence) ? null : visible(key, !!event.images?.length);
      bySequence.set(event.sequence, { owner, position });
      if (event.request_id) byId.set(`${owner}\u0000${event.request_id}`, position);
      if (position === null) {
        const list = recalled.get(key) ?? [];
        list.push({ sequence: event.sequence, ...original });
        recalled.set(key, list);
      }
    }
  }
  // Preserve this array across local draft changes so the execution index
  // only needs rebuilding when the durable history itself changes.
  const visibleEvents = removed.size ? events.filter(event => !removed.has(event.sequence)) : undefined;
  return { removed, byId, bySequence, recalled, visibleEvents };
}

export type ExecutionWithdrawals = ReturnType<typeof executionWithdrawals>;

export function projectWithdrawnSteers(source: Snapshot, messages: readonly ChatMessage[],
  withdrawals = executionWithdrawals(source.events)) {
  const { visibleEvents, byId, bySequence, recalled } = withdrawals;
  if (!visibleEvents) return { state: source, messages };
  const retained = numberSteers(messages).flatMap(message => {
    if (message.delivery !== "steered" || !message.executionId) return [message];
    const event = message.id.startsWith("event-") ? bySequence.get(Number(message.id.slice(6))) : undefined;
    const recorded = message.steerRequestId ? byId.get(`${message.executionId}\u0000${message.steerRequestId}`)
      : event?.owner === message.executionId ? event.position : undefined;
    if (recorded === null) return [];
    if (recorded) return [{ ...message, ...recorded }];
    // Unconfirmed local cards are never removed by their text or position.
    const previous = recalled.get(textKey(message.executionId, message.text));
    if (!previous) return [message];
    const inline = message.inlineSteerOrdinal!;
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
  const { byId, recalled } = "removed" in source ? source : executionWithdrawals(source);
  return markers.flatMap(marker => {
    if (marker.requestId) return byId.get(`${marker.executionId}\u0000${marker.requestId}`) === null ? [] : [marker];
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
  texts: readonly string[];
  complete: boolean;
  /** Byte cursors of the loaded transcript, and user rows in that window. */
  start?: number;
  end?: number;
  turns?: readonly { text: string; offset?: number; requestId?: string }[];
  /** Full-log byte offset index of piNRequestId-tagged user turns. */
  steerOffsets?: Readonly<Record<string, number>>;
  /** True when absence from steerOffsets proves the steer is unread across 0..totalBytes. */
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
  inlineSteerOrdinal: number;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

/** An offset proves consumption even outside the loaded page. Only the
 * rendered row releases the live bubble. A row tagged for another request
 * cannot serve as text evidence for this one. */
export function steerEvidence(message: ChatMessage | LiveSteerMarker, window?: InlineUserTurnWindow) {
  const id = "key" in message ? message.requestId : message.steerRequestId;
  const offset = id && window?.steerOffsets && Object.hasOwn(window.steerOffsets, id)
    ? window.steerOffsets[id] : undefined;
  const authoritative = !!id && !!window?.steerOffsetsAuthoritative;
  let inline = false;
  let allowText = !authoritative && offset === undefined;
  if (id && window?.turns) {
    const text = nodeInstructionText(message.text);
    let sameText = false;
    let untagged = false;
    for (const turn of window.turns) {
      if (turn.requestId === id) { inline = true; break; }
      if (turn.text !== text) continue;
      sameText = true;
      if (!turn.requestId) untagged = true;
    }
    allowText = allowText && !inline && (!sameText || untagged);
  }
  return { inline, offset, authoritative, allowText };
}

export function liveSteerConsumed(marker: LiveSteerMarker, window?: InlineUserTurnWindow): boolean {
  if (!window?.turns) return false;
  const { inline, allowText } = steerEvidence(marker, window);
  if (!allowText) return inline;
  return window.turns.filter(turn => !turn.requestId && turn.text === marker.text && turn.offset !== undefined &&
    turn.offset >= marker.afterOffset).length >= marker.occurrence;
}

function steerText(message: ChatMessage): string {
  return nodeInstructionText(message.text);
}

function loadedOccurrences(message: ChatMessage, window: InlineUserTurnWindow): number {
  return window.texts.filter(text => text === steerText(message)).length;
}

function inlineTurnOccurrences(message: ChatMessage, window: InlineUserTurnWindow): number {
  const text = steerText(message);
  if (window.turns) return window.turns.filter(turn => turn.text === text).length;
  return window.texts.filter(item => item === text).length;
}

/**
 * A steer Pi has not committed to its session transcript yet.
 *
 * A running node accepts steers through its Pi RPC input, but Pi only consumes
 * them at its next safe boundary. Until the matching user turn appears in the
 * transcript, the message exists only as a durable `Steered` event or an
 * optimistic card. Editing such a turn branches the Pi session and fails with
 * "Cannot locate that user turn in the Pi conversation tree".
 *
 * A known-partial window cannot prove consumption, so it never reports the turn
 * as unread; that would resend an instruction Pi already consumed. An unknown
 * window (transcript not mounted) keeps the durable-event-only view. The
 * transcript only reports the steer texts it was asked to render inline, so
 * attachment-bearing steers cannot be verified here and are treated as
 * committed rather than rolled back by mistake.
 */
export function isUncommittedSteer(
  message: ChatMessage,
  windows: Record<string, InlineUserTurnWindow>,
): boolean {
  if (message.delivery !== "steered" || !message.executionId) return false;
  if (message.images?.length || message.files?.length) return false;
  const window = windows[message.executionId];
  const { inline, offset, authoritative, allowText } = steerEvidence(message, window);
  if (inline || offset !== undefined) return false;
  if (authoritative) return true;
  if (window && !window.complete) return false;
  if (!allowText) return true;
  return (window?.texts ?? []).filter(text => text === steerText(message)).length <= (message.steerOrdinal ?? 0);
}

/**
 * Whether an accepted steer still needs its outer card because its consumed
 * turn is not rendered inline yet. Display only: unlike {@link isUncommittedSteer},
 * a partial window keeps the card instead of silently dropping a turn the
 * transcript has not loaded.
 */
export function isPendingSteer(
  message: ChatMessage,
  windows: Record<string, InlineUserTurnWindow>,
): boolean {
  if (message.delivery !== "steered" || !message.executionId) return false;
  const window = windows[message.executionId];
  const { inline, allowText } = steerEvidence(message, window);
  if (!allowText) return !inline;
  if (message.images?.length || message.files?.length) {
    if (!window?.turns) return true;
    if (!window.complete) return !window.turns.some(turn => turn.text === steerText(message));
    return inlineTurnOccurrences(message, window) <= (message.inlineSteerOrdinal ?? 0);
  }
  if (!window) return true;
  if (!window.complete) return !window.texts.includes(steerText(message));
  return loadedOccurrences(message, window) <= (message.steerOrdinal ?? 0);
}

/** Place a pending steer after the output already visible. A complete window
 * that lacks the turn still proves it unread, so the card stays at the tail
 * even after settlement. A partial window, or an unloaded settled transcript,
 * cannot place the turn and falls back before the transcript. */
export function steerFallbackPosition(
  message: ChatMessage,
  windows: Record<string, InlineUserTurnWindow>,
  running: boolean,
  expanded = true,
  live?: LiveSteerMarker,
  stopped = false,
): "before" | "after" | null {
  const window = message.executionId ? windows[message.executionId] : undefined;
  const id = message.steerRequestId;
  const { inline, offset: consumedOffset, authoritative } = steerEvidence(message, window);
  // After an explicit stop, the event alone proves acceptance, not delivery.
  // Keep confirmed turns outside a partial window in their original position.
  if (stopped && consumedOffset === undefined && !inline) return null;
  if (!expanded) return "before";
  if (id && window) {
    if (inline) return null;
    if (consumedOffset !== undefined) {
      const start = window.start ?? 0;
      if (consumedOffset < start) return "before";
      if (window.end !== undefined && consumedOffset >= window.end) return "after";
      return null;
    }
    if (authoritative) return "after";
  }
  if (live) return liveSteerConsumed(live, window) ? null : "after";
  if (!isPendingSteer(message, windows)) return null;
  const complete = !!window?.complete;
  if (message.images?.length || message.files?.length) {
    return complete && window?.turns ? "after" : "before";
  }
  // A complete window proves this turn is still absent even if the execution
  // has just settled. Keep it at the tail while the final page catches up.
  return (running || complete) && isUncommittedSteer(message, windows) ? "after" : "before";
}
