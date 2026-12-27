// Shared device-pixel quantization helpers for conversation scroll & height
// animations. At fractional display scales (e.g. 125% -> 4 CSS px = 5 device px,
// 150% -> 2 CSS px = 3 device px), stepping layout heights or scrollTop by 1px
// flips rich text and card interiors (icons, badges, labels) between .0 and .5
// device pixels on every frame, causing visible 1-device-pixel vertical jitter.

export function devicePixelSize(): number {
  return typeof window !== "undefined" ? 1 / (window.devicePixelRatio || 1) : 1;
}

export function scrollPixelStep(precision: "integer" | "fractional" = "integer"): number {
  const pixel = devicePixelSize();
  // Cover all standard desktop scales (100%, 125%, 133%, 150%, 175%, 200%,
  // 225%, 250%, 300%) with small integer steps <= 4px.
  for (let css = 1; css <= 4; css++) {
    if (Math.abs(css / pixel - Math.round(css / pixel)) < 0.00001) return css;
  }
  // At e.g. 135%, no small whole CSS step lands on the scroll grid. Tracks
  // that support fractional heights can move by one physical pixel instead.
  return precision === "fractional" ? pixel : 1;
}

// Quantize a monotonic travel delta onto multiples of `step` anchored at 0
// (start phase) without ever overshooting `delta`. Used when collapsing/closing
// so already-visible content keeps its starting device-pixel phase throughout.
export function quantizeStep(delta: number, eased: number, step: number, allowEndpoint = false): number {
  if (eased <= 0 || delta === 0) return 0;
  if (eased >= 1) return delta;
  const abs = Math.abs(delta);
  const maxSteps = Math.max(0, Math.floor((abs + (allowEndpoint ? 1e-4 : -1e-4)) / step));
  const steps = Math.min(maxSteps, Math.round((abs * eased) / step));
  return Math.sign(delta) * steps * step;
}

// Quantize a monotonic travel delta onto `delta - k * step` (settled phase) so
// expanding/opening content matches its settled device-pixel phase on every
// frame instead of absorbing `delta % step` on the final frame.
export function quantizeTargetStep(delta: number, eased: number, step: number): number {
  if (eased <= 0 || delta === 0) return 0;
  if (eased >= 1) return delta;
  const abs = Math.abs(delta);
  const maxRemSteps = Math.floor((abs + 1e-4) / step);
  if (maxRemSteps <= 0) return delta;
  const remSteps = Math.min(maxRemSteps, Math.round((abs * (1 - eased)) / step));
  return Math.sign(delta) * (abs - remSteps * step);
}

export function quantizeTransitionStep(delta: number, eased: number, step: number, anchorStart: boolean): number {
  return anchorStart ? quantizeStep(delta, eased, step, true) : quantizeTargetStep(delta, eased, step);
}
