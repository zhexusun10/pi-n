/**
 * Preserve the original bytes unless the whole turn exceeds the transport
 * budget. Pi applies model-specific dimensions and byte limits downstream.
 * Only the overflow fallback needs a canvas; bound its backing store.
 */
const MAX_CANVAS_DIMENSION = 4096;
const MAX_WEBP_QUALITY = 0.92;
const MIN_WEBP_QUALITY = 0.6;
const MAX_JPEG_QUALITY = 0.92;
const MIN_JPEG_QUALITY = 0.55;
const QUALITY_SEARCH_TOLERANCE = 0.04;
const QUALITY_SEARCH_MAX_STEPS = 3;
const MAX_SCALE_ROUNDS = 8;
const MIN_SCALE_FACTOR = 0.1;

export interface PreparedVisionImage {
  mimeType: string;
  data: string;
  /** True when the image was resized or re-encoded rather than kept verbatim. */
  compressed: boolean;
  originalWidth?: number;
  originalHeight?: number;
  width?: number;
  height?: number;
}

export interface VisionImageResizeOptions {
  maxWidth?: number;
  maxHeight?: number;
  maxBase64Bytes: number;
}

export function extractBase64FromDataUrl(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  return commaIndex !== -1 ? dataUrl.slice(commaIndex + 1) : dataUrl;
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxWidth = MAX_CANVAS_DIMENSION,
  maxHeight = MAX_CANVAS_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  if (width <= 0 || height <= 0) {
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), scaled: false };
  }
  const ratio = Math.min(1, maxWidth / width, maxHeight / height);
  if (ratio >= 1) {
    return { width: Math.round(width), height: Math.round(height), scaled: false };
  }
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  };
}

/** Reserve only what smaller images actually need, then split the rest
 * among oversized ones. Recompute after each encode to reuse any slack. */
export function computePerImageBase64Budget(remainingBytes: number, files: readonly File[]): number {
  const sizes = files.map(file => Math.ceil(file.size / 3) * 4).sort((a, b) => a - b);
  let bytes = Math.max(0, remainingBytes);
  for (let i = 0; i < sizes.length; i++) {
    const share = Math.floor(bytes / (sizes.length - i) / 4) * 4;
    if (sizes[i] > share) return share;
    bytes -= sizes[i];
  }
  return Math.max(0, remainingBytes);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image"));
    img.src = src;
  });
}

interface EncodedCandidate {
  mimeType: string;
  data: string;
  width: number;
  height: number;
}

function encodeExistingCanvas(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): EncodedCandidate | null {
  const dataUrl = quality !== undefined ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
  if (!dataUrl || !dataUrl.startsWith(`data:${mimeType}`)) {
    return null;
  }
  const data = extractBase64FromDataUrl(dataUrl);
  return data ? { mimeType, data, width: canvas.width, height: canvas.height } : null;
}

function pickSmaller(a: EncodedCandidate | null, b: EncodedCandidate | null): EncodedCandidate | null {
  if (!a) return b;
  if (!b) return a;
  return b.data.length < a.data.length ? b : a;
}

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Sample an alpha-capable image on a tiny canvas to detect transparency and
 * pick a contrasting matte color if JPEG fallback is needed (avoiding invisible
 * white icons/text on transparent backgrounds).
 */
function analyzeTransparencyMatte(
  img: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number,
  initialMimeType: string,
): string {
  if (initialMimeType !== "image/png" && initialMimeType !== "image/webp") {
    return "#ffffff";
  }
  const sampleW = Math.max(1, Math.min(32, naturalWidth));
  const sampleH = Math.max(1, Math.min(32, naturalHeight));
  const sample = document.createElement("canvas");
  sample.width = sampleW;
  sample.height = sampleH;
  try {
    const ctx = sample.getContext("2d");
    if (!ctx || typeof ctx.getImageData !== "function") {
      return "#ffffff";
    }
    ctx.drawImage(img, 0, 0, sampleW, sampleH);
    const pixels = ctx.getImageData(0, 0, sampleW, sampleH).data;
    let hasAlpha = false;
    let weightedLuminance = 0;
    let totalWeight = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3];
      if (a < 250) hasAlpha = true;
      if (a >= 32) {
        const weight = a / 255;
        weightedLuminance += (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) * weight;
        totalWeight += weight;
      }
    }
    if (!hasAlpha) {
      return "#ffffff";
    }
    const avgLuminance = totalWeight > 0 ? weightedLuminance / totalWeight : 0;
    return avgLuminance > 185 ? "#1e1e1e" : "#ffffff";
  } catch {
    return "#ffffff";
  } finally {
    releaseCanvas(sample);
  }
}

