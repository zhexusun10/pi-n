import { useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DOMAttributes, type KeyboardEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PanelLeft } from "lucide-react";
import { CARD_GAP, CARD_HEIGHT, GROUP_MARGIN } from "./sidebarCardMetrics";
import { isRemoteWorkbench } from "../../services/desktopPlatform";
import { t } from "../../i18n";
import { readStorageString, STORAGE_KEYS, writeStorageString } from "../../services/appStorage";

const MIN_WIDTH = 240;
const COLLAPSE_AT = 80;
const DRAG_THRESHOLD_PX = 5;
const DOUBLE_TAP_MS = 500;
const TAP_RADIUS_PX = 12;

function readWidth() {
  const width = Number(readStorageString(STORAGE_KEYS.sidebarWidth));
  return Number.isFinite(width) && width >= MIN_WIDTH ? width : null;
}

// Chromium can treat a fast resize as a fling and swallow the next tap, even
// with touch-action: none. React's passive touch handlers can't cancel it.
function preventResizeFling(edge: HTMLElement | null) {
  if (!edge) return;
  const prevent = (event: TouchEvent) => { if (event.cancelable) event.preventDefault(); };
  edge.addEventListener("touchmove", prevent, { passive: false });
  return () => edge.removeEventListener("touchmove", prevent);
}

export type SidebarCollapse = "auto" | "manual" | null;

type Props = {
  collapse: SidebarCollapse;
  onToggle: () => void;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  children: ReactNode;
};

// Keep pointer updates local to the frame, not the workspace and conversation lists.
export function SidebarFrame({ collapse, onToggle, onKeyDown, children }: Props) {
  const collapsed = collapse !== null;
  const remote = isRemoteWorkbench();
  const id = useId();
  const [preferredWidth, setPreferredWidth] = useState(readWidth);
  const [preview, setPreview] = useState<number | null>(null);
  const [snapWidth, setSnapWidth] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; width: number; max: number } | null>(null);
  const dragged = useRef(false);
  const lastTap = useRef<{ x: number; y: number; time: number } | null>(null);
  const closed = preview === null ? collapsed : preview === 0;
  // A fast drag can skip the minimum. Keep the last rendered content width
  // while the frame slides shut, including after pointer release.
  const width = (closed && collapse !== "auto" ? snapWidth : preview) ?? preferredWidth;
  const captureSnapWidth = () => {
    if (preview !== 0) setSnapWidth(preview);
  };

  const save = (value: number | null) => {
    setPreferredWidth(value);
    writeStorageString(STORAGE_KEYS.sidebarWidth, value === null ? "" : String(value));
  };
  const cancelDrag = useCallback(() => {
    drag.current = null;
    lastTap.current = null;
    setPreview(null);
  }, []);

  // Auto-collapse can remove the captured divider before it receives lostpointercapture.
  useLayoutEffect(() => {
    cancelDrag();
  }, [collapsed, cancelDrag]);

  const resize: DOMAttributes<HTMLElement> = {
    onPointerDown(event) {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const panel = event.currentTarget.parentElement!;
      dragged.current = false;
      drag.current = {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        width: collapsed ? 0 : panel.getBoundingClientRect().width,
        max: parseFloat(getComputedStyle(panel).maxWidth),
      };
    },
    onPointerMove(event) {
      const start = drag.current;
      if (start?.id !== event.pointerId) return;
      const delta = event.clientX - start.x;
      if (!dragged.current && Math.abs(delta) < DRAG_THRESHOLD_PX) return;
      dragged.current = true;
      const next = start.width + delta;
      const size = Math.min(start.max, next <= (collapsed ? 0 : COLLAPSE_AT) ? 0 : Math.round(next));
      if (size === 0) captureSnapWidth();
      setPreview(size);
    },
    onPointerUp(event) {
      const start = drag.current;
      if (start?.id !== event.pointerId) return;
      const { clientX: x, clientY: y, timeStamp: time } = event;
      const delta = x - start.x;
      const previous = lastTap.current;
      cancelDrag();
      // Small movements can suppress native dblclick, especially on a trackpad.
      if (!collapsed && !dragged.current && Math.abs(delta) < DRAG_THRESHOLD_PX) {
        if (Math.abs(y - start.y) > TAP_RADIUS_PX) return;
        if (previous && time - previous.time <= DOUBLE_TAP_MS &&
            Math.hypot(x - previous.x, y - previous.y) <= TAP_RADIUS_PX) {
          save(null);
        } else {
          lastTap.current = { x, y, time };
        }
        return;
      }
      const next = start.width + delta;
      if (next <= COLLAPSE_AT) {
        captureSnapWidth();
        if (!collapsed) onToggle();
        return;
      }
      if (Math.abs(next - start.width) > 2) {
        save(Math.min(start.max, Math.max(MIN_WIDTH, Math.round(next))));
      }
      if (collapsed) onToggle();
    },
    onLostPointerCapture(event) {
      if (drag.current?.id === event.pointerId) cancelDrag();
    },
  };

  return <>
    {remote && createPortal(
      <button type="button" className="radius-sidebar-toggle" onClick={onToggle}
        aria-label={t("侧边栏")} aria-controls={id} aria-expanded={!collapsed}>
        <PanelLeft size={20} aria-hidden="true" />
      </button>, document.body,
    )}
    <aside className={`sidebar${closed ? " is-collapsed" : ""}${preview !== null ? " is-resizing" : ""}`}
      data-collapse={collapse}
      aria-label={t("侧边栏")}
      style={{
        "--sidebar-card-height": `${CARD_HEIGHT}px`,
        "--sidebar-card-gap": `${CARD_GAP}px`,
        "--run-group-margin": `${GROUP_MARGIN}px`,
        "--sidebar-preferred-width": width === null ? undefined : `${Math.max(MIN_WIDTH, width)}px`,
        // Below the minimum, slide the full content out. Keep the animated
        // fraction in sync so releasing at zero cannot reopen the sidebar.
        "--sidebar-open": preview === null ? undefined : Math.min(1, preview / MIN_WIDTH),
      } as CSSProperties}>
      {collapsed ? (
        <button ref={preventResizeFling} {...resize} type="button" className="sidebar-edge sidebar-expand" tabIndex={-1} aria-label={t("展开侧边栏")}
          aria-controls={id} aria-expanded={false} onClick={event => {
            if (dragged.current && event.detail !== 0) return;
            onToggle();
          }} />
      ) : (
        <div ref={preventResizeFling} className="sidebar-edge sidebar-resizer" role="separator" aria-orientation="vertical"
          aria-label={t("调整侧边栏宽度")} aria-controls={id}
          {...resize} onDoubleClick={() => {
            // Honor longer system double-click intervals without resetting twice.
            if (!lastTap.current) return;
            lastTap.current = null;
            save(null);
          }} />
      )}
      <div className="sidebar-content" id={id} inert={collapsed} onKeyDown={onKeyDown}>{children}</div>
    </aside>
    {remote && !collapsed && (
      <button type="button" className="radius-sidebar-dismiss" tabIndex={-1} onClick={onToggle}
        aria-label={t("收起侧边栏")} aria-controls={id} />
    )}
  </>;
}
