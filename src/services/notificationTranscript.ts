import type { Execution, Snapshot, TranscriptItem } from "../types";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "./transcriptParser";
import { inactiveConversationExecutions } from "../lib/runPhase";
import { runCompletionEvidence } from "./runCompletion";
import { completePlannerAnswer, plannerBranch, type PlannerBranch } from "../lib/plannerHistory";

export type OutputSource =
  | { kind: "execution"; execution: Execution }
  | { kind: "planning"; planningId: string };

function executionTimestamp(execution: Execution): number {
  return execution.completedAt ?? execution.startedAt ?? 0;
}

function parseTimestampMs(raw?: string | number | null): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** A retained prefix is useful history but no longer a completed answer.
 * Never read its discarded end as a fallback for a different agent. */
function fallbackPlanningId(snapshot: Snapshot, branch: PlannerBranch) {
  const id = snapshot.planning?.planningId || snapshot.planningId;
  if (!id || (snapshot.planning?.status && snapshot.planning.status !== "success")) return;
  if (completePlannerAnswer(branch, id)) return id;
}

/** The event that earned the notification selects the primary answer.
 * Only lightweight snapshots lacking a terminal source need clock ordering. */
export function selectFinalOutputSources(snapshot: Snapshot | null): OutputSource[] {
  if (!snapshot) return [];
  const branch = plannerBranch(snapshot);
  const source = runCompletionEvidence(snapshot, branch)?.source;
  const superseded = inactiveConversationExecutions(snapshot);
  let execution: Execution | undefined;
  for (const attempts of [snapshot.executions, snapshot.mergers]) {
    for (const attempt of attempts ?? []) {
      if (superseded.has(attempt.id) || attempt.status !== "completed") continue;
      if (source?.kind === "execution") {
        if (attempt.id === source.executionId) execution = attempt;
      } else if (!execution || executionTimestamp(attempt) >= executionTimestamp(execution)) {
        execution = attempt;
      }
    }
  }
  const planningId = source?.kind === "planning" ? source.planningId : fallbackPlanningId(snapshot, branch);
  const sources: OutputSource[] = [];
  if (execution) sources.push({ kind: "execution", execution });
  if (planningId) {
    const planning: OutputSource = { kind: "planning", planningId };
    const primary = source ? source.kind === "planning" :
      snapshot.phase === "awaiting_approval" || !execution || Math.max(
        parseTimestampMs(snapshot.planning?.roles?.planner?.lastEvent),
        parseTimestampMs(snapshot.planning?.createdAt),
      ) > executionTimestamp(execution);
    if (primary) sources.unshift(planning);
    else sources.push(planning);
  }
  return sources;
}

/** Read only the final visible assistant reply from a notification tail. */
export function extractLastAssistantTextFromTranscript(content: string, leadingFragment = false): string {
  if (!content || !content.trim()) return "";
  const lines = content.split("\n");
  const items: TranscriptItem[] = [];
  const pendingTools = new Map<string, TranscriptItem>();
  const state: ParseTranscriptChunkState = {
    source: "notify",
    byteOffset: 0,
    leadingFragment,
    inTagThinking: false,
    inFinalResponse: false,
    finalResponseSuppressed: false,
    seenFirstUser: false,
    pendingUserStart: false,
    assistantStartIndex: 0,
    userMessageStarts: new Set(),
    compacting: false,
  };
  const parsed = parseTranscriptChunkLines(lines, items, pendingTools, state, {
    showUserTurns: false,
    skipFirstUser: true,
  });
  for (let i = parsed.currentItems.length - 1; i >= 0; i -= 1) {
    const item = parsed.currentItems[i];
    if (
      item.type === "text" &&
      item.role === "assistant" &&
      !item.isError &&
      item.status !== "error" &&
      typeof item.content === "string" &&
      item.content.trim()
    ) {
      return item.content.trim();
    }
  }
  return "";
}
