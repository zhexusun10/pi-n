import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { groupSidebarRuns } from "../../features/conversation/sidebarGroups";
import { CARD_GAP, CARD_HEIGHT, GROUP_MARGIN } from "./sidebarCardMetrics";

type Groups = ReturnType<typeof groupSidebarRuns>["groups"];
const WINDOW_THRESHOLD = 100;
const OVERSCAN = 8;

export function hasRunHeading(group: Groups[number], groupCount: number) {
  return group.isSection || group.label !== "更早" || groupCount !== 1 || group.collapsed;
}

// Cards have a fixed pitch. Keep the few section controls mounted, and replace
// skipped cards in each section with flex spacers of exactly the same height.
export function useSidebarRunWindow(
  listRef: RefObject<HTMLDivElement | null>, groups: Groups, count: number, cardKeys: Readonly<Record<string, string>>,
) {
  const enabled = count >= WINDOW_THRESHOLD;
  const pitch = CARD_HEIGHT + CARD_GAP;
  const [viewport, setViewport] = useState({ top: 0, bottom: 900 });
  const [dragging, setDragging] = useState<number | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!enabled || !list) return;
    const sync = () => {
      // Update in small batches rather than rerendering on every scroll pixel.
      const batch = pitch * 4;
      const top = Math.floor(list.scrollTop / batch) * batch - OVERSCAN * pitch;
      const bottom = Math.ceil((list.scrollTop + list.clientHeight) / batch) * batch + OVERSCAN * pitch;
      setViewport(old => old.top === top && old.bottom === bottom ? old : { top, bottom });
    };
    const focus = () => {
      const id = document.activeElement?.closest<HTMLElement>(".run-item")?.dataset.runId;
      setFocused(id ? cardKeys[id] ?? id : null);
    };
    const blur = (event: FocusEvent) => {
      // During Tab, activeElement is temporarily the body. Dropping the
      // pinned range now would unmount the destination before focusin.
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      setFocused(null);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    list.addEventListener("scroll", sync, { passive: true });
    list.addEventListener("focusin", focus);
    list.addEventListener("focusout", blur);
    sync();
    focus();
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", sync);
      list.removeEventListener("focusin", focus);
      list.removeEventListener("focusout", blur);
    };
  }, [enabled, pitch, listRef, cardKeys]);

  const layout = useMemo(() => {
    if (!enabled) return null;
    // .run-group-heading: 16px line plus 2px below the heading.
    let y = 0;
    const tops = new Map<string, number>();
    const starts = groups.map((group, i) => {
      if (hasRunHeading(group, groups.length)) y += 18 + (i ? GROUP_MARGIN : 0);
      const start = y;
      // Keep the focused row pinned when its provisional ID becomes durable.
      for (const id of group.ids) { tops.set(cardKeys[id] ?? id, y); y += pitch; }
      return start;
    });
    return { tops, starts, height: y };
  }, [enabled, groups, pitch, cardKeys]);

  if (!layout) return null;
  // A list shrink can clamp scrollTop before the next scroll event.
  const top = Math.min(viewport.top, Math.max(0, layout.height - (viewport.bottom - viewport.top)));
  return {
    pitch, tops: layout.tops, setDragging,
    indices(groupIndex: number, selecting: boolean) {
      const group = groups[groupIndex];
      const start = layout.starts[groupIndex];
      const clamp = (i: number) => Math.max(0, Math.min(group.ids.length, i));
      const from = clamp(Math.floor((top - start) / pitch));
      const to = clamp(Math.ceil((viewport.bottom - start) / pitch));
      const mounted = new Set<number>();
      for (let i = from; i < to; i++) mounted.add(i);
      const inside = (i: number) => i >= 0 && i < group.ids.length;
      if (dragging !== null && inside(dragging - group.start)) mounted.add(dragging - group.start);

      // Leave native Tab order intact, including entry from a section heading
      // or Settings, and a focused row left behind by pointer scrolling.
      const tabStop = (i: number, step: number) => {
        while (inside(i) && selecting && group.ids[i].startsWith("pending-")) i += step;
        if (inside(i)) mounted.add(i);
      };
      tabStop(0, 1);
      tabStop(group.ids.length - 1, -1);
      const focusTop = focused ? layout.tops.get(focused) : undefined;
      if (focusTop !== undefined) {
        const index = Math.round((focusTop - start) / pitch);
        const id = group.ids[index];
        if (id && (cardKeys[id] ?? id) === focused) {
          mounted.add(index);
          tabStop(index - 1, -1);
          tabStop(index + 1, 1);
        }
      }
      return [...mounted].sort((a, b) => a - b);
    },
  };
}
