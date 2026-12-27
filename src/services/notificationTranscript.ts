import type { Execution, Snapshot, TranscriptItem } from "../types";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "./transcriptParser";
import { runCompletionEvidence } from "./runCompletion";

export type OutputSource =
  | { kind: "execution"; execution: Execution }
  | { kind: "planning"; planningId: string };

/** Only the designated reply can supply text. A missing/unreadable reply
 * leaves the caller with the generic notification, never another agent. */
export function selectFinalOutputSources(snapshot: Snapshot | null): OutputSource[] {
  if (!snapshot) return [];
  const source = runCompletionEvidence(snapshot)?.source;
  if (!source) return [];
  if (source.kind === "planning") return [source];
  const matches = (row: Execution) => row.id === source.executionId;
  const execution = snapshot.executions.find(matches) ?? snapshot.mergers?.find(matches);
  return execution ? [{ kind: "execution", execution }] : [];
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
    showUserTurns: true,
    skipFirstUser: false,
  });
  for (let i = parsed.currentItems.length - 1; i >= 0; i -= 1) {
    const item = parsed.currentItems[i];
    // A tail can span multiple turns. Never headline an earlier answer.
    if (item.role === "user") break;
    // Use the same completed reply as the transcript, not a tool preamble or raw stdout.
    if (item.reply) return item.reply.text;
    if (item.finalResponseCopy && item.content?.trim()) return item.content.trim();
  }
  return "";
}
