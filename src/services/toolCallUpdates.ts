import { TRANSCRIPT } from "../../engine/contracts/execution.generated";
import type { TranscriptItem } from "../types";
import { createUuid } from "../lib/uuid";

export type ToolCallPhase = NonNullable<TranscriptItem["toolPhase"]>;

/** Content indices are only unique within one assistant message. An ID, when
 * present, remains authoritative across message_end and execution events. */
export function findToolCallIndex(items: readonly TranscriptItem[], toolCallId?: string,
  contentIndex?: number, messageStart = 0): number {
  if (toolCallId) {
    const index = items.findIndex(item => item.type === "tool_call" && item.toolCallId === toolCallId);
    if (index >= 0) return index;
  }
  if (contentIndex === undefined) return -1;
  // A provider may identify the call only on `toolcall_end`. Adopt the
  // id-less generating row instead of drawing a second card for the same block.
  return items.findIndex((item, index) => index >= messageStart && item.type === "tool_call" &&
    item.toolContentIndex === contentIndex &&
    (!item.toolCallId || !toolCallId || item.toolCallId === toolCallId));
}

/** Only a complete assistant reply can withdraw a streamed call. Incomplete
 * streams keep their placeholders so settlement can mark them interrupted. */
export function finalToolCallIds(message: { content?: unknown; stopReason?: string }): Set<string> | null {
  if (!Array.isArray(message.content) || message.stopReason === "aborted" ||
      message.stopReason === "error" || message.stopReason === "length") return null;
  const ids = new Set<string>();
  for (const part of message.content) {
    if (part?.type !== "toolCall") continue;
    if (!part.id) return null;
    ids.add(part.id);
  }
  return ids;
}

/** An extension can remove or replace calls between toolcall_end and dispatch.
 * Keep executed calls, nested work and every earlier reply independent. */
export function pruneToolPlaceholders(items: TranscriptItem[], start: number, ids: ReadonlySet<string> | null,
  pending?: Map<string, TranscriptItem>, content?: readonly { type: string; id?: string }[]): TranscriptItem[] {
  if (!ids) return items;
  let kept: TranscriptItem[] | undefined;
  for (let index = start; index < items.length; index++) {
    const item = items[index];
    if (item.type === "tool_call" && item.status === "running" && !item.parentToolCallId &&
        (item.toolPhase === "generating" || item.toolPhase === "pending") &&
        (!item.toolCallId || !ids.has(item.toolCallId))) {
      // Allow a late ID only when the final block will adopt this very
      // placeholder. A retained page already holds its own final cards.
      const slot = item.toolContentIndex;
      const final = slot === undefined ? undefined : content?.[slot];
      if (!item.toolCallId && final?.type === "toolCall" &&
          findToolCallIndex(items, final.id, slot, start) === index) {
        kept?.push(item);
        continue;
      }
      kept ??= items.slice(0, index);
      if (item.toolCallId) pending?.delete(item.toolCallId);
    } else kept?.push(item);
  }
  return kept ?? items;
}

/** Rust projects the same summary for the live pipe and the selected
 * session branch. Never reclassify provider IDs or charge child calls here. */
