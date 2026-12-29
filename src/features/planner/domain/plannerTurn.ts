import { TRANSCRIPT } from "../../../../engine/contracts/execution.generated";
import { revokeDecisions } from "../../../lib/runCapabilities";
import type { PlanStreamEvent, PlannerAgentEvent, Snapshot } from "../../../types";
import { closeThinkingItems, finishThinkingTags, visitThinkingTagDelta, type ThinkingTagState } from "../../../services/thinkingTranscript";
import { plannerMessageSteerId } from "../../../services/plannerText";
import { toolNameUpdate } from "../../../services/toolCallUpdates";
import { toolReadImage } from "../../../services/toolOutput";
import type { ToolEnd } from "../../../services/toolOutcome";
import {
  applyPlannerAssistantMessageEnd, applyPlannerCompaction, applyPlannerEntryAppended, applyPlannerExtensionError,
  applyPlannerTextDelta, applyPlannerThinkingUpdate, applyPlannerToolCallUpdate,
  applyPlannerToolExecutionEnd, applyPlannerToolExecutionStart, applyPlannerUserMessageStart, settlePlannerTurn,
  type PlannerStreamState,
} from "../../../services/plannerStream";

type Update<T> = (previous: T) => T;
const RecordType = TRANSCRIPT.records;
const DeltaType = TRANSCRIPT.delta.types;

type PreviewEvent = Extract<PlanStreamEvent, { type: "planner" | "graph_preview" }>;
interface TurnEffects {
  stream?: Update<PlannerStreamState>;
  immediate?: boolean;
  firstText?: boolean;
  preview?: Update<Snapshot>;
}

function planning(previous: PlannerStreamState): PlannerStreamState {
  return previous.stage === "planning" ? previous : { ...previous, stage: "planning" };
}

/** Consume wire order synchronously. Only the returned state transforms can
 * be batched; they never read from the mutable cursor of a later event. */
