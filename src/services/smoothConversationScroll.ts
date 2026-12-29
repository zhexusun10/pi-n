import { FOLLOW_LATEST_EVENT, LATEST_SCROLL_FINISHED_EVENT, LATEST_SCROLL_STEP_EVENT } from "./transcriptScroll";
import { scrollPixelStep } from "./pixelQuantization";

/** Animate the entire distance, without a pre-jump. Recompute the target on each
 * frame because virtualized rows and live output can change the bottom mid-flight. */
export function smoothScrollToLatest(element: HTMLElement, onComplete: () => void,
  reducedMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  startTop = element.scrollTop): () => void {
  const bottom = element.scrollHeight - element.clientHeight;
  const distance = Math.abs(bottom - startTop);
  const duration = Math.min(900, Math.max(320, 280 + Math.sqrt(distance) * 5));
  const previousBehavior = element.style.scrollBehavior;
  const previousAnchor = element.style.overflowAnchor;
  element.style.scrollBehavior = "auto";
  element.style.overflowAnchor = "none";
  element.dataset.transcriptScrollMode = "latest";
  delete element.dataset.transcriptHistoryReading;
  // Keep the old offset reachable when a shorter branch replaces the reply.
  // A non-overflowing page can have up to a viewport of unused space.
  const room = !reducedMotion && startTop > bottom
    ? Math.ceil(startTop - bottom) + (bottom === 0 ? element.clientHeight : 0) : 0;
  if (room) element.style.setProperty("--latest-tail-room", `${room}px`);
  if (!reducedMotion && startTop !== element.scrollTop) element.scrollTop = startTop;
  element.dispatchEvent(new Event(FOLLOW_LATEST_EVENT));
  let frame: number | null = null;
  let started: number | null = null;
  let previousEase = 0;
  let carry = 0;
  let settledFrames = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (frame !== null) cancelAnimationFrame(frame);
    if (room) element.style.removeProperty("--latest-tail-room");
    element.style.scrollBehavior = previousBehavior;
    element.style.overflowAnchor = previousAnchor;
    delete element.dataset.transcriptScrollMode;
    element.dispatchEvent(new Event(LATEST_SCROLL_FINISHED_EVENT));
  };
  const step = (now: number) => {
    if (stopped) return;
    started ??= now;
    const progress = reducedMotion ? 1 : Math.min(1, (now - started) / duration);
    const ease = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
    // Consume a fraction of the remaining distance. This keeps motion continuous
    // when new measurements change the target instead of jumping to a new curve.
    const fraction = reducedMotion ? 1 : progress < 1
      ? Math.min(0.5, (ease - previousEase) / Math.max(1e-6, 1 - previousEase)) : 0.5;
    previousEase = ease;
    const target = Math.max(0, element.scrollHeight - element.clientHeight - room);
    const top = element.scrollTop;
    const remaining = target - top;
    let nextTop = top;
    const pixelStep = scrollPixelStep();
    if (!reducedMotion && Math.abs(remaining) > pixelStep) {
      carry += remaining * fraction;
      const absRem = Math.abs(remaining);
      const dir = Math.sign(remaining);
      if (Math.sign(carry) !== dir) carry = remaining * fraction;
      // Align onto `target - k * pixelStep` on the first active move, then step
      // in exact multiples of `pixelStep` so rich text and card interiors keep
      // one device-pixel phase without distorting slow ease-in frames.
      const phaseOffset = absRem % pixelStep;
      const neededFirst = phaseOffset > 0.001 ? phaseOffset : pixelStep;
      if (Math.abs(carry) >= neededFirst || progress >= 1) {
        const rawTake = Math.min(absRem, Math.max(neededFirst, Math.abs(carry)));
        const remAfter = Math.max(0, Math.ceil((absRem - rawTake - 1e-4) / pixelStep) * pixelStep);
        const take = Math.round(absRem - remAfter);
        if (take > 0) {
          nextTop += dir * take;
          carry -= dir * take;
        }
      }
      settledFrames = 0;
    } else {
      carry = 0;
      nextTop = target;
      settledFrames++;
    }
    if (nextTop !== top) {
      element.scrollTop = nextTop;
      element.dispatchEvent(new Event(LATEST_SCROLL_STEP_EVENT));
      if (stopped) return;
    }
    if (settledFrames >= 3) { stop(); onComplete(); return; }
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return stop;
}
