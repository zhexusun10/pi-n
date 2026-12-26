import type { ChatMessage } from "../../../types";
import type { ConversationExecution, ConversationTurnShape } from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { inlineSteerKey, isExecutionSteer, nodeInstructionText, requestKey } from "../../../lib/steerDelivery";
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
  const markers = new Map(live.map(marker => [marker.requestId ? requestKey(marker.executionId, marker.requestId) : marker.key, marker]));
  const byExecution = new Map<string, ChatMessage[]>();
  for (const turn of turns) {
    for (const message of turn.steerMessages ?? []) {
      if (!isExecutionSteer(message)) continue;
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
      const { steerRequestId: requestId, images, files, inlineSteerOrdinal } = message;
      const text = message.steerRequestId ? message.text.trim() : nodeInstructionText(message.text);
      if (requestId) data.inlineUserTurnRequestIds.push(requestId);
      else if (text || images?.length) data.inlineUserTurnTexts.push(text);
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
    const messages = byExecution.get(exec.id) ?? [];
    const fallbackSteers = messages.map(steer => {
      const key = inlineSteerKey(steer);
      const live = key ? markers.get(key) : undefined;
      return { steer, position: steerFallbackPosition(steer, windows, running, expanded, live) };
    });
    return { transcript, fallbackSteers };
  };
}
