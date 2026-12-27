import type { TranscriptItem } from "../types";
import { groupCodeModeCalls } from "./codeModeGroups";
import { isActiveCodeModeScript } from "./codeModeOwners";
import { isActivitySummaryError } from "./activitySummary";

export interface ActivitySummaryAnchor {
  toolCallIds: string[];
  itemIds: string[];
  ordinalFromEnd: number;
  image?: boolean;
}

export function activitySummaryAnchor(summaries: TranscriptItem[], index: number): ActivitySummaryAnchor {
  const children = summaries[index].summaryItems ?? [];
  return {
    toolCallIds: children.map(child => child.toolCallId).filter((id): id is string => Boolean(id)),
    itemIds: children.map(child => child.id),
    ordinalFromEnd: summaries.length - 1 - index,
    image: Boolean(children[0]?.readImage),
  };
}

/** Reassociate an expanded summary with its content if streaming changes its
 * presentation ID or regroups neighboring transcript items. Prefer durable
 * tool-call identity, then overlap in the group's child rows, and only then
 * fall back to its position. */
export function matchActivitySummary(
  summaries: TranscriptItem[],
  anchor: ActivitySummaryAnchor,
): TranscriptItem | undefined {
  // A live group may split as its reads settle. Keep the user's disclosure
  // with the other cards, never open a new image by its position alone.
  const eligible = (row: TranscriptItem) =>
    row.type === "activity_summary" && (row.summaryItems?.[0]?.readImage ? anchor.itemIds.length === 1 : !anchor.image);
  const byToolCall = anchor.toolCallIds.length > 0
    ? summaries.find(row => eligible(row) &&
      (row.summaryItems ?? []).some(child => child.toolCallId && anchor.toolCallIds.includes(child.toolCallId)))
    : undefined;
  if (byToolCall) return byToolCall;

  if (anchor.itemIds.length > 0) {
    const itemIds = new Set(anchor.itemIds);
    let best: TranscriptItem | undefined;
    let bestOverlap = 0;
    let tied = false;
    for (const row of summaries) {
      if (!eligible(row)) continue;
      const overlap = (row.summaryItems ?? []).reduce((count, child) => count + Number(itemIds.has(child.id)), 0);
      if (overlap > bestOverlap) {
        best = row;
        bestOverlap = overlap;
        tied = false;
      } else if (overlap > 0 && overlap === bestOverlap) {
        tied = true;
      }
    }
    if (best && !tied) return best;
  }
  const fallback = summaries[summaries.length - 1 - anchor.ordinalFromEnd];
  return anchor.image || fallback?.summaryItems?.[0]?.readImage ? undefined : fallback;
}

export function isCollapsibleTranscriptCard(item: TranscriptItem): boolean {
  if (item.type === "thinking" || item.type === "tool_call" || item.type === "compaction") return true;
  if (item.errorItems?.length) return true;
  return (item.type === "system" || (item.type === "text" && item.role === "assistant")) &&
    Boolean(item.isError || item.status === "error");
}

function collapseTranscriptCards(rows: TranscriptItem[], starts: Map<string, number>, live = false, canPrepend = true, animateNotices = false) {
  const isCard = (item: TranscriptItem) => isCollapsibleTranscriptCard(item) || (animateNotices && item.type === "notice");
  const boundaries = new Set(starts.values());
  const collapsed: TranscriptItem[] = [];
  const collapsedRanges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < rows.length;) {
    if (!isCard(rows[index])) {
      collapsed.push(rows[index++]);
      continue;
    }
    let end = index + 1;
    // Image reads have a one-click preview, independent of adjacent tools.
    if (!rows[index].readImage) {
      while (end < rows.length && !boundaries.has(end) && isCard(rows[end]) && !rows[end].readImage) end++;
    }
    const group = rows.slice(index, end);
    // Expand notices at their original position without splitting the summary
    // that owns the surrounding cards. Notice-only runs have no summary header.
    const summaryCards = animateNotices ? group.filter(item => item.type !== "notice") : group;
    if (summaryCards.length === 0) {
      for (const notice of group) collapsed.push(notice);
      index = end;
      continue;
    }
    const first = summaryCards[0];
    const last = summaryCards[summaryCards.length - 1];
    const hasRunning = summaryCards.some(item => item.status === "running" ||
      isActiveCodeModeScript(item) || item.codeModeChildren?.some(child => child.status === "running"));
    const hasError = summaryCards.some(item => isActivitySummaryError(item));
    const summaryOpen = !first.readImage && end === rows.length && (live || hasRunning);
    // Only a leading settled group that can still grow at the front when older
    // history pages prepend needs to anchor on its trailing item. Every other
    // group (including any transcript starting at byte zero, or an actively
    // live tail) anchors on its leading item so settling or adding tools never
    // renames an expanded strip mid-view.
    // Prefer a stable `toolCallId` when present so upgrading a summary to
    // full output (which changes offset-based `think_`/`err_` IDs) keeps the
    // exact same summary identity.
    const anchorFromEnd = canPrepend && index === 0 && !(end === rows.length && (live || hasRunning));
    const stableTool = anchorFromEnd
      ? [...group].reverse().find(item => item.type === "tool_call" && Boolean(item.toolCallId))
      : group.find(item => item.type === "tool_call" && Boolean(item.toolCallId));
    const anchorId = stableTool?.toolCallId ?? (anchorFromEnd ? last.id : first.id);
    collapsed.push({
      id: first.readImage ? `summary_image:${JSON.stringify([first.source, anchorId])}` : `summary_${anchorId}`,
      type: "activity_summary",
      role: "assistant",
      status: hasRunning ? "running" : hasError ? "error" : "success",
      timestamp: first.timestamp,
      summaryItems: group,
      ...(summaryOpen ? { summaryOpen: true } : {}),
    });
    if (end - index > 1) collapsedRanges.push({ start: index, end });
    index = end;
  }

  if (!collapsedRanges.length) return { rows: collapsed, starts };
  const remappedStarts = new Map([...starts].map(([source, index]) => [source,
    index - collapsedRanges.reduce((removed, range) => removed + (range.end <= index ? range.end - range.start - 1 : 0), 0)]));
  return { rows: collapsed, starts: remappedStarts };
}

