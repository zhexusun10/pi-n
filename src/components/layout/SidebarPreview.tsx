import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent, type FocusEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

const PREVIEW_DELAY_MS = 350;
const VIEWPORT_GAP = 8;

export function useSidebarPreview(enabled: boolean, onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [ready, setReady] = useState(false);
  const dismiss = useCallback(() => {
    setAnchor(null);
    setReady(false);
  }, []);
  useEffect(() => {
    if (!anchor) return;
    if (!enabled) { dismiss(); return; }
    const timer = window.setTimeout(() => setReady(true), PREVIEW_DELAY_MS);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target === document || (target instanceof Element && target.contains(anchor))) dismiss();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor, dismiss, enabled]);

  const preview = enabled && ready && anchor ? { anchor, id } : null;
  return { preview, trigger: {
    "aria-describedby": preview?.id,
    onPointerEnter(event: PointerEvent<HTMLButtonElement>) {
      if (enabled && event.pointerType !== "touch" && event.buttons === 0) setAnchor(event.currentTarget);
    },
    onPointerLeave: dismiss,
    onFocus(event: FocusEvent<HTMLButtonElement>) {
      if (enabled && event.currentTarget.matches(":focus-visible")) setAnchor(event.currentTarget);
    },
    onBlur: dismiss,
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      dismiss();
      onPointerDown(event);
    },
  } };
}

export type PreviewAnchor = { id: string; anchor: HTMLButtonElement };

export function SidebarPreview({ id, anchor, children }: PreviewAnchor & { children: ReactNode }) {
  const tooltipRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const { top, right } = anchor.getBoundingClientRect();
    const left = Math.min(right + VIEWPORT_GAP, window.innerWidth - tooltip.offsetWidth - VIEWPORT_GAP);
    const fittedTop = Math.min(top, window.innerHeight - tooltip.offsetHeight - VIEWPORT_GAP);
    tooltip.style.left = `${Math.max(VIEWPORT_GAP, left)}px`;
    tooltip.style.top = `${Math.max(VIEWPORT_GAP, fittedTop)}px`;
  }, [anchor, children]);
  return createPortal(
    <div ref={tooltipRef} id={id} role="tooltip" className="sidebar-preview">{children}</div>,
    document.body,
  );
}