export function codeModeSummary(toolName: string, details?: {
  piNCalls?: { total: number; failed: number; issues?: unknown; models?: unknown; tools?: unknown; descendants?: unknown };
}): TranscriptItem["codeModeCalls"] {
  const counts = details?.piNCalls;
  if (toolName !== "codemode" || !counts || !Number.isSafeInteger(counts.total) ||
      !Number.isSafeInteger(counts.failed) || counts.failed < 0 || counts.failed > counts.total) return;
  const { total, failed } = counts;
  const limit = TRANSCRIPT.payload.maxCalls;
  type Summary = NonNullable<TranscriptItem["codeModeCalls"]>;
  const issues: NonNullable<Summary["issues"]> = [];
  const models: NonNullable<Summary["models"]> = [];
  const tools: NonNullable<Summary["tools"]> = [];
  const duration = (ms: unknown) => typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
  const validSlot = (index: unknown) => typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < total;
  for (const field of ["issues", "models", "tools"] as const) {
    const rows = counts[field];
    if (!Array.isArray(rows)) continue;
    for (const call of rows.slice(0, limit)) {
      if (!validSlot(call?.index) || typeof call.name !== "string") continue;
      const row = { index: call.index, name: call.name.slice(0, 200), durationMs: duration(call.durationMs) };
      const ordinal = Number.isSafeInteger(call.ordinal) && call.ordinal > 0 ? call.ordinal : undefined;
      if (field === "issues") {
        if (issues.length >= failed || (call.status !== "error" && call.status !== "cancelled")) continue;
        issues.push({ ...row, status: call.status, ...(ordinal && { ordinal }),
          error: typeof call.error === "string" ? call.error.slice(0, 500) : undefined });
      } else if (call.status === "ok" && models.length + tools.length < Math.min(total - failed, limit)) {
        if (field === "models") models.push({ ...row, status: "ok" });
        else if (ordinal) tools.push({ ...row, ordinal, status: "ok" });
      }
    }
  }
  const descendants = Array.isArray(counts.descendants) ? counts.descendants.slice(0, limit).flatMap(row => {
    if (typeof row?.path !== "string" || row.path.length > 1024 || !/^[1-9]\d*(?:\/[1-9]\d*)+$/.test(row.path) ||
        typeof row.name !== "string" || (row.status !== "ok" && row.status !== "error")) return [];
    return [{ path: row.path, name: row.name.slice(0, 200), status: row.status, durationMs: duration(row.durationMs) }];
  }) : [];
  return { total, failed, ...(descendants.length ? { descendants } : {}), ...(issues.length ? { issues } : {}), ...(models.length ? { models } : {}),
    ...(tools.length ? { tools } : {}) };
}

export interface ToolCallUpdate {
  toolCallId?: string;
  parentToolCallId?: string;
  toolName?: string;
  args?: Record<string, any>;
  argsTruncated?: boolean;
  contentIndex?: number;
  phase: ToolCallPhase;
  delivery?: TranscriptItem["toolDelivery"];
}

const phaseOrder: Record<ToolCallPhase, number> = { generating: 0, pending: 1, executing: 2 };

/** A later event never rewinds a card that already advanced. Undefined updates
 * keep whatever the row already knows (for example a bare execution update). */
export function laterToolPhase(existing?: ToolCallPhase, update?: ToolCallPhase): ToolCallPhase | undefined {
  if (!existing) return update;
  if (!update) return existing;
  return phaseOrder[existing] > phaseOrder[update] ? existing : update;
}

/** The parser's generic fallback is "tool"; it must never replace a real name
 * learned from an earlier event for the same call. */
export function toolNameUpdate(existing: string | undefined, update: string | undefined): string {
  const known = existing && existing !== "tool" ? existing : undefined;
  return !update || update === "tool" ? known ?? update ?? "tool" : update;
}

/** Merge the model's call and the later execution into a single stable row. */
export function upsertToolCall(items: TranscriptItem[], update: ToolCallUpdate, messageStart = 0): TranscriptItem[] {
  const id = update.toolCallId || undefined;
  const index = findToolCallIndex(items, id, update.contentIndex, messageStart);
  const existing = index >= 0 ? items[index] : undefined;
  const phase = laterToolPhase(existing?.toolPhase, update.phase)!;
  const item: TranscriptItem = {
    ...(existing ?? { id: id || `tool_${createUuid()}`, type: "tool_call", status: "running", timestamp: Date.now() }),
    toolCallId: id || existing?.toolCallId,
    ...(update.parentToolCallId ? { parentToolCallId: update.parentToolCallId } : {}),
    toolName: toolNameUpdate(existing?.toolName, update.toolName),
    args: update.args && Object.keys(update.args).length ? update.args : existing?.args || {},
    argsTruncated: existing?.argsTruncated || update.argsTruncated || undefined,
    toolContentIndex: update.contentIndex ?? existing?.toolContentIndex,
    toolPhase: phase,
    toolDelivery: existing?.toolDelivery ?? update.delivery,
  };
  const next = items.slice();
  if (index >= 0) next[index] = item;
  else next.push(item);
  return next;
}
