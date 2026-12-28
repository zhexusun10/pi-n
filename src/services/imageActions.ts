import { getTauriInvoke, isMacosTauriDesktop, isTauriDesktop } from "./desktopPlatform";
import { getRegisteredImageBlob, readOriginalImage } from "./originalImagePreview";
import { imageApi } from "./backend/images";

export interface ImageActionTarget {
  src: string;
  originalPath?: string;
  runId?: string;
  sessionOriginalKey?: string;
  workspacePath?: string;
  name?: string;
  alt?: string;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/svg+xml": "svg",
};

const KNOWN_IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg",
]);

export function canSaveImageAs(): boolean {
  return isMacosTauriDesktop();
}

export function suggestImageFilename(options: {
  workspacePath?: string;
  name?: string;
  alt?: string;
  mimeType?: string;
}): string {
  const mime = (options.mimeType || "").split(";", 1)[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime] || "png";
  const rawCandidate =
    options.name?.trim() ||
    options.workspacePath?.trim().split(/[\\/]/).pop()?.trim() ||
    options.alt?.trim() ||
    "";
  const sanitized = rawCandidate
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, "")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!sanitized) {
    return `image.${ext}`;
  }
  const dot = sanitized.lastIndexOf(".");
  if (dot > 0) {
    const stem = sanitized.slice(0, dot).slice(0, 110);
    const existingExt = sanitized.slice(dot + 1).toLowerCase();
    if (
      existingExt === ext ||
      (ext === "jpg" && existingExt === "jpeg") ||
      (!options.mimeType && KNOWN_IMAGE_EXTS.has(existingExt))
    ) {
      return `${stem}.${existingExt}`;
    }
    if (KNOWN_IMAGE_EXTS.has(existingExt)) {
      return `${stem}.${ext}`;
    }
  }
  return `${sanitized.slice(0, 110)}.${ext}`;
}

function decodeDataUrlToBlob(dataUrl: string): Blob | null {
  const trimmed = dataUrl.trim();
  if (!/^data:/i.test(trimmed)) return null;
  const comma = trimmed.indexOf(",");
  if (comma < 0) return null;
  const header = trimmed.slice(5, comma);
  const payload = trimmed.slice(comma + 1);
  const parts = header.split(";").map((part) => part.trim()).filter(Boolean);
  const isBase64 = parts.length > 0 && parts[parts.length - 1].toLowerCase() === "base64";
  const mime = (parts[0] && parts[0].toLowerCase() !== "base64" ? parts[0] : "application/octet-stream");
  if (isBase64) {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

async function resolveImageBlob(target: ImageActionTarget): Promise<Blob> {
  const { src } = target;
  const registered = getRegisteredImageBlob(src);
  if (registered) return registered;
  if (target.originalPath || target.sessionOriginalKey) {
    const original = await readOriginalImage(target, imageApi.getAttachmentImage);
    if (original) return original;
  }
  const decodedData = decodeDataUrlToBlob(src);
  if (decodedData) {
    return decodedData;
  }
  const response = await fetch(src);
  if (!response.ok) {
    throw new Error(`Failed to read image (${response.status})`);
  }
  return response.blob();
}

const imageReferences = new WeakMap<Blob, string>();
type ImageResult = { missing: true } | { path: string | null; reference: string | null };

function filenameFor(target: ImageActionTarget, blob: Blob) {
  return suggestImageFilename({ ...target, mimeType: blob.type || undefined });
}

// The first three bytes are the dialog flag and little-endian UTF-8 name
// length. Blob concatenation avoids building a JS string of the image bytes.
async function nativeImage(target: ImageActionTarget, blob: Blob, command: "save_desktop_image" | "open_desktop_image", prompt = false) {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error("Desktop image IPC is unavailable");
  if (!blob.size || blob.size > 32 * 1024 * 1024) throw new Error("Invalid image size (maximum 32 MiB)");
  const filename = filenameFor(target, blob);
  const reference = imageReferences.get(blob);
  if (reference) {
    const result = await invoke<ImageResult>(command, { reference, filename, prompt });
    // Only an explicit miss before the side effect permits a byte upload.
    if (!("missing" in result)) {
      if (result.reference) imageReferences.set(blob, result.reference);
      return result.path;
    }
    if (result.missing !== true || Object.keys(result).length !== 1) throw new Error("Invalid desktop image response");
    if (imageReferences.get(blob) === reference) imageReferences.delete(blob);
  }
  const name = new TextEncoder().encode(filename);
  const header = new Uint8Array([Number(prompt), name.length & 255, name.length >> 8]);
  const packet = await new Blob([header, name, blob]).arrayBuffer();
  const result = await invoke<ImageResult>(command, packet);
  if ("missing" in result) throw new Error("Missing desktop image");
  if (result.reference) imageReferences.set(blob, result.reference);
  return result.path;
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
}

export async function downloadImage(target: ImageActionTarget): Promise<string | null> {
  const blob = await resolveImageBlob(target);
  if (isTauriDesktop()) return nativeImage(target, blob, "save_desktop_image");
  const filename = filenameFor(target, blob);
  triggerBrowserDownload(blob, filename);
  return filename;
}

export async function saveImageAs(target: ImageActionTarget): Promise<string | null> {
  if (!canSaveImageAs()) return downloadImage(target);
  return nativeImage(target, await resolveImageBlob(target), "save_desktop_image", true);
}

export async function openImageInNewWindow(target: ImageActionTarget): Promise<void> {
  if (isTauriDesktop()) {
    await nativeImage(target, await resolveImageBlob(target), "open_desktop_image");
    return;
  }
  if (typeof window === "undefined") return;
  const blob = await resolveImageBlob(target);
  const objectUrl = URL.createObjectURL(blob);
  const opened = window.open(objectUrl, "_blank", "noopener,noreferrer");
  if (!opened) {
    URL.revokeObjectURL(objectUrl);
    return;
  }
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image for clipboard"));
      el.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width || 1;
    canvas.height = img.naturalHeight || img.height || 1;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas context unavailable");
      ctx.drawImage(img, 0, 0);
      const pngBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (!pngBlob) throw new Error("PNG conversion failed");
      return pngBlob;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function copyImageToClipboard(target: ImageActionTarget): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    return false;
  }
  const pngPromise = (async () => {
    const blob = await resolveImageBlob(target);
    return blobToPngBlob(blob);
  })();
  // Prevent an unhandled rejection if ClipboardItem throws synchronously.
  pngPromise.catch(() => {});
  try {
    // Safari / macOS WKWebView requires navigator.clipboard.write() to be
    // called synchronously within the user gesture; passing a Promise<Blob>
    // inside ClipboardItem preserves user activation across async fetch/decode.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
    return true;
  } catch (syncError) {
    try {
      const pngBlob = await pngPromise;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      return true;
    } catch (error) {
      console.warn("Copy image failed:", error ?? syncError);
      return false;
    }
  }
}