/** Preserve mounted `activity_summary` row IDs across live updates, prepends
 * reaching byte zero, and projection upgrades when a group's computed anchor
 * shifts (for example thinking followed by its first tool call, or a leading
 * live group settling). Keeping the existing row ID prevents React from
 * unmounting `ActivitySummaryRow` and losing open child cards or scroll state. */
export function stabilizeActivitySummaryIds(
  rows: TranscriptItem[],
  previousSummaries: readonly TranscriptItem[],
): TranscriptItem[] {
  if (!previousSummaries.length) return rows;
  const prevById = new Map<string, { item: TranscriptItem; toolCallIds: Set<string>; itemIds: Set<string> }>();
  const prevList: Array<{ item: TranscriptItem; toolCallIds: Set<string>; itemIds: Set<string> }> = [];
  for (const prev of previousSummaries) {
    // Single-image rows have a dedicated, stable identity. They must not
    // take the old mixed group's ID (or vice versa) during a live split.
    if (prev.type !== "activity_summary" || prev.summaryItems?.[0]?.readImage) continue;
    const children = prev.summaryItems ?? [];
    const entry = {
      item: prev,
      toolCallIds: new Set(children.map(child => child.toolCallId).filter((id): id is string => Boolean(id))),
      itemIds: new Set(children.map(child => child.id)),
    };
    prevById.set(prev.id, entry);
    prevList.push(entry);
  }
  if (!prevList.length) return rows;

  const claimedPrevIds = new Set<string>();
  const usedRowIds = new Set<string>();
  const summaryIndexes: number[] = [];

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row.type !== "activity_summary" || row.summaryItems?.[0]?.readImage) {
      usedRowIds.add(row.id);
      continue;
    }
    summaryIndexes.push(index);
    const existing = prevById.get(row.id);
    if (existing && !claimedPrevIds.has(row.id)) {
      const children = row.summaryItems ?? [];
      const overlaps = children.some(
        child => (child.toolCallId && existing.toolCallIds.has(child.toolCallId)) || existing.itemIds.has(child.id),
      );
      if (overlaps) {
        claimedPrevIds.add(row.id);
        usedRowIds.add(row.id);
      }
    }
  }

  if (summaryIndexes.every(index => claimedPrevIds.has(rows[index].id))) return rows;

  // Find only groups that share a child. Scanning every old group and every
  // current row for each candidate made projection upgrades cubic in history.
  const byTool = new Map<string, typeof prevList>();
  const byItem = new Map<string, typeof prevList>();
  for (const entry of prevList) {
    for (const [ids, map] of [[entry.toolCallIds, byTool], [entry.itemIds, byItem]] as const) {
      for (const id of ids) {
        const owners = map.get(id);
        if (owners) owners.push(entry); else map.set(id, [entry]);
      }
    }
  }
  const rowIdCounts = new Map<string, number>();
  for (const row of rows) rowIdCounts.set(row.id, (rowIdCounts.get(row.id) ?? 0) + 1);

  let nextRows: TranscriptItem[] | null = null;
  for (const index of summaryIndexes) {
    const row = rows[index];
    if (claimedPrevIds.has(row.id) && usedRowIds.has(row.id)) continue;
    const children = row.summaryItems ?? [];
    const isIdTakenElsewhere = (candidateId: string) =>
      claimedPrevIds.has(candidateId) ||
      usedRowIds.has(candidateId) ||
      (rowIdCounts.get(candidateId) ?? 0) > Number(candidateId === row.id);

    const overlaps = (map: Map<string, typeof prevList>, tool: boolean) => {
      const counts = new Map<typeof prevList[number], number>();
      for (const child of children) {
        const id = tool ? child.toolCallId : child.id;
        if (id === undefined) continue;
        for (const entry of map.get(id) ?? []) counts.set(entry, (counts.get(entry) ?? 0) + 1);
      }
      let matched: string | null = null;
      let best = 0;
      let tied = false;
      for (const [entry, count] of counts) {
        if (isIdTakenElsewhere(entry.item.id)) continue;
        if (count > best) {
          best = count;
          matched = entry.item.id;
          tied = false;
        } else if (count === best) {
          tied = true;
        }
      }
      return tied ? null : matched;
    };
    let matchedId = overlaps(byTool, true) ?? overlaps(byItem, false);
    if (!matchedId && (row.summaryOpen || row.status === "running")) {
      const liveCandidates = prevList.filter(entry =>
        (entry.item.summaryOpen || entry.item.status === "running") && !isIdTakenElsewhere(entry.item.id),
      );
      if (liveCandidates.length === 1) {
        matchedId = liveCandidates[0].item.id;
      }
    }

    if (matchedId && matchedId !== row.id) {
      claimedPrevIds.add(matchedId);
      usedRowIds.add(matchedId);
      if (!nextRows) nextRows = [...rows];
      nextRows[index] = { ...row, id: matchedId };
      rowIdCounts.set(row.id, rowIdCounts.get(row.id)! - 1);
      rowIdCounts.set(matchedId, (rowIdCounts.get(matchedId) ?? 0) + 1);
    } else {
      usedRowIds.add(row.id);
    }
  }
  return nextRows ?? rows;
}

