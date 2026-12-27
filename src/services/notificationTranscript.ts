import type { Execution, Snapshot, TranscriptItem } from "../types";
import { utf8Bytes } from "../lib/BoundedLruCache";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "./transcriptParser";
import { runCompletionEvidence } from "./runCompletion";

export type OutputSource =
  | { kind: "execution"; execution: Execution; role: "worker" | "merger" }
  | { kind: "planning"; planningId: string };

/** Only the designated reply can supply text. A missing/unreadable reply
 * leaves the caller with the generic notification, never another agent. */
export function selectFinalOutputSources(snapshot: Snapshot | null): OutputSource[] {
  if (!snapshot) return [];
  const source = runCompletionEvidence(snapshot)?.source;
  if (!source) return [];
  if (source.kind === "planning") return [source];
  const matches = (row: Execution) => row.id === source.executionId;
  const worker = snapshot.executions.find(matches);
  if (worker) return [{ kind: "execution", execution: worker, role: "worker" }];
  const merger = snapshot.mergers?.find(matches);
  return merger ? [{ kind: "execution", execution: merger, role: "merger" }] : [];
}

/** Read only the final visible assistant reply from a notification tail. */
export function extractLastAssistantTextFromTranscript(content: string, leadingFragment = false, source?: OutputSource): string {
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
    singleSource: true,
    showUserTurns: true,
    skipFirstUser: false,
  });
  // Runtime::finish appends a prose suffix to completed workers. If the
  // entire window starts inside it, even a valid message_end can be an example.
  // Planner and Merger logs are JSONL and have no such terminal delimiter.
  if (source?.kind === "execution" && source.role === "worker" && !state.inFinalResponse &&
      (leadingFragment || (source.execution.outputBytes ?? 0) > utf8Bytes(content))) return "";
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
