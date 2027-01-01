/** The visual layer is click-through. Only sample coordinates inside Home. */
export function trackBackgroundPointer(surface: HTMLElement, move: (x: number, y: number) => void) {
  const onMove = (event: PointerEvent) => {
    if (!(event.target instanceof Element) || !event.target.closest(".landing-screen") ||
        event.target.closest(".landing-composer, input, textarea, button, [contenteditable]")) return;
    const rect = surface.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x >= 0 && x < rect.width && y >= 0 && y < rect.height) move(x, y);
  };
  window.addEventListener("pointermove", onMove, { passive: true });
  return () => window.removeEventListener("pointermove", onMove);
}
