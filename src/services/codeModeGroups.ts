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
  for (const call of record.calls.slice(0, 256)) {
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
  return item.codeModeCalls?.issues?.length || item.codeModeCalls?.models?.length;
}

function withRecordedRows(script: TranscriptItem, children: TranscriptItem[]) {
  const summary = script.codeModeCalls;
  if (!summary || !hasRecordedRows(script)) return children;
  const { issues = [], models = [] } = summary;
  // A fork's complete terminal report includes the direct failures already
  // seen at launch. Replace only snapshot rows, never live execution results.
  if (script.backgroundScript && script.codeModeChildren && issues.length && issues.length === summary.failed) {
    const snapshot = new Set(script.codeModeChildren);
    children = children.filter(child => !snapshot.has(child) || child.parentToolCallId !== script.toolCallId ||
      child.status !== "error");
  }
  // A cancelled /? row can also have a real child end after the VM exits.
  // Reserve successful model slots first. Older logs don't have them, so
  // also bound failure placeholders by the outstanding failure count.
  const direct = children.filter(child => child.parentToolCallId === script.toolCallId);
  const missing = summary.total - direct.length;
  if (missing <= 0) return children;
  const failures = direct.filter(hasCallIssue).length;
  const limit = Math.max(0, Math.min(missing - models.length, summary.failed - failures));
  // An aborted sandbox can snapshot a /? cancellation while its real
  // child is still running (or eventually succeeds). Match by name and
  // multiplicity before spending a missing slot on a placeholder.
  let unresolved = issues;
  if (limit > 0 && issues.length > limit) {
    const dispatched = new Map<string, number>();
    for (const { toolName } of direct) {
      if (toolName) dispatched.set(toolName, (dispatched.get(toolName) ?? 0) + 1);
    }
    let duplicates = issues.length - limit;
    unresolved = issues.filter(issue => {
      const count = dispatched.get(issue.name);
      if (!duplicates || !count || issue.status !== "cancelled") return true;
      dispatched.set(issue.name, count - 1);
      duplicates--;
      return false;
    });
  }
  const records = [...models.slice(0, missing), ...unresolved.slice(0, limit)].sort((a, b) => a.index - b.index);
  const merged = children.slice();
  for (const row of records) {
    const id = `${script.toolCallId}/?/${row.index}`;
    if (children.some(child => child.id === id)) continue;
    merged.splice(row.index, 0, {
      type: "tool_call", id, toolCallId: id, parentToolCallId: script.toolCallId,
      toolName: row.name, status: row.status === "ok" ? "success" : row.status === "error" ? "error" : "interrupted",
      result: row.status === "ok" ? undefined : row.error, durationMs: row.durationMs,
    });
  }
  return merged;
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
  return Boolean(child.isError || child.status === "error" || child.status === "interrupted" ||
    (typeof child.exitCode === "number" && child.exitCode !== 0));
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
