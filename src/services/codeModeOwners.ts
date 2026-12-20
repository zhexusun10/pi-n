import type { TranscriptItem } from "../types";

/** Resolve complete parent chains before rendering or settling a turn. A
 * result-only page may contain a grandchild before both its ancestors. */
export function codeModeOwners(rows: TranscriptItem[], boundaries?: ReadonlySet<number>) {
  const nested = new Map<number, number>();
  const resolve = (start: number, end: number, acrossTurns: boolean) => {
    if (end - start < 2) return;
    const calls = new Map<string, number>();
    for (let index = start; index < end; index++) {
      const row = rows[index];
      // A repeated ID, even on another type of tool, is not a safe parent.
      if (row.type === "tool_call" && row.toolCallId) {
        calls.set(row.toolCallId, calls.has(row.toolCallId) ? -1 : index);
      }
    }
    const owners = new Map<string, number>();
    const descendants = new Map<string, number[]>();
    for (let index = start; index < end; index++) {
      const row = rows[index];
      if (row.type !== "tool_call" || (row.toolCallId && calls.get(row.toolCallId) !== index)) continue;
      if (row.parentToolCallId && row.toolName !== "codemode") {
        const children = descendants.get(row.parentToolCallId) ?? [];
        children.push(index);
        descendants.set(row.parentToolCallId, children);
      } else if (row.toolName === "codemode" && row.toolCallId && !row.parentToolCallId &&
                 (!acrossTurns || row.toolDelivery === "background")) {
        owners.set(row.toolCallId, index);
        for (const recorded of row.codeModeChildren ?? []) {
          if (!calls.has(recorded.id)) owners.set(recorded.id, index);
        }
      }
    }
    // Map iteration visits newly inserted descendants in turn. Cycles and
    // orphaned chains are never reached from a known root.
    for (const [id, owner] of owners) {
      for (const index of descendants.get(id) ?? []) {
        const row = rows[index];
        if (rows[owner].source !== row.source || rows[owner].executionId !== row.executionId) continue;
        nested.set(index, owner);
        if (row.toolCallId) owners.set(row.toolCallId, owner);
      }
    }
  };

  // Keep IDs local to each user turn. Only explicitly backgrounded scripts
  // can reach across a steer, and never across a revision or divider.
  let turn = 0, revision = 0, hasBackground = false;
  for (let index = 0; index <= rows.length; index++) {
    const row = rows[index];
    const boundary = !row || boundaries?.has(index) || row.type === "divider";
    if (boundary || row.role === "user") {
      resolve(turn, index, false);
      if (boundary) {
        if (hasBackground && revision < turn) resolve(revision, index, true);
        revision = index;
        hasBackground = false;
      }
      turn = index;
    }
    if (row?.toolName === "codemode" && row.toolDelivery === "background") hasBackground = true;
  }
  return nested;
}

export function isActiveCodeModeScript(item: TranscriptItem) {
  return item.toolName === "codemode" && item.toolDelivery === "background" && item.status === "background";
}
