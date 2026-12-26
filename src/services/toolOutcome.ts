// One tool-result reducer for Planner events, display logs and Pi branch
// messages. Paging adds source ranges, never a different terminal decision.
import type { TranscriptItem } from "../types";
import { settledFileActivity } from "./fileChangeActivity";
import { codeModeSummary, toolNameUpdate } from "./toolCallUpdates";
import { toolOutputPreview, toolReadImage, toolResultTruncated } from "./toolOutput";

export interface ToolEnd {
  toolCallId?: string;
  toolName?: string;
  parentToolCallId?: string;
  isError?: boolean;
  durationMs?: number;
  result?: {
    piNResultBody?: boolean;
    content?: unknown;
    details?: Parameters<typeof codeModeSummary>[1] & {
      exitCode?: number | null;
      bashStatus?: TranscriptItem["bashStatus"];
      backgroundStatus?: unknown;
      piNOutputStart?: number;
      piNOutputEnd?: number;
      truncation?: { truncated?: boolean };
      piNCreatedFile?: boolean;
    };
  };
}

// Ranges hydrate bodies, not verdicts. A receipt and the eventual result
// have the same call ID, but never share a hydration key.
export function toolBody(event: ToolEnd, knownName?: string) {
  const toolName = toolNameUpdate(knownName, event.toolName);
  const result = event.result;
  const details = result?.details;
  const phase = toolName === "bash" || toolName === "codemode" ? details?.backgroundStatus : undefined;
  const receipt = phase === "launched";
  const { text } = toolOutputPreview(result?.content);
  const truncated = !receipt && toolResultTruncated(details, text);
  const kind: NonNullable<TranscriptItem["toolBodyKind"]> = receipt ? "receipt" : result?.piNResultBody ? "message" : "result";
  let codeModeOutput: TranscriptItem["codeModeOutput"];
  if (toolName === "codemode" && result?.content !== undefined && !receipt) {
    const start = details?.piNOutputStart;
    const end = details?.piNOutputEnd ?? text.length;
    if (start !== undefined && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= 0 && start <= end && end <= text.length) {
      codeModeOutput = [start, end];
    } else if (start === undefined && !phase && !result.piNResultBody &&
        (details?.piNCalls || Array.isArray(details?.calls)) &&
        Array.isArray(result.content) && result.content.length > 1) {
      // Older native results still have separate report and output blocks.
      // Leave a single flattened or replaced block intact.
      const first = result.content[0];
      if (first?.type === "text" && typeof first.text === "string") {
        codeModeOutput = [Math.min(first.text.length + 1, text.length), text.length];
      }
    }
  }
  return { toolName, phase, kind, text, truncated, codeModeOutput };
}

export function toolOutcome(event: ToolEnd, knownName?: string) {
  const { toolName, phase, kind, text, truncated, codeModeOutput } = toolBody(event, knownName);
  const receipt = kind === "receipt";
  const { result } = event;
  const details = result?.details;
  const exitCode = typeof details?.exitCode === "number" ? details.exitCode : null;
  // isError is the engine's verdict. Process metadata and nested diagnostics
  // may explain it, but must not replace it. Stops have no delivered result.
  const failed = phase !== "stopped" && event.isError === true;

  function keepsBody(item: TranscriptItem) {
    return (receipt && !!item.toolBodyKind) || (kind === "result" && item.toolBodyKind === "message");
  }

  function apply(item: TranscriptItem, evidence: unknown = event, nested?: TranscriptItem[]): TranscriptItem {
    const toolDelivery = phase ? "background" : item.toolDelivery ?? "inline";
    if (kind === "message" && item.toolBodyKind === "result") {
      // A message_end replacement updates the body, not the verdict or file evidence.
      return { ...item, toolBodyKind: kind, result: text, codeModeOutput, truncated, subcommandWarning: undefined,
        readImage: item.status === "success" ? toolReadImage(toolName, result?.content) : undefined };
    }
    // A delayed receipt can supply launch metadata but never replace a
    // terminal result or its hydration range, even if the result is empty.
    if (keepsBody(item)) {
      return { ...item, toolDelivery, codeModeChildren: item.codeModeChildren ?? nested };
    }
    const status = phase === "stopped" ? "interrupted" : failed ? "error" : receipt ? "background" : "success";
    const codeModeCalls = codeModeSummary(toolName, details);
    return {
      ...item, toolName, toolDelivery,
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      ...(codeModeCalls ? { codeModeCalls } : {}),
      ...(nested ? { codeModeChildren: nested } : {}),
      ...settledFileActivity(item, toolName, evidence, details?.piNCreatedFile, failed),
      result: text, codeModeOutput, toolBodyKind: kind, exitCode, bashStatus: details?.bashStatus,
      readImage: status === "success" ? toolReadImage(toolName, result?.content) : undefined,
      status, isError: failed, truncated,
      durationMs: status === "background" ? undefined : typeof event.durationMs === "number" ? event.durationMs : item.durationMs,
    };
  }
  return { apply, failed, keepsBody };
}
