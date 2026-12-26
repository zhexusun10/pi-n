import { useLayoutEffect, useRef, type RefObject } from "react";

const MAX_ZOOM = 8;
type Point = Pick<MouseEvent, "clientX" | "clientY">;

function contact(pointers: Map<number, Point>) {
  const [a, b] = pointers.values();
  if (!b) return { clientX: a.clientX, clientY: a.clientY, distance: 1 };
  return {
    clientX: (a.clientX + b.clientX) / 2,
    clientY: (a.clientY + b.clientY) / 2,
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  };
}

export function useImagePreviewZoom(
  dialogRef: RefObject<HTMLDivElement | null>,
  index: number | null,
  targetKey: string,
) {
  const imageRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const backdrop = dialog?.parentElement;
    const image = imageRef.current;
    if (!dialog || !backdrop || !image) return;

    let scale = 1, x = 0, y = 0;
    const pointers = new Map<number, Point>();
    const controller = new AbortController();
    const options = { signal: controller.signal, passive: false };

    // Keep the image point under the cursor or moving pinch midpoint. Store pan
    // as a fraction of the fitted image so resizing or loading the original
    // preserves the same detail, without interfering with Motion's transform.
    const zoom = (value: number, from?: Point, to = from) => {
      const next = Math.min(MAX_ZOOM, Math.max(1, value));
      if (next === scale && (scale === 1 || from === to)) return;
      const { offsetWidth: width, offsetHeight: height } = image;
      if (!width || !height) return;
      const ratio = next / scale;
      const limit = (next - 1) / 2;
      const rect = dialog.getBoundingClientRect();
      const shift = (offset: number, axis: keyof Point, center: number, size: number) => {
        const start = (from?.[axis] ?? center) - center;
        const end = (to?.[axis] ?? center) - center;
        const translated = offset * ratio + (end - start * ratio) / size;
        return Math.max(-limit, Math.min(limit, translated));
      };
      x = shift(x, "clientX", rect.left + rect.width / 2, width);
      y = shift(y, "clientY", rect.top + rect.height / 2, height);
      scale = next;
      image.style.translate = scale === 1 ? "" : `${x * 100}% ${y * 100}%`;
      image.style.scale = scale === 1 ? "" : String(scale);
      image.toggleAttribute("data-zoomed", scale > 1);
    };

    // Chromium reports trackpad pinches as Ctrl+wheel; macOS WKWebView
    // reports cumulative gesture scales instead. Don't also zoom the page.
    let gestureStart: number | null = null;
    backdrop.addEventListener("wheel", event => {
      event.preventDefault();
      if (gestureStart !== null || pointers.size > 1) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
      zoom(scale * Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.002)), event);
    }, options);
    backdrop.addEventListener("gesturestart", event => {
      event.preventDefault();
      gestureStart = scale;
    }, options);
    backdrop.addEventListener("gesturechange", event => {
      event.preventDefault();
      if (gestureStart === null || pointers.size) return;
      const gesture = event as Event & Point & { scale: number };
      if (!Number.isFinite(gesture.scale)) return;
      // WebKit can omit the cursor position or report (0, 0).
      zoom(gestureStart * gesture.scale, gesture.clientX || gesture.clientY ? gesture : undefined);
    }, options);
    backdrop.addEventListener("gestureend", event => {
      event.preventDefault();
      gestureStart = null;
    }, options);

    backdrop.addEventListener("pointerdown", event => {
      if (event.button !== 0 || pointers.size >= 2) return;
      if (event.target instanceof Element && event.target.closest("button")) return;
      if (event.pointerType !== "touch") {
        if (event.target !== image || scale === 1) return;
        image.setPointerCapture(event.pointerId);
      }
      pointers.set(event.pointerId, event);
    }, options);
    backdrop.addEventListener("pointermove", event => {
      if (!pointers.has(event.pointerId)) return;
      const before = contact(pointers);
      pointers.set(event.pointerId, event);
      const after = contact(pointers);
      zoom(scale * after.distance / before.distance, before, after);
    }, options);
    const release = (event: PointerEvent) => pointers.delete(event.pointerId);
    backdrop.addEventListener("pointerup", release, options);
    backdrop.addEventListener("pointercancel", release, options);
    backdrop.addEventListener("lostpointercapture", release, options);
    image.addEventListener("dblclick", event => zoom(scale > 1 ? 1 : 2, event), options);

    return () => {
      controller.abort();
      image.style.translate = "";
      image.style.scale = "";
      image.removeAttribute("data-zoomed");
    };
  }, [dialogRef, index, targetKey]);
  return imageRef;
}
