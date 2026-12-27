import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { useStableCallback } from "./useStableCallback";

export const DEFAULT_SPLIT_RATIO = 0.6;
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;
// Let CSS reserve the responsive sidebar width rather than a percentage.
export const DEFAULT_CHANGES_SPLIT_RATIO = 1;
export const GRAPH_COLLAPSE_OVERSHOOT_PX = 48;
const MIN_GRAPH_PANE_WIDTH = 320;

export const SPLIT_RATIO_STORAGE_KEY = "pi_n_workbench_split_ratio";
export const CHANGES_SPLIT_RATIO_STORAGE_KEY = "pi_n_changes_split_ratio";

export function getStoredRatio(
  storage?: Pick<Storage, "getItem">,
  storageKey: string = SPLIT_RATIO_STORAGE_KEY,
  defaultRatio: number = DEFAULT_SPLIT_RATIO,
): number {
  try {
    const store = storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    if (!store) return defaultRatio;
    const savedRatio = store.getItem(storageKey);
    if (savedRatio !== null) {
      const parsed = parseFloat(savedRatio);
      const standalone = storageKey === CHANGES_SPLIT_RATIO_STORAGE_KEY;
      if (parsed > 0 && (parsed < 1 || (standalone && parsed === 1))) {
        const max = standalone ? DEFAULT_CHANGES_SPLIT_RATIO : MAX_SPLIT_RATIO;
        return Math.max(MIN_SPLIT_RATIO, Math.min(max, parsed));
      }
    }
  } catch {
    // ignore storage access errors
  }
  return defaultRatio;
}

export function persistRatio(
  ratio: number,
  storage?: Pick<Storage, "setItem">,
  storageKey: string = SPLIT_RATIO_STORAGE_KEY,
): void {
  try {
    const store = storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    if (!store) return;
    store.setItem(storageKey, String(ratio));
  } catch {
    // ignore storage access errors
  }
}

function rightMinimum(container: HTMLElement, storageKey: string) {
  if (storageKey !== CHANGES_SPLIT_RATIO_STORAGE_KEY) return undefined;
  return parseFloat(getComputedStyle(container).getPropertyValue("--sidebar-default-width"));
}

function maxLeftWidth(width: number, sidebarWidth?: number) {
  return width - (sidebarWidth ?? Math.max(width * MIN_SPLIT_RATIO, MIN_GRAPH_PANE_WIDTH));
}

export function clampSplitRatio(ratio: number, containerWidth?: number, sidebarWidth?: number): number {
  if (containerWidth && containerWidth > 0) {
    const minLeftWidth = 280;
    const minRatio = Math.min(0.5, Math.max(MIN_SPLIT_RATIO, minLeftWidth / containerWidth));
    const maxRatio = Math.max(0.5, maxLeftWidth(containerWidth, sidebarWidth) / containerWidth);
    return Math.max(minRatio, Math.min(maxRatio, ratio));
  }
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio));
}

/** Require deliberate overshoot past the actual minimum graph width. */
export function shouldCollapseGraphPane(pointerX: number, containerWidth: number, sidebarWidth?: number): boolean {
  if (!Number.isFinite(pointerX) || !Number.isFinite(containerWidth) || containerWidth <= 0) return false;
  const boundary = Math.max(0, maxLeftWidth(containerWidth, sidebarWidth));
  return pointerX >= boundary + GRAPH_COLLAPSE_OVERSHOOT_PX;
}

