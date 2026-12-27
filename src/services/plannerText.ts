import type { TranscriptItem } from "../types";
import { isQueueRequestId, stripPiImageDimensionHints } from "../../engine/contracts/planner-steer";

export { stripPiImageDimensionHints };

/** Only a delivered Planner user message owns an ID. Its text may be
 * transformed by an extension or quote any number of transport markers. */
export function plannerMessageSteerId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || !("piNPlannerSteerId" in message)) return;
  const id = message.piNPlannerSteerId;
  return isQueueRequestId(id) ? id : undefined;
}

/** Display keys also identify ordinary prompts and are not receipts. */
export function livePlannerSteerId(item: TranscriptItem) {
  return item.role === "user" && isQueueRequestId(item.plannerSteerId) ? item.plannerSteerId : undefined;
}

function plannerTextParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text);
}

export function plannerContentText(content: unknown): string {
  return plannerTextParts(content).map(stripPiImageDimensionHints).join("\n");
}

export function stripPlannerContext(text: string): string {
  const boundary = text.indexOf("\n\n");
  if (boundary < 0) return text;
  const prefix = text.slice(0, boundary);
  return prefix === "Modifying the task of a node marked completed or awaiting_integration re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work." ||
    prefix === "Modifying the task of a node marked completed re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks); unrelated branches keep their work."
    ? text.slice(boundary + 2) : text;
}

const sourceMarker = '{"type":"pi_n_planning_source"';

/** Only an explicit zero byte start identifies an opening. */
export function plannerSourceMarker(raw: string) {
  if (!raw.startsWith(sourceMarker)) return;
  try {
    const marker = JSON.parse(raw);
    if (marker.type === "pi_n_planning_source" && typeof marker.planningId === "string" && marker.planningId) {
      return { planningId: marker.planningId as string, startOffset: marker.startOffset as number | undefined };
    }
  } catch { /* A partial marker cannot establish ownership. */ }
}

/** Pairing and branch projection must recognize the same RPC and session
 * frames. Only a complete source can supply an opening. */
export function* plannerUserFrames(lines: readonly string[], source?: string) {
  let segmentStart = 0;
  let opening = !!source;
  for (const [line, raw] of lines.entries()) {
    if (raw.startsWith(sourceMarker)) {
      segmentStart = line;
      const marker = plannerSourceMarker(raw);
      source = marker?.planningId;
      opening = marker?.startOffset === 0;
      continue;
    }
    if (!raw.includes('"user"') && !(opening && raw.includes('"assistant"'))) continue;
    let event;
    try { event = JSON.parse(raw); }
    catch { continue; } // A paged or live line may still be incomplete.
    if (!["message_start", "message_end", "message"].includes(event?.type)) continue;
    if (event.message?.role === "assistant") opening = false;
    if (event.message?.role !== "user") continue;
    const { message } = event;
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
    const steerId = plannerMessageSteerId(message);
    yield { line, segmentStart, source, opening: opening && !steerId, timestamp, content: message.content, steerId,
      type: event.type, id: message.id };
    opening = false;
  }
}

/** An isolated end on a tail page still owns a turn. */
export function* plannerUserRows(lines: readonly string[], source?: string) {
  const started = new Set<string>();
  let pendingStart = false;
  let segment = -1;
  for (const row of plannerUserFrames(lines, source)) {
    if (segment !== row.segmentStart) {
      segment = row.segmentStart;
      pendingStart = false;
      started.clear();
    }
    if (row.type === "message_end" && (pendingStart || (row.id && started.has(row.id)))) {
      pendingStart = false;
      continue;
    }
    pendingStart = row.type === "message_start";
    if (pendingStart && row.id) started.add(row.id);
    yield row;
  }
}