/** Whitespace-only assistant text has no visible Markdown, but still takes a
 * row and two list gaps. Keep it in the parser so later deltas can extend it;
 * omit it only from the rendered projection and remap revision boundaries. */
export function visibleTranscriptRows(
  rows: TranscriptItem[],
  starts = new Map<string, number>(),
  options?: { collapseCards?: boolean; live?: boolean; pendingReply?: boolean; canPrepend?: boolean; showNotices?: boolean; animateNotices?: boolean },
) {
  const showNotices = options?.animateNotices || (options?.showNotices ?? !options?.collapseCards);
  const hidden = (item: TranscriptItem) =>
    (item.type === "notice" && !showNotices) ||
    (item.type === "text" && item.role === "assistant" &&
      !item.content?.trim() && !item.images?.length && !item.files?.length);
  const first = rows.findIndex(hidden);
  let visible = first < 0 ? rows : rows.filter(item => !hidden(item));
  let visibleStarts = starts;
  if (first >= 0) {
    const indices = Array.from({ length: first + 1 }, (_, index) => index);
    for (let index = first; index < rows.length; index++) {
      if (!hidden(rows[index])) indices.push(indices[indices.length - 1] + 1);
      else indices.push(indices[indices.length - 1]);
    }
    visibleStarts = new Map([...starts].map(([source, index]) => [source, indices[index]]));
  }

  // Late background children render inside their original script. They are
  // not a continuation of the last reply and must not hide its actions.
  ({ rows: visible, starts: visibleStarts } = groupCodeModeCalls(visible, visibleStarts));
  const isError = (item: TranscriptItem) => (item.type === "system" || (item.type === "text" && item.role === "assistant")) &&
    (item.isError || item.status === "error");
  const boundaries = new Set(visibleStarts.values());
  // A Pi message can finish before /goal rechecks or background Bash wakes the
  // agent. Compact history may omit those hidden events, so only the end of a
  // visible turn owns actions. Keep parser checkpoints intact for later renders.
  // An empty live revision starts just past the last row of the previous one.
  let atTurnEnd = boundaries.has(visible.length) || !(options?.pendingReply ?? options?.live);
  for (let index = visible.length - 1; index >= 0; index--) {
    const item = visible[index];
    if (!atTurnEnd && (item.reply || item.finalResponseCopy)) {
      if (visible === rows) visible = rows.slice();
      visible[index] = { ...item, reply: undefined, finalResponseCopy: undefined };
    }
    if (boundaries.has(index) || item.role === "user" || item.type === "divider") {
      atTurnEnd = true;
    } else if (item.type === "thinking" || item.type === "tool_call" || (item.type === "text" && !item.rawOutput) || isError(item)) {
      atTurnEnd = false;
    }
  }

  const grouped: TranscriptItem[] = [];
  const collapsedRanges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < visible.length;) {
    if (!isError(visible[index])) {
      grouped.push(visible[index++]);
      continue;
    }
    let end = index + 1;
    while (end < visible.length && !boundaries.has(end) && isError(visible[end])) end++;
    if (end - index > 1) {
      grouped.push({ ...visible[index], errorItems: visible.slice(index, end) });
      collapsedRanges.push({ start: index, end });
    } else {
      grouped.push(visible[index]);
    }
    index = end;
  }

  const base = !collapsedRanges.length
    ? { rows: visible, starts: visibleStarts }
    : {
        rows: grouped,
        starts: new Map([...visibleStarts].map(([source, index]) => [source,
          index - collapsedRanges.reduce((removed, range) => removed + (range.end <= index ? range.end - range.start - 1 : 0), 0)])),
      };
  return options?.collapseCards
    ? collapseTranscriptCards(base.rows, base.starts, Boolean(options.live), options.canPrepend ?? true, options.animateNotices)
    : base;
}

