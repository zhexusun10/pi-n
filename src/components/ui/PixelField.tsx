import React, { useLayoutEffect, useRef } from "react";
import { useDarkMode } from "../../services/displayPreferences";
import { SIDEBAR_MARK_UNIT } from "./PiBrandMark";

function smoothstep(value: number) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

function drawPixels(canvas: HTMLCanvasElement, preview: boolean, dark: boolean) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !width || !height) return;

  const scale = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  // Mirror the field vertically without changing the seeded dots or their colors.
  ctx.setTransform(1, 0, 0, -1, 0, canvas.height);
  const palette = getComputedStyle(canvas);
  const colors = ["--pi-blue", "--pi-coral", "--pi-yellow"].map(token => palette.getPropertyValue(token).trim());
  const neutral = palette.getPropertyValue("--text-secondary").trim();
  const neutralAlpha = dark ? 0.11 : 0.13;
  const gap = preview ? 5 : 18;
  const block = preview ? 4 : 5;
  const accents: { left: number; top: number; alpha: number; pick: number }[] = [];
  const accentSize = Math.round(SIDEBAR_MARK_UNIT * scale / (preview ? 2 : 1));
  const dotSize = Math.round((preview ? 1 : 2) * scale);
  ctx.fillStyle = neutral;
  ctx.globalAlpha = neutralAlpha;

  // Seed each block independently so resizing preserves candidate positions.
  for (let col = 0; col * gap < width; col += block) {
    for (let row = 0; row * gap < height; row += block) {
      let seed = 1204 + col * 7919 + row * 104729 + col * row * 347;
      const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
      const accent = Math.floor(random() * block * block);
      const pick = random();
      for (let i = 0; i < block * block; i++) {
        const x = (col + i % block) * gap + Math.floor(gap / 2);
        const y = (row + Math.floor(i / block)) * gap + Math.floor(gap / 2);
        const u = x / width;
        const v = y / height;
        // With y measured from the bottom, the band slopes down to the right.
        const center = 0.44 + 0.145 * Math.cos(Math.PI * u);
        // Let the lower edge fade more gradually on the left.
        const spread = 0.225 + (v < center ? 0.1 * Math.max(0, 1 - 2 * u) : 0);
        const distance = (v - center) / spread;
        const density = Math.exp(-distance * distance);
        const thinning = Math.max(0, u - 0.5) * Math.max(0, 1 - 2 * v);
        // Ease into the right edge, with a stronger fade in the bottom quarter.
        const right = smoothstep(2 * u - 1);
        const lowerRight = right * smoothstep(1 - 4 * v);
        const visibility = (1 - thinning) * (1 - 0.05 * right - 0.2 * lowerRight);
        const colored = i === accent;
        const power = density * (0.38 + 0.8 * random());
        const chance = colored ? Math.min(1, density * 2.5) : smoothstep(density);
        if (random() > chance * visibility || (colored && power < 0.045)) continue;

        // Fade neutral dots by spacing alone. Snap to device pixels so fractional
        // display scaling doesn't give adjacent squares different edge weights.
        const size = colored ? accentSize : dotSize;
        const left = Math.round(x * scale - size / 2);
        const originalTop = Math.round(y * scale - size / 2);
        if (left + size > canvas.width || originalTop + size > canvas.height) continue;

        // Taper the existing field, not the sampling mask: keep the same dots
        // and palette while pulling the right edge 12% closer to the centerline.
        const top = Math.round((y + (center * height - y) * 0.12 * u) * scale - size / 2);
        if (colored) {
          const alpha = 0.88 * power ** 0.68 * (1 - 0.2 * lowerRight);
          accents.push({ left, top, alpha, pick });
        } else {
          ctx.fillRect(left, top, size, size);
        }
      }
    }
  }

  // Assign only visible accents. Nearby triples get one of each color, in a
  // seeded order. An incomplete group can only draw from blue and coral.
  for (let start = 0; start < accents.length; start += 3) {
    const end = Math.min(start + 3, accents.length);
    const available = end - start === 3 ? colors.slice() : colors.slice(0, 2);
    for (let i = start; i < end; i++) {
      const { left, top, alpha, pick } = accents[i];
      const index = Math.floor(pick * available.length);
      ctx.fillStyle = available.splice(index, 1)[0];
      ctx.globalAlpha = alpha;
      ctx.fillRect(left, top, accentSize, accentSize);
    }
  }
}

/** A static field: no animation loop or DOM element per pixel. */
export function PixelField({ preview = false }: { preview?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const dark = useDarkMode();
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => drawPixels(canvas, preview, dark));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [preview, dark]);
  return <canvas ref={ref} className="pixel-field" aria-hidden="true" />;
}
