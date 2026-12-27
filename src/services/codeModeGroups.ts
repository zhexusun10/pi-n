import { TRANSCRIPT } from "../../engine/contracts/execution.generated";
import type { TranscriptItem } from "../types";
import { codeModeOwners } from "./codeModeOwners";
import { truncateToolArgs } from "./toolOutput";

/** Pi saves only a bounded call record in a session, without successful tool
 * results. Never infer file changes or manufacture output from that record. */
export function recordedNestedTools(message: {
  toolCallId: string; toolName?: string; nestedCalls?: unknown; details?: { backgroundStatus?: string };
}): TranscriptItem[] | undefined {
  const { toolCallId: parent, nestedCalls: record } = message;
  if (!parent || !record || typeof record !== "object" || !("calls" in record) || !Array.isArray(record.calls)) return;
  const launch = message.toolName === "codemode" && message.details?.backgroundStatus === "launched";
  const calls = new Map<string, TranscriptItem>();
  for (const call of record.calls.slice(0, TRANSCRIPT.payload.maxCalls)) {
    if (typeof call?.id !== "string" || !call.id || call.id === parent || typeof call.name !== "string") continue;
    // Pi snapshots a background script at launch. Unfinished calls are not
    // interruptions, but a fork may end here with real errors already known.
    if (launch && call.status === "unfinished") continue;
    const args = truncateToolArgs(call.arguments);
    const directParent = call.id.startsWith(parent + "/") ? call.id.slice(0, call.id.lastIndexOf("/")) : parent;
    calls.set(call.id, {
      type: "tool_call", id: call.id, toolCallId: call.id, parentToolCallId: directParent,
      toolName: call.name, args: args.args,
      argsTruncated: !!(args.truncated || call.argsTruncated || call.argumentsBytes),
      status: call.status === "ok" ? "success" : call.status === "error" ? "error" : "interrupted",
      durationMs: typeof call.durationMs === "number" ? call.durationMs : undefined,
      result: typeof call.error === "string" ? call.error : undefined,
    });
  }
  return calls.size ? [...calls.values()] : undefined;
}

function hasRecordedRows(item: TranscriptItem) {
  const calls = item.codeModeCalls;
  return calls?.issues?.length || calls?.models?.length || calls?.tools?.length || calls?.descendants?.length;
}

function withRecordedRows(script: TranscriptItem, children: TranscriptItem[]) {
  const rows = withDirectCalls(script, children);
  const descendants = script.codeModeCalls?.descendants;
  if (!script.toolCallId || !descendants?.length) return rows;
  // Pi's recorder is in start order. A parent precedes its children; never
  // replace a richer launch snapshot or a live event with a summary.
  const seen = new Set(rows.map(row => row.toolCallId));
  for (const call of descendants) {
    const id = script.toolCallId + "/" + call.path;
    const parent = id.slice(0, id.lastIndexOf("/"));
    if (seen.has(id) || !seen.has(parent)) continue;
    seen.add(id);
    rows.push({ type: "tool_call", id, toolCallId: id, parentToolCallId: parent, toolName: call.name,
      status: call.status === "ok" ? "success" : "error", durationMs: call.durationMs });
  }
  return rows;
}

