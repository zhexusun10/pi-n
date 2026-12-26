import type { TranscriptItem } from "../types";
import { fileToolKind } from "./fileChangeActivity";

/** Use the result block, not the file extension: read can return text or an
 * omission notice even for an image path. Pi returns one image per read. */
export function toolReadImage(toolName: string, content: unknown): TranscriptItem["readImage"] {
  if (fileToolKind(toolName) !== "read" || !Array.isArray(content)) return;
  const image = content.find(part => part?.type === "image");
  if (!image) return;
  if (image.piNReadImageId !== undefined) {
    // A damaged snapshot reference must never fall back to a different file.
    if (typeof image.piNReadImageId !== "string" || !/^[a-f0-9]{40}$/.test(image.piNReadImageId)) return;
    return { kind: "snapshot", id: image.piNReadImageId };
  }
  if (typeof image.data === "string" && image.data && typeof image.mimeType === "string") {
    return { kind: "inline", mimeType: image.mimeType, data: image.data };
  }
  if (image.omitted === true) return { kind: "workspace" };
}

/** Display-only limit. Agent tool results and saved Pi sessions are not trimmed. */
export const TOOL_OUTPUT_PREVIEW_BYTES = 100 * 1024;
const ELLIPSIS = "\n...";

interface ResultDetails {
  truncation?: { truncated?: boolean };
}

/** A log path alone also appears in background receipts and complete results. */
export function toolResultTruncated(details: ResultDetails | undefined, text: string): boolean {
  return details?.truncation?.truncated ??
    (text.includes("[Showing lines") || text.includes("[Showing last ") || text.includes("[Output truncated") ||
      (text.includes("Warning: truncated output (original token count: ") && text.includes("\nTotal output lines: ")) ||
      (text.includes("[Line 1 is ") && text.includes("Full output:")));
}

export function toolOutputForCopy(toolName: string, text: string): string {
  if (toolName !== "codemode") return text;
  // Pi ends the header block with a newline; toolOutputPreview adds one between blocks.
  return text.replace(/^Script (?:completed|failed)\r?\nWall time \d+(?:\.\d+)? seconds\r?\nOutput:(?:\r?\n(?:\r?\n)?|$)/, "");
}

/** Scan only the bounded prefix, without encoding/copying a giant whole string. */
export function truncateToolText(text: string): { text: string; truncated: boolean } {
  let bytes = 0, end = 0, previewEnd = 0;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + size > TOOL_OUTPUT_PREVIEW_BYTES) break;
    bytes += size;
    end += point > 0xffff ? 2 : 1;
    if (bytes <= TOOL_OUTPUT_PREVIEW_BYTES - ELLIPSIS.length) previewEnd = end;
  }
  return end === text.length ? { text, truncated: false }
    : { text: text.slice(0, previewEnd) + ELLIPSIS, truncated: true };
}

/** Match the protocol's text-block joining, but never join unbounded results. */
export function toolOutputPreview(content: unknown): { text: string; truncated: boolean } {
  if (typeof content === "string") return truncateToolText(content);
  if (!Array.isArray(content)) return { text: "", truncated: false };
  const parts: string[] = [];
  // One extra code unit guarantees the byte limiter can detect truncation.
  let remaining = TOOL_OUTPUT_PREVIEW_BYTES + 1;
  for (const part of content) {
    if (part?.type !== "text") continue;
    if (parts.length) { parts.push("\n"); remaining--; }
    if (remaining <= 0) break;
    const text = typeof part.text === "string" ? part.text : "";
    parts.push(text.slice(0, remaining));
    remaining -= Math.min(text.length, remaining);
    if (remaining === 0) break;
  }
  return truncateToolText(parts.join(""));
}

/**
 * `write`/`edit` arguments carry whole file bodies, so a tool card's argument
 * tree can be megabytes even when its result is bounded. Keep a preview of each
 * string value; JSON shape, keys and small values stay intact so the card can
 * still explain what the tool was asked to do. Returns the input untouched when
 * nothing needed cutting (identity matters for memoized rows).
 */
export function truncateToolArgs<T extends Record<string, unknown> | undefined>(args: T):
  { args: T; truncated: boolean } {
  if (!args || typeof args !== "object") return { args, truncated: false };
  let truncated = false;
  // Return original containers when nothing below changed, so memoized rows keep
  // their identity and small arguments allocate nothing.
  const bound = (value: unknown): unknown => {
    if (typeof value === "string") {
      const preview = truncateToolText(value);
      if (!preview.truncated) return value;
      truncated = true;
      return preview.text;
    }
    if (Array.isArray(value)) {
      let next = value;
      for (let index = 0; index < value.length; index++) {
        const boundedItem = bound(value[index]);
        if (boundedItem === value[index]) continue;
        if (next === value) next = value.slice();
        next[index] = boundedItem;
      }
      return next;
    }
    if (value && typeof value === "object") {
      const original = value as Record<string, unknown>;
      let next = original;
      for (const key of Object.keys(original)) {
        const boundedItem = bound(original[key]);
        if (boundedItem === original[key]) continue;
        // Spread preserves literal __proto__ keys as own data properties.
        // Copy only changed containers; unchanged argument subtrees stay shared.
        if (next === original) next = { ...original };
        next[key] = boundedItem;
      }
      return next;
    }
    return value;
  };
  const bounded = bound(args) as T;
  return truncated ? { args: bounded, truncated } : { args, truncated: false };
}