// Folded card headers: 20px line, 8px padding and a 1px border on each
// side. The list adds its own gap, including for unmounted cards.
export const FOLDED_CARD_HEIGHT = 38;

export function estimateTranscriptRowHeight(id: string): number {
  // .activity-summary-trigger: one 20px line and 3px padding on each side.
  if (id.startsWith("summary_")) return 26;
  if (id.startsWith("think_") || id.startsWith("compact_") || id.startsWith("planner_compact_")) return FOLDED_CARD_HEIGHT;
  if (id.startsWith("notice_") || id.startsWith("planner_notice_")) return 36;
  if (id.startsWith("divider_")) return 25;
  if (id.startsWith("tool") || id.startsWith("call_")) return FOLDED_CARD_HEIGHT;
  if (id.startsWith("err_") || id.startsWith("system_")) return 32;
  if (id.startsWith("user_") || id.startsWith("session_user_")) return 56;
  if (id.startsWith("text_")) return 88;
  return 56;
}

// Offsets include the trailing edge so binary search handles tall rows and EOF.
export function rowOffsets(
  ids: string[],
  heights: Pick<ReadonlyMap<string, number>, "get">,
  estimate: number | ((id: string, index: number) => number) = 72,
): number[] {
  const offsets = [0];
  const getEstimate = typeof estimate === "function" ? estimate : () => estimate;
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    offsets.push(offsets[index] + (heights.get(id) ?? getEstimate(id, index)));
  }
  return offsets;
}

export function rowAt(offsets: number[], position: number): number {
  let low = 0, high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (offsets[mid] <= position) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Preserve the first visible retained row that the change actually moved.
 * Rows can be inserted or removed anywhere, not only in front of the list: a
 * composed Planner conversation pages older bytes of a later revision in below
 * the turn that precedes it, and a serial conversation pages one Node below
 * another. Rows above the change keep their offset, so anchoring the viewport's
 * top row would leave the rows the reader is looking at to be dragged by the
 * inserted block. Rows whose offset did not move, and rows below the viewport,
 * are skipped, so a live append under the reader never scrolls them. */
export function retainedRowAnchor(beforeIds: string[], afterIds: string[], before: number[], after: number[], top: number, bottom = Infinity) {
  const indices = new Map(afterIds.map((id, index) => [id, index]));
  for (let index = rowAt(before, Math.max(0, top)); index < beforeIds.length; index++) {
    if (before[index] >= bottom) break;
    const nextIndex = indices.get(beforeIds[index]);
    if (nextIndex === undefined) continue;
    const delta = after[nextIndex] - before[index];
    if (Math.abs(delta) < 1) continue;
    return { id: beforeIds[index], delta };
  }
  return null;
}

export function visibleRows(offsets: number[], top: number, height: number, overscan = 6, pixelOverscan = 0) {
  const count = offsets.length - 1;
  let start = Math.max(0, rowAt(offsets, top) - overscan);
  let end = Math.min(count, rowAt(offsets, top + height) + overscan + 1);
  if (pixelOverscan > 0 && count > 0) {
    const pixelStart = rowAt(offsets, Math.max(0, top - pixelOverscan));
    const pixelEnd = Math.min(count, rowAt(offsets, top + height + pixelOverscan) + 1);
    start = Math.min(start, pixelStart);
    end = Math.max(end, pixelEnd);
  }
  return { start, end, paddingTop: offsets[start], paddingBottom: offsets[count] - offsets[end] };
}