export function createPlannerTurn() {
  const pending = new Map<string, Record<string, unknown>>();
  const tags: ThinkingTagState = { inTagThinking: false };
  let previewCursor = 0;
  let firstReply = true;

  function afterText(update: Update<PlannerStreamState>, terminalContent?: unknown): TurnEffects {
    let stream = update;
    finishThinkingTags(tags, (chunk, thinking) => {
      stream = prev => update(applyPlannerTextDelta(prev, thinking ? chunk : "", thinking ? "" : chunk, false));
    }, terminalContent);
    return { immediate: true, stream };
  }

  function consume(event: PlannerAgentEvent | undefined): TurnEffects {
    switch (event?.type) {
      case RecordType.ExtensionError:
        return { immediate: true, stream: prev => applyPlannerExtensionError(prev, event) };
      case RecordType.AgentEnded:
      case RecordType.Settled:
        return afterText(settlePlannerTurn);
      case RecordType.MessageStart: {
        const message = event.message;
        if (message?.role === "user") {
          const id = plannerMessageSteerId(message);
          return afterText(prev => applyPlannerUserMessageStart(prev, message.content, id, message.timestamp));
        }
        if (message?.role === "assistant") {
          firstReply = true;
          pending.clear();
          return afterText(prev => ({ ...prev, items: closeThinkingItems(prev.items), plannerMessageStart: prev.items.length }));
        }
        break;
      }
      case RecordType.MessageDelta: {
        const update = event[TRANSCRIPT.delta.body];
        switch (update?.type) {
          case DeltaType.CallStart:
          case DeltaType.CallEnd: {
            if (update.type === DeltaType.CallEnd) {
              const part = update.toolCall;
              if (part?.id) pending.set(part.id, part.arguments ?? {});
            }
            return { immediate: true, stream: prev => applyPlannerToolCallUpdate(prev, update) };
          }
          case DeltaType.ThinkingStart:
          case DeltaType.Thinking:
          case DeltaType.ThinkingEnd:
            return { stream: prev => applyPlannerThinkingUpdate(prev, update) };
          case DeltaType.Text: {
            // A single coalesced frame may alternate between text and reasoning.
            const parts: { chunk: string; thinking: boolean; active: boolean }[] = [];
            visitThinkingTagDelta(update.delta || "", tags, (chunk, thinking, ended) => {
              parts.push({ chunk, thinking, active: ended ? !thinking : thinking });
            });
            const firstText = firstReply && parts.some(part => !part.thinking && part.chunk.trim());
            if (firstText) firstReply = false;
            return { firstText, stream: prev => {
              let timing = event.piNTiming;
              for (const { chunk, thinking, active } of parts) {
                const visible = !thinking && chunk.trim();
                prev = applyPlannerTextDelta(prev, thinking ? chunk : "", thinking ? "" : chunk, active, visible ? timing : undefined);
                if (visible) timing = undefined;
              }
              return prev;
            } };
          }
        }
        break;
      }
      case RecordType.MessageEnd: {
        if (event.message?.role === "assistant") {
          return afterText(prev => applyPlannerAssistantMessageEnd(prev, event.message, event.piNReceivedAt ?? event.timestamp,
            event.piNTiming), event.message.content);
        }
        // Some streams only deliver the image on a standalone toolResult.
        // Keep an execution_end authoritative when both records are present.
        const message = event.message;
        if (message?.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId &&
            (message.piNResultBody || (Array.isArray(message.content) && message.content.some(part => part?.type === "image")))) {
          const toolCallId = message.toolCallId;
          const args = pending.get(toolCallId) ?? {};
          return { immediate: true, stream: prev => {
            const call = prev.tools.find(item => item.toolCallId === toolCallId);
            if (!message.piNResultBody && call && call.status !== "running") return prev;
            const toolName = toolNameUpdate(call?.toolName, typeof message.toolName === "string" ? message.toolName : undefined);
            if (!message.piNResultBody && !toolReadImage(toolName, message.content)) return prev;
            return applyPlannerToolExecutionEnd(prev, {
              toolCallId, toolName, parentToolCallId: message.parentToolCallId,
              isError: message.isError, result: message, durationMs: message.durationMs,
            } as ToolEnd, args);
          } };
        }
        break;
      }
      case RecordType.JobDetached:
        return { immediate: true, stream: prev => applyPlannerToolExecutionStart(prev, { ...event, toolName: "bash" }) };
      case RecordType.ToolStarted: {
        if (event.toolCallId && event.args) pending.set(event.toolCallId, event.args);
        return { immediate: true, stream: prev => applyPlannerToolExecutionStart(prev, event) };
      }
      case RecordType.ToolOutcome: {
        const { toolCallId } = event;
        if (typeof toolCallId !== "string" || !toolCallId) break;
        const args = event.args ?? pending.get(toolCallId) ?? {};
        pending.delete(toolCallId);
        // A tool result settles its transcript card. The graph only moves
        // when the owning Planner publishes a complete server projection.
        return { immediate: true, stream: prev => applyPlannerToolExecutionEnd(prev, event, args) };
      }
      case RecordType.Compacting:
      case RecordType.Compacted:
      case RecordType.Compaction:
        return { stream: prev => applyPlannerCompaction(prev, event) };
      case RecordType.Entry:
        if (event.entry?.type === "usage") return { stream: prev => applyPlannerEntryAppended(prev, event) };
        break;
    }
    return {};
  }

  return (event: PreviewEvent, previewAllowed: boolean): TurnEffects => {
    if (event.type === "graph_preview") {
      // A repeated callback can arrive after the next committed edit or
      // after work starts. The cursor is scoped to this stream's owner.
      if (event.eventCursor <= previewCursor) return {};
      previewCursor = event.eventCursor;
      if (!previewAllowed) return {};
      return { preview: prev => ({
        ...revokeDecisions(prev), graph: event.graph, previewGraphView: event.graphView, plan: null,
      }) };
    }
    const { stream, ...effects } = consume(event.event);
    return { ...effects, stream: stream ? prev => stream(planning(prev)) : planning };
  };
}