/** Resize via CSS variable percentage so dragging does not trigger React re-renders, while maintaining split ratio across container resizing. */
export function useWorkbenchResizer({
  onCollapse,
  containerRef,
  collapsed = false,
  storageKey = SPLIT_RATIO_STORAGE_KEY,
  defaultRatio = DEFAULT_SPLIT_RATIO,
}: {
  onCollapse?: () => void;
  containerRef?: RefObject<HTMLDivElement | null>;
  collapsed?: boolean;
  storageKey?: string;
  defaultRatio?: number;
} = {}) {
  const collapse = useStableCallback(() => onCollapse?.());
  const ownRef = useRef<HTMLDivElement>(null);
  const workbenchRef = containerRef ?? ownRef;
  const [ratiosByKey, setRatiosByKey] = useState<Record<string, number>>(() => ({
    [storageKey]: getStoredRatio(undefined, storageKey, defaultRatio),
  }));
  const splitRatio = ratiosByKey[storageKey] ?? getStoredRatio(undefined, storageKey, defaultRatio);
  const currentRatioRef = useRef(splitRatio);
  const activeKeyRef = useRef(storageKey);
  const [isResizing, setIsResizing] = useState(false);
  const removeDragListenersRef = useRef<(() => void) | null>(null);

  if (activeKeyRef.current !== storageKey) {
    activeKeyRef.current = storageKey;
    currentRatioRef.current = splitRatio;
  }

  useLayoutEffect(() => {
    currentRatioRef.current = splitRatio;
    if (workbenchRef.current) {
      workbenchRef.current.style.setProperty("--workbench-split-ratio", String(splitRatio));
      workbenchRef.current.style.setProperty("--workbench-left-width", `${splitRatio * 100}%`);
    }
  }, [storageKey, splitRatio, workbenchRef]);

  useLayoutEffect(() => () => removeDragListenersRef.current?.(), []);

  const applyRatio = useCallback((ratio: number) => {
    currentRatioRef.current = ratio;
    workbenchRef.current?.style.setProperty("--workbench-split-ratio", String(ratio));
    workbenchRef.current?.style.setProperty("--workbench-left-width", `${ratio * 100}%`);
  }, [workbenchRef]);

  // Restore the pre-drag split only after the full-width class has committed.
  // Restoring it while the drag is still visible makes the divider jump back
  // before starting its collapse animation.
  useLayoutEffect(() => {
    if (collapsed) applyRatio(currentRatioRef.current);
  }, [collapsed, applyRatio]);

  const handleStartResize = useCallback((e: ReactPointerEvent) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    removeDragListenersRef.current?.();
    const dragStorageKey = storageKey;
    const startRatio = currentRatioRef.current;
    const pointerId = e.pointerId;
    setIsResizing(true);

    const finish = (restore: boolean, collapsing = false) => {
      removeListeners();
      setIsResizing(false);
      // Collapsing is not a saved resize: reopening restores the useful width
      // from before this gesture rather than leaving the graph at its minimum.
      if (restore) {
        if (collapsing) currentRatioRef.current = startRatio;
        else applyRatio(startRatio);
      }
      const finalRatio = currentRatioRef.current;
      setRatiosByKey(prev => (prev[dragStorageKey] === finalRatio ? prev : { ...prev, [dragStorageKey]: finalRatio }));
      if (!restore) persistRatio(finalRatio, undefined, dragStorageKey);
    };
    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || !workbenchRef.current) return;
      const rect = workbenchRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pointerX = moveEvent.clientX - rect.left;
      const minimum = rightMinimum(workbenchRef.current, dragStorageKey);
      if (onCollapse && shouldCollapseGraphPane(pointerX, rect.width, minimum)) {
        collapse();
        finish(true, true);
        return;
      }
      applyRatio(clampSplitRatio(pointerX / rect.width, rect.width, minimum));
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerId === pointerId) finish(false);
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (event.pointerId === pointerId) finish(true);
    };
    const onBlur = () => finish(false);
    const removeListeners = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onBlur);
      removeDragListenersRef.current = null;
    };

    removeDragListenersRef.current = removeListeners;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onBlur);
  }, [applyRatio, collapse, onCollapse, storageKey, workbenchRef]);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent) => {
    const container = workbenchRef.current;
    if (!container) return;
    const width = container.getBoundingClientRect().width;
    if (!width) return;
    if (event.key === "Enter" && onCollapse) {
      event.preventDefault();
      collapse();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const minimum = rightMinimum(container, storageKey);
    const baseRatio = clampSplitRatio(currentRatioRef.current, width, minimum);
    const ratio = event.key === "Home" ? 0 : event.key === "End" ? 1
      : baseRatio + (event.key === "ArrowRight" ? 24 : -24) / width;
    const next = clampSplitRatio(ratio, width, minimum);
    applyRatio(next);
    setRatiosByKey(prev => ({ ...prev, [storageKey]: next }));
    persistRatio(next, undefined, storageKey);
  }, [applyRatio, collapse, onCollapse, storageKey, workbenchRef]);

  const handleResetResizer = useCallback(() => {
    currentRatioRef.current = defaultRatio;
    setRatiosByKey(prev => ({ ...prev, [storageKey]: defaultRatio }));
    if (workbenchRef.current) {
      workbenchRef.current.style.setProperty("--workbench-split-ratio", String(defaultRatio));
      workbenchRef.current.style.setProperty("--workbench-left-width", `${defaultRatio * 100}%`);
    }
    persistRatio(defaultRatio, undefined, storageKey);
  }, [defaultRatio, storageKey, workbenchRef]);

  return {
    workbenchRef,
    isResizing,
    splitRatio,
    handleStartResize,
    handleResizeKeyDown,
    handleResetResizer,
  };
}
