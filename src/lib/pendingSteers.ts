import type { ChatMessage, FileAttachment, ImageAttachment, Snapshot, GraphEvent, TranscriptItem } from "../types";
import { indexExecutionEvents, type ExecutionEventIndex } from "../services/executionIndex";
import { isExecutionSteer, requestKey } from "./steerDelivery";

/** Exact withdrawals are shared by local cards, cold replay and live markers. */
export function executionWithdrawals(source: readonly GraphEvent[] | ExecutionEventIndex) {
  const { withdrawals } = "visibleEvents" in source ? source : indexExecutionEvents(source);
  return withdrawals ?? { removed: new Set<number>(), requests: new Set<string>() };
}

export type ExecutionWithdrawals = ReturnType<typeof executionWithdrawals>;

export function projectWithdrawnSteers(source: Snapshot, messages: readonly ChatMessage[],
  withdrawals = executionWithdrawals(indexExecutionEvents(source))) {
  if (!("visibleEvents" in withdrawals) || source.events === withdrawals.visibleEvents) {
    return { state: source, messages };
  }
  const { visibleEvents, removed, lookup } = withdrawals;
  const retained = messages.filter(message => {
    if (message.runId && message.runId !== source.runId) return true;
    const recorded = lookup(message);
    return !recorded || !removed.has(recorded.sequence);
  });
  return { state: { ...source, events: visibleEvents }, messages: retained };
}

export function projectLiveSteerWithdrawals(markers: LiveSteerMarker[], source: readonly GraphEvent[] | ExecutionWithdrawals) {
  const { requests } = "removed" in source ? source : executionWithdrawals(source);
  return markers.filter(marker => !requests.has(requestKey(marker.executionId, marker.requestId)));
}

/** Only visible request IDs acknowledge a rendered user row. A tail page
 * may not contain a receipt that the full-log index already located. */
export interface InlineUserTurnWindow {
  start: number;
  visibleRequests: ReadonlySet<string>;
  /** Full-log byte offset index of piNRequestId-tagged user turns. */
  steerOffsets?: Readonly<Record<string, number>>;
  /** Whether the offset index covers the full log, for placement outside a partial window. */
  steerOffsetsAuthoritative?: boolean;
}

/** Presentation-only marker captured when a steer is sent in this view. */
export interface LiveSteerMarker {
  key: string;
  requestId: string;
  executionId: string;
  text: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

/** Durable metadata for steers rendered inline after reload or view switch. */
export interface InlineSteerAttachment {
  requestId: string;
  text: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

/** Only matching request IDs can transfer attachments to a rendered user row. */
export function inlineSteerRows(items: readonly TranscriptItem[], recorded: readonly InlineSteerAttachment[] = [],
  live: readonly LiveSteerMarker[] = [], executionId?: string) {
  const visibleRequests = new Set<string>();
  const attachments = new Map<TranscriptItem, InlineSteerAttachment>();
  const byRequest = new Map<string, InlineSteerAttachment>();
  for (const marker of live) {
    if (marker.executionId === executionId) byRequest.set(marker.requestId, marker);
  }
  for (const steer of recorded) {
    const marker = byRequest.get(steer.requestId);
    byRequest.set(steer.requestId, marker ? { ...steer, images: steer.images ?? marker.images, files: steer.files ?? marker.files } : steer);
  }
  for (const item of items) {
    if (item.role !== "user" || item.type !== "text" || item.plannerSteerId || !item.steerRequestId) continue;
    visibleRequests.add(item.steerRequestId);
    const steer = byRequest.get(item.steerRequestId);
    if (steer) attachments.set(item, steer);
  }
  return { attachments, visibleRequests };
}

function steerEvidence(message: ChatMessage | LiveSteerMarker, window?: InlineUserTurnWindow) {
  const id = "key" in message ? message.requestId : message.steerRequestId;
  const inline = !!id && !!window?.visibleRequests.has(id);
  const offset = id && window?.steerOffsets && Object.hasOwn(window.steerOffsets, id)
    ? window.steerOffsets[id] : undefined;
  return { inline, offset, authoritative: !!id && !!window?.steerOffsetsAuthoritative };
}

export function liveSteerConsumed(marker: LiveSteerMarker, window?: InlineUserTurnWindow): boolean {
  return steerEvidence(marker, window).inline;
}

/** Pending controls are separate from visibility: an indexed turn outside
 * the loaded page still needs its card, but is no longer queued. */
export function isPendingSteer(message: ChatMessage, windows: Record<string, InlineUserTurnWindow>): boolean {
  if (!isExecutionSteer(message)) return false;
  const window = windows[message.executionId];
  if (!message.steerRequestId) return false;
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
  if (live && live.executionId === message.executionId && live.requestId === message.steerRequestId) return "after";
  if (message.images?.length || message.files?.length) return window?.start === 0 ? "after" : "before";
  return (window ? window.start === 0 : running) ? "after" : "before";
}
