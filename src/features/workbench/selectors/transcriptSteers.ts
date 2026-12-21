import type { ChatMessage } from "../../../types";
import type { ConversationExecution, ConversationTurnShape } from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { inlineSteerKey, nodeInstructionText } from "../../../lib/steerDelivery";
import { steerFallbackPosition,
  type InlineSteerAttachment, type InlineUserTurnWindow, type LiveSteerMarker } from "../../../lib/pendingSteers";
import { retainedExecutionSteers } from "./conversationProjection";

interface TranscriptSteers {
  inlineUserTurnTexts: string[];
  inlineUserTurnRequestIds: string[];
  inlineSteerAttachments: InlineSteerAttachment[];
  liveSteers: LiveSteerMarker[];
}

export type SteersForExecution = (execution: ConversationExecution, expanded: boolean) => {
  transcript: TranscriptSteers;
  fallbackSteers: { steer: ChatMessage; position: "before" | "after" | null }[];
};

/** Direct and graph views use the same transcript identities. Index the stable
 * part separately: a window loading or expanding only changes fallback rows. */
export function indexTranscriptSteers(index: ExecutionEventIndex, turns: ConversationTurnShape[], live: LiveSteerMarker[]) {
  const markers = new Map(live.map(marker => [marker.key, marker]));
  const byExecution = new Map<string, ChatMessage[]>();
  for (const turn of turns) {
    for (const message of turn.steerMessages ?? []) {
      if (!message.executionId) continue;
      const list = byExecution.get(message.executionId);
      if (list) list.push(message);
      else byExecution.set(message.executionId, [message]);
    }
    for (const execution of turn.executions) {
      if (execution.historyEndOffset !== undefined) byExecution.set(execution.id, retainedExecutionSteers(index, execution));
    }
  }
  const transcripts = new Map<string, TranscriptSteers>();
  const empty: TranscriptSteers = { inlineUserTurnTexts: [], inlineUserTurnRequestIds: [], inlineSteerAttachments: [], liveSteers: [] };
  for (const [id, messages] of byExecution) {
    const data: TranscriptSteers = { inlineUserTurnTexts: [], inlineUserTurnRequestIds: [], inlineSteerAttachments: [], liveSteers: [] };
    for (const message of messages) {
      const { steerRequestId: requestId, images, files, inlineSteerOrdinal = 0 } = message;
      const text = nodeInstructionText(message.text);
      if (text || images?.length) data.inlineUserTurnTexts.push(text);
      if (requestId) data.inlineUserTurnRequestIds.push(requestId);
      if (requestId || images?.length || (text && files?.length)) {
        data.inlineSteerAttachments.push({ requestId, text, images, files, inlineSteerOrdinal });
      }
      const key = inlineSteerKey(message);
      const marker = key && markers.get(key);
      if (marker) data.liveSteers.push(marker);
    }
    transcripts.set(id, data);
  }
  return (exec: ConversationExecution, expanded: boolean, windows: Record<string, InlineUserTurnWindow>, loading: ReadonlySet<string>) => {
    const transcript = transcripts.get(exec.id) ?? empty;
    const running = exec.status === "running";
    if (exec.historyEndOffset !== undefined || (!running && expanded && loading.has(exec.id) && !windows[exec.id])) {
      return { transcript, fallbackSteers: [] };
    }
    const stopped = !running && index.stopped.has(exec.id);
    const fallbackSteers = (byExecution.get(exec.id) ?? []).map(steer => {
      const status = index.receiptFor(steer)?.status;
      // Only unread queue entries return to the composer on pause. Keep other receipts visible.
      const hide = stopped && (!status || status === "queued" || status === "consumed");
      const key = inlineSteerKey(steer);
      return { steer, position: steerFallbackPosition(steer, windows, running, expanded, key ? markers.get(key) : undefined, hide) };
    });
    return { transcript, fallbackSteers };
  };
}