/**
 * Draw `img` onto a target-sized canvas, using progressive halving when
 * downscaling by more than 2x so text and 1px UI borders stay sharp.
 */
function createScaledCanvas(
  img: HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number,
): HTMLCanvasElement | null {
  const needsProgressive = srcWidth > targetWidth * 2 || srcHeight > targetHeight * 2;
  let source: CanvasImageSource = img;
  let curW = srcWidth;
  let curH = srcHeight;
  let intermediate: HTMLCanvasElement | null = null;

  try {
    if (needsProgressive) {
      while (curW > targetWidth * 2 || curH > targetHeight * 2) {
        const nextW = Math.max(targetWidth, Math.ceil(curW / 2));
        const nextH = Math.max(targetHeight, Math.ceil(curH / 2));
        if (nextW === curW && nextH === curH) break;
        const stepCanvas = document.createElement("canvas");
        stepCanvas.width = nextW;
        stepCanvas.height = nextH;
        const stepCtx = stepCanvas.getContext("2d");
        if (!stepCtx) {
          releaseCanvas(stepCanvas);
          break;
        }
        stepCtx.imageSmoothingEnabled = true;
        stepCtx.imageSmoothingQuality = "high";
        stepCtx.drawImage(source, 0, 0, nextW, nextH);
        releaseCanvas(intermediate);
        intermediate = stepCanvas;
        source = stepCanvas;
        curW = nextW;
        curH = nextH;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      releaseCanvas(canvas);
      return null;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
    return canvas;
  } finally {
    releaseCanvas(intermediate);
  }
}

function paintMatteBehindCanvas(canvas: HTMLCanvasElement, matteColor: string) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = matteColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.globalCompositeOperation = "source-over";
}

interface QualitySearchResult {
  fit: EncodedCandidate | null;
  smallest: EncodedCandidate | null;
  supported: boolean;
}

/**
 * Binary-search encoder quality in [minQuality, maxQuality] to find the highest
 * quality that fits within `maxBytes` using at most ~5 encodes (usually 1-2).
 */
function binarySearchQuality(
  canvas: HTMLCanvasElement,
  mimeType: string,
  maxBytes: number,
  minQuality: number,
  maxQuality: number,
): QualitySearchResult {
  const high = encodeExistingCanvas(canvas, mimeType, maxQuality);
  if (!high) {
    return { fit: null, smallest: null, supported: false };
  }
  if (high.data.length <= maxBytes) {
    return { fit: high, smallest: high, supported: true };
  }

  const low = encodeExistingCanvas(canvas, mimeType, minQuality);
  if (!low) {
    return { fit: null, smallest: high, supported: true };
  }
  if (low.data.length > maxBytes) {
    return { fit: null, smallest: pickSmaller(high, low), supported: true };
  }

  let lo = minQuality;
  let hi = maxQuality;
  let bestFit = low;
  let smallest = pickSmaller(high, low);

  for (let step = 0; step < QUALITY_SEARCH_MAX_STEPS && hi - lo > QUALITY_SEARCH_TOLERANCE; step++) {
    const mid = Math.round(((lo + hi) / 2) * 100) / 100;
    if (mid <= lo || mid >= hi) break;
    const candidate = encodeExistingCanvas(canvas, mimeType, mid);
    if (!candidate) break;
    smallest = pickSmaller(smallest, candidate);
    if (candidate.data.length <= maxBytes) {
      bestFit = candidate;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return { fit: bestFit, smallest, supported: true };
}

function computeNextAdaptiveScale(
  currentScale: number,
  smallestBytes: number | null,
  maxBase64Bytes: number,
): number {
  if (!smallestBytes || smallestBytes <= maxBase64Bytes) {
    return currentScale * 0.72;
  }
  // Byte size scales roughly with pixel area (~scale^2); add a small safety margin.
  const estimatedRatio = Math.sqrt(maxBase64Bytes / smallestBytes) * 0.92;
  const clampedRatio = Math.max(0.45, Math.min(0.85, estimatedRatio));
  return currentScale * clampedRatio;
}

export async function prepareVisionImageAttachment(
  file: File,
  initialMimeType: string,
  existingPreviewUrl: string | null,
  options: VisionImageResizeOptions,
): Promise<PreparedVisionImage> {
  const { maxWidth, maxHeight, maxBase64Bytes } = options;
  const preview = existingPreviewUrl?.startsWith("data:") ? existingPreviewUrl : null;
  const originalSize = preview ? extractBase64FromDataUrl(preview).length : Math.ceil(file.size / 3) * 4;
  if (originalSize <= maxBase64Bytes) {
    const data = extractBase64FromDataUrl(preview ?? await readFileAsDataUrl(file));
    if (data.length <= maxBase64Bytes) return { mimeType: initialMimeType, data, compressed: false };
  }

  if (typeof Image === "undefined" || typeof document === "undefined") {
    throw new Error("Image exceeds maximum supported size");
  }
  let temporaryObjectUrl: string | undefined;
  try {
    let src = preview ?? (existingPreviewUrl?.startsWith("blob:") ? existingPreviewUrl : null);
    if (!src && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      temporaryObjectUrl = URL.createObjectURL(file);
      src = temporaryObjectUrl;
    }
    const img = await loadHtmlImage(src ?? await readFileAsDataUrl(file));
    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    const initialTarget = computeScaledDimensions(naturalWidth, naturalHeight, maxWidth, maxHeight);
    let jpegMatte: string | undefined;

    let webpSupported: boolean | null = null;
    let scale = 1;
    let prevWidth = Infinity;
    let prevHeight = Infinity;

    for (let round = 0; round < MAX_SCALE_ROUNDS && scale >= MIN_SCALE_FACTOR; round++) {
      let width = Math.max(1, Math.round(initialTarget.width * scale));
      let height = Math.max(1, Math.round(initialTarget.height * scale));
      if (round > 0 && width >= prevWidth && height >= prevHeight) {
        width = Math.max(1, Math.floor(prevWidth * 0.8));
        height = Math.max(1, Math.floor(prevHeight * 0.8));
        if (width === prevWidth && height === prevHeight) break;
      }
      prevWidth = width;
      prevHeight = height;

      const canvas = createScaledCanvas(img, naturalWidth, naturalHeight, width, height);
      if (!canvas) continue;

      let scaleSmallest: EncodedCandidate | null = null;
      try {
        // Keep a resized PNG lossless if it fits, even if WebP would be smaller.
        if (round === 0 && initialMimeType === "image/png") {
          const png = encodeExistingCanvas(canvas, "image/png");
          scaleSmallest = pickSmaller(scaleSmallest, png);
          if (png && png.data.length <= maxBase64Bytes) {
            return { ...png, compressed: true, originalWidth: naturalWidth, originalHeight: naturalHeight };
          }
        }
        if (webpSupported !== false) {
          const webp = binarySearchQuality(canvas, "image/webp", maxBase64Bytes, MIN_WEBP_QUALITY, MAX_WEBP_QUALITY);
          webpSupported = webp.supported;
          scaleSmallest = pickSmaller(scaleSmallest, webp.smallest);
          if (webp.fit) {
            return { ...webp.fit, compressed: true, originalWidth: naturalWidth, originalHeight: naturalHeight };
          }
        }
        jpegMatte ??= analyzeTransparencyMatte(img, naturalWidth, naturalHeight, initialMimeType);
        paintMatteBehindCanvas(canvas, jpegMatte);
        const jpegSearch = binarySearchQuality(
          canvas,
          "image/jpeg",
          maxBase64Bytes,
          MIN_JPEG_QUALITY,
          MAX_JPEG_QUALITY,
        );
        scaleSmallest = pickSmaller(scaleSmallest, jpegSearch.smallest);
        if (jpegSearch.fit) {
          return { ...jpegSearch.fit, compressed: true, originalWidth: naturalWidth, originalHeight: naturalHeight };
        }
      } finally {
        // Release GPU backing store promptly on WebKit/WKWebView.
        releaseCanvas(canvas);
      }

      scale = computeNextAdaptiveScale(
        scale,
        scaleSmallest ? scaleSmallest.data.length : null,
        maxBase64Bytes,
      );
    }

    throw new Error("Image exceeds maximum supported size after compression");
  } finally {
    if (temporaryObjectUrl) URL.revokeObjectURL(temporaryObjectUrl);
  }
}
