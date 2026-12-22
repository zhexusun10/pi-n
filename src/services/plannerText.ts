import type { TranscriptItem } from "../types";
import type { ExecutionEventIndex } from "./executionIndex";
import { isQueueRequestId, restoreLegacyPlannerMessage, stripPiImageDimensionHints, type LegacyPlannerSteers } from "../../engine/contracts/planner-steer";

export { restoreLegacyPlannerMessage, stripPiImageDimensionHints, type LegacyPlannerSteers };

const piSkillExpansion = /^<skill name="([^"]+)" location="[^"]+">[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*))?$/;

/** Match a normalized transcript user turn against requested inline steer texts,
 * collapsing Pi's `<skill ...>` expansion back to `/skill:<name>` when needed. */
export function matchRequestedUserTurn(display: string, requested?: ReadonlySet<string>): string | null {
  if (!requested) return display;
  if (requested.has(display)) return display;
  const skill = display.match(piSkillExpansion);
  if (!skill) return null;
  const args = skill[2]?.trim();
  const command = args ? `/skill:${skill[1]} ${args}` : `/skill:${skill[1]}`;
  return requested.has(command) ? command : null;
}

export type LegacyPlannerReceipts = Readonly<Record<string, LegacyPlannerSteers>>;

/** The old adapter copied marker text into piNRequestId for ordinary RPC
 * prompts too. Only the owning attempt's durable submission and consumption
 * confirm a legacy delivery. Keep the same bounds as session recovery. */
export function legacyPlannerReceipts(deliveries: ExecutionEventIndex["planner"]): LegacyPlannerReceipts | undefined {
  const receipts: Record<string, Record<string, [number, number]>> = Object.create(null);
  for (const [id, { submission, receipt, status }] of deliveries) {
    const source = submission.planning_id;
    if (submission.receipt_in_metadata || status !== "consumed" || !source || !isQueueRequestId(id)
      || !receipt || !Number.isSafeInteger(submission.timestamp) || !Number.isSafeInteger(receipt.timestamp)) continue;
    (receipts[source] ??= Object.create(null))[id] = [submission.timestamp, receipt.timestamp];
  }
  return Object.keys(receipts).length ? receipts : undefined;
}

/** Only a delivered Planner user message owns an ID. Its text may be
 * transformed by an extension or quote any number of transport markers. */
export function plannerMessageSteerId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || !("piNPlannerSteerId" in message)) return;
  const id = message.piNPlannerSteerId;
  return isQueueRequestId(id) ? id : undefined;
}

/** Only the live stream still carries the receipt in a display key. */
export function livePlannerSteerId(item: TranscriptItem) {
  if (item.role !== "user") return;
  const id = item.plannerSteerId ?? (item.id.startsWith("msg-") ? item.id.slice(4) : undefined);
  return isQueueRequestId(id) ? id : undefined;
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
  const value = text.replace(/^User query:\s*\r?\n\r?\n?/, "");
  const lines = value.split(/\r?\n/);
  const isReworkNote = (line?: string) => line?.startsWith("Modifying the task of a node marked completed or awaiting_integration re-runs that node in a fresh session") ||
    line?.startsWith("Modifying a completed node's task re-runs that node in a fresh session");
  const hasWorkspace = lines[0]?.startsWith("You are now at ");
  if (hasWorkspace && lines[0].includes("'s workspace.") && lines[1] === "") {
    let index = 2;
    if (isReworkNote(lines[index])) {
      index++;
      if (lines[index] === "") index++;
    }
    return lines.slice(index).join("\n");
  }
  if (isReworkNote(lines[0]) && lines[1] === "") {
    return lines.slice(2).join("\n");
  }

  // Earlier follow-ups prefixed the user text with a node status list.
  const statusStart = value.startsWith("Current graph node status:")
    ? 0
    : hasWorkspace && lines[1] === "Current graph node status:"
      ? 1
      : -1;
  if (statusStart < 0) return value;

  let index = statusStart + 1;
  // Historical prompts put the rework/published notice before the status list.
  while (isReworkNote(lines[index]) || lines[index]?.startsWith("Already published in this run:")) index++;
  while (index < lines.length && /^- .+:\s*\S/.test(lines[index])) index++;
  // The blank line ends the list. Only the optional one-shot rework note
  // follows it; a `- label: text` line from here on is the user's instruction.
  if (lines[index] === "") {
    index++;
    if (isReworkNote(lines[index])) {
      index++;
      if (lines[index] === "") index++;
    }
  }
  return lines.slice(index).join("\n");
}

const sourceMarker = '{"type":"pi_n_planning_source"';

/** Only an explicit zero byte start identifies an opening. A marker without
 * an offset is still an attempt boundary in older saved transcripts. */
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
export function* plannerUserFrames(lines: readonly string[], receipts?: LegacyPlannerReceipts, source?: string) {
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
    const message = restoreLegacyPlannerMessage(event.message, source ? receipts?.[source] : undefined);
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
    const steerId = plannerMessageSteerId(message);
    yield { line, segmentStart, source, opening: opening && !steerId, timestamp, content: message.content, steerId,
      type: event.type, id: message.id };
    opening = false;
  }
}

/** An isolated end on a tail page still owns a turn. */
export function* plannerUserRows(lines: readonly string[], receipts?: LegacyPlannerReceipts, source?: string) {
  const started = new Set<string>();
  let pendingStart = false;
  let segment = -1;
  for (const row of plannerUserFrames(lines, receipts, source)) {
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