function withDirectCalls(script: TranscriptItem, children: TranscriptItem[]) {
  const summary = script.codeModeCalls;
  if (!summary || !hasRecordedRows(script)) return children;
  const { issues = [], models = [], tools = [] } = summary;
  // The launch snapshot and terminal report can overlap. Match dispatched
  // calls by ordinal, including failures, without replacing richer live rows.
  const direct = children.filter(child => child.parentToolCallId === script.toolCallId);
  const missing = summary.total - direct.length;
  if (missing <= 0) return children;
  // The terminal report overlaps the launch snapshot. Keep any recorded
  // arguments or real execution output, even for repeated calls to one tool.
  const seen = new Set(children.map(child => child.toolCallId ?? child.id));
  const missingTools = tools.filter(row => !seen.has(`${script.toolCallId}/${row.ordinal}`));
  const successes = [...models, ...missingTools].slice(0, missing);
  const failures = direct.filter(hasCallIssue).length;
  const limit = Math.max(0, Math.min(missing - successes.length, summary.failed - failures));
  // An aborted sandbox can snapshot a /? cancellation while its real
  // child is still running (or eventually succeeds). Match by name and
  // multiplicity before spending a missing slot on a placeholder.
  let unresolved = issues.filter(row => !row.ordinal || !seen.has(`${script.toolCallId}/${row.ordinal}`));
  if (limit > 0 && unresolved.length > limit) {
    const dispatched = new Map<string, number>();
    for (const { toolName } of direct) {
      if (toolName) dispatched.set(toolName, (dispatched.get(toolName) ?? 0) + 1);
    }
    let duplicates = unresolved.length - limit;
    unresolved = unresolved.filter(issue => {
      const count = dispatched.get(issue.name);
      if (!duplicates || !count || issue.ordinal || issue.status !== "cancelled") return true;
      dispatched.set(issue.name, count - 1);
      duplicates--;
      return false;
    });
  }
  const records = [...successes, ...unresolved.slice(0, limit)].sort((a, b) => a.index - b.index);
  const merged: TranscriptItem[] = [];
  let cursor = 0, position = 0;
  for (const row of records) {
    const id = "ordinal" in row && row.ordinal ? `${script.toolCallId}/${row.ordinal}` : `${script.toolCallId}/?/${row.index}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // Insert after the preceding direct calls, before any trailing
    // grandchildren. Only direct calls occupy script launch positions.
    while (cursor < children.length && position < row.index) {
      const child = children[cursor++];
      merged.push(child);
      if (child.parentToolCallId === script.toolCallId) position++;
    }
    position++;
    merged.push({
      type: "tool_call", id, toolCallId: id, parentToolCallId: script.toolCallId,
      toolName: row.name, status: row.status === "ok" ? "success" : row.status === "error" ? "error" : "interrupted",
      result: row.status === "ok" ? undefined : row.error, durationMs: row.durationMs,
    });
  }
  return merged.concat(children.slice(cursor));
}

/** Nest visible child cards without changing the flat parser state. */
export function groupCodeModeCalls(rows: TranscriptItem[], starts = new Map<string, number>()) {
  if (!rows.some(row => row.type === "tool_call" && (row.parentToolCallId || hasRecordedRows(row)))) return { rows, starts };

  const boundaries = new Set(starts.values());
  const nested = codeModeOwners(rows, boundaries);
  const children = new Map<number, Map<string, TranscriptItem>>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const parentIndex = nested.get(index);
    if (parentIndex === undefined) {
      if (hasRecordedRows(row) && !children.has(index)) {
        children.set(index, new Map(row.codeModeChildren?.map(child => [child.id, child])));
      }
      continue;
    }
    const parent = rows[parentIndex];
    const group = children.get(parentIndex) ?? new Map(parent.codeModeChildren?.map(child => [child.id, child]));
    // Prefer actual results and ranges. A validation failure may carry
    // its measured duration only in the session record.
    const key = row.toolCallId ?? row.id;
    const receipt = group.get(key);
    group.set(key, receipt ? {
      ...row,
      durationMs: row.durationMs ?? receipt.durationMs,
      ...(row.result === undefined ? { status: receipt.status, result: receipt.result } : {}),
      ...(receipt.args && !Object.keys(row.args ?? {}).length
        ? { args: receipt.args, argsTruncated: receipt.argsTruncated } : {}),
    } : row);
    children.set(parentIndex, group);
  }

  if (!children.size) return { rows, starts };
  const visible: TranscriptItem[] = [];
  const offsets = new Map<number, number>();
  for (let index = 0; index < rows.length; index++) {
    if (boundaries.has(index)) offsets.set(index, visible.length);
    if (nested.has(index)) continue;
    const group = children.get(index);
    visible.push(group ? { ...rows[index], codeModeChildren: withRecordedRows(rows[index], [...group.values()]) } : rows[index]);
  }
  offsets.set(rows.length, visible.length);
  return {
    rows: visible,
    starts: starts.size ? new Map([...starts].map(([source, index]) => [source, offsets.get(index) ?? index])) : starts,
  };
}

export function hasCallIssue(child: TranscriptItem) {
  return Boolean(child.isError || child.status === "error" || child.status === "interrupted");
}

/** A script can be finished while a background command is still running.
 * A historical page can also have the total but only some of its child events. */
export function codeModeActivity(item: TranscriptItem) {
  const children = item.codeModeChildren ?? [];
  let running = 0;
  let issues = 0;
  for (const child of children) {
    if (child.status === "running") running++;
    else if (hasCallIssue(child)) issues++;
  }
  return {
    total: Math.max(item.codeModeCalls?.total ?? 0, children.length),
    failed: Math.max(item.codeModeCalls?.failed ?? 0, issues),
    running,
  };
}
