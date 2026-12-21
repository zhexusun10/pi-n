import type { GraphEvent } from "../types";
import { plannerDeliveries } from "../lib/steerDelivery";
import { isQueueRequestId, restoreLegacyPlannerMessage, stripPiImageDimensionHints, type LegacyPlannerSteers } from "../../engine/contracts/planner-steer";

export { restoreLegacyPlannerMessage, stripPiImageDimensionHints, type LegacyPlannerSteers };

const piSkillExpansion = /^<skill name="([^"]+)" location="[^"]+">[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*))?$/;

/** Match a normalized transcript user turn against requested inline steer texts,
 * collapsing Pi's `<skill ...>` expansion back to `/skill:<name>` when needed. */
export function matchRequestedUserTurn(display: string, requested?: readonly string[]): string | null {
  if (!requested) return display;
  if (requested.includes(display)) return display;
  const skill = display.match(piSkillExpansion);
  if (!skill) return null;
  const args = skill[2]?.trim();
  const command = args ? `/skill:${skill[1]} ${args}` : `/skill:${skill[1]}`;
  return requested.includes(command) ? command : null;
}

export type LegacyPlannerReceipts = Readonly<Record<string, LegacyPlannerSteers>>;

/** The old adapter copied marker text into piNRequestId for ordinary RPC
 * prompts too. Only the owning attempt's durable submission and consumption
 * confirm a legacy delivery. Keep the same bounds as session recovery. */
export function legacyPlannerReceipts(events: readonly GraphEvent[]): LegacyPlannerReceipts | undefined {
  if (!events.some(event => event.type === "planner_steer_submitted" && !event.receipt_in_metadata)) return;
  const receipts: Record<string, Record<string, [number, number]>> = Object.create(null);
  for (const [id, { submission, receipt, status }] of plannerDeliveries(events)) {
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

/** Read complete Planner user rows after paging has joined raw JSONL bytes.
 * A start/end pair counts once and each revision restarts the pairing. */
export function* plannerUserRows(lines: readonly string[], receipts?: LegacyPlannerReceipts) {
  const started = new Set<string>();
  let pendingStart = false;
  let segmentStart = 0;
  let source: string | undefined;
  let opening = false;
  let bounds: LegacyPlannerSteers | undefined;
  for (const [line, raw] of lines.entries()) {
    if (raw.startsWith('{"type":"pi_n_planning_source"')) {
      pendingStart = false;
      started.clear();
      segmentStart = line;
      source = undefined;
      opening = false;
      try {
        const marker = JSON.parse(raw);
        if (typeof marker.planningId === "string") source = marker.planningId;
        opening = !!source && marker.startOffset === 0;
      } catch { /* An incomplete source cannot establish a delivery. */ }
      bounds = source ? receipts?.[source] : undefined;
      continue;
    }
    if (!raw.includes('"user"') && !(opening && raw.includes('"assistant"'))) continue;
    let event;
    try { event = JSON.parse(raw); }
    catch { continue; } // A paged or live line may still be incomplete.
    if (!["message_start", "message_end", "message"].includes(event?.type)) continue;
    // A resumed attempt may start with a reply. As in planner_user_frames,
    // a later extension user cannot be that attempt's opening.
    if (event.message?.role === "assistant") opening = false;
    if (event.message?.role !== "user") continue;
    const message = restoreLegacyPlannerMessage(event.message, bounds);
    const id = message.id;
    if (event.type === "message_end") {
      if (pendingStart || (id && started.has(id))) {
        pendingStart = false;
        continue;
      }
    } else if (event.type === "message_start") {
      pendingStart = true;
      if (id) started.add(id);
    } else pendingStart = false;
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
    const steerId = plannerMessageSteerId(message);
    yield { line, segmentStart, source, opening: opening && !steerId, timestamp, content: message.content, steerId };
    opening = false;
  }
}
