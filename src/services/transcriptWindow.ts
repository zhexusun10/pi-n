import { utf8Bytes } from "../lib/BoundedLruCache";

export type TranscriptProjectionMode = "summary" | "cards";

/** A contiguous byte range. Older reads move start; live reads move end.
 * The two cursors must never be interchanged, even when requests overlap. */
export interface TranscriptWindow {
  text: string;
  start: number;
  end: number;
  total: number;
  settled: boolean;
  /** A bounded detail read could not cover this mounted history. Keep paging
   * its projection and hydrate individual card bodies instead. */
  keepProjection?: boolean;
  summaryOnly?: boolean;
  projection?: TranscriptProjectionMode;
  steerOffsets?: Record<string, number>;
  steerOffsetsAuthoritative?: boolean;
}

export interface TranscriptPage {
  content: string;
  startOffset: number;
  nextOffset: number;
  totalBytes: number;
  summaryOnly?: boolean;
  projection?: string;
  steerOffsets?: Record<string, number>;
  steerOffsetsAuthoritative?: boolean;
}

export function normalizeTranscriptProjection(value: { summaryOnly?: boolean; projection?: string } | null | undefined): TranscriptProjectionMode | undefined {
  if (!value) return undefined;
  if (value.projection === "summary" || value.summaryOnly) return "summary";
  if (value.projection === "cards") return "cards";
  return undefined;
}

/** Toggling presentation need not downgrade an already loaded projection.
 * If a detail page was too short, keep the wider reader for this mount. */
export function targetTranscriptProjection(
  current: TranscriptWindow | null | undefined,
  options: { full: boolean; summary: boolean; cards: boolean },
): TranscriptProjectionMode | undefined {
  const projection = normalizeTranscriptProjection(current);
  if (current?.keepProjection) return projection;
  if (options.full) return undefined;
  if (options.summary) return current ? projection : "summary";
  if (current && !projection) return undefined;
  return options.cards ? "cards" : undefined;
}

export function windowFromPage(page: TranscriptPage, settled: boolean): TranscriptWindow {
  const start = page.startOffset;
  const projection = normalizeTranscriptProjection(page);
  const summaryOnly = projection === "summary";
  // Comparisons alone accept NaN/Infinity totals and fractional byte cursors.
  // Those can poison the cache or keep an incomplete-page poll spinning forever.
  if (![start, page.nextOffset, page.totalBytes].every(value => Number.isSafeInteger(value) && value >= 0) ||
      page.nextOffset < start || page.nextOffset > page.totalBytes ||
      (!projection && utf8Bytes(page.content) !== page.nextOffset - start)) throw new Error("Invalid transcript byte range");
  return {
    text: page.content, start, end: page.nextOffset, total: page.totalBytes, settled,
    ...(summaryOnly ? { summaryOnly: true } : {}),
    ...(projection ? { projection } : {}),
    ...(page.steerOffsets !== undefined ? { steerOffsets: page.steerOffsets } : {}),
    ...(page.steerOffsetsAuthoritative !== undefined ? { steerOffsetsAuthoritative: page.steerOffsetsAuthoritative } : {}),
  };
}

/** Projection sizes differ, but their cursors always refer to the raw log.
 * Compare against the latest window: an older page or a live update may have
 * landed while the replacement was in flight. */
export function coversTranscriptWindow(candidate: TranscriptWindow, current: TranscriptWindow | null | undefined): boolean {
  return !current || (candidate.start <= current.start && candidate.end >= current.end);
}

/** A compact page can represent far more history than a detailed tail.
 * Never splice their strings at raw offsets. If the upgrade would remove
 * rows, keep the original reader and let it fetch any newly reported bytes. */
export function retainTranscriptCoverage(next: TranscriptWindow, current: TranscriptWindow | null | undefined): TranscriptWindow {
  if (!current || coversTranscriptWindow(next, current)) return next;
  return { ...current, keepProjection: true, total: Math.max(current.total, next.total) };
}

export function appendTranscriptPage(window: TranscriptWindow, page: TranscriptPage, settled: boolean): TranscriptWindow {
  const next = windowFromPage(page, settled);
  if (normalizeTranscriptProjection(window) !== normalizeTranscriptProjection(next)) throw new Error("Mismatched transcript projection");
  if (next.start !== window.end) throw new Error("Non-contiguous transcript append");
  return {
    ...window,
    text: window.text + next.text, end: next.end, total: next.total, settled,
    steerOffsets: next.steerOffsets ?? window.steerOffsets,
    steerOffsetsAuthoritative: next.steerOffsetsAuthoritative ?? window.steerOffsetsAuthoritative,
  };
}

function checkPrepend(window: TranscriptWindow, older: TranscriptWindow) {
  if (normalizeTranscriptProjection(window) !== normalizeTranscriptProjection(older)) throw new Error("Mismatched transcript projection");
  if (older.end !== window.start || older.start >= window.start) throw new Error("Non-contiguous transcript history");
}

/** Validate a fetched page before holding it outside the layout. A malformed or
 * non-contiguous response must be reported immediately, not from a later scroll
 * event after the request's error handler has already finished. */
export function validateTranscriptPrepend(window: TranscriptWindow, page: TranscriptPage): TranscriptWindow {
  const older = windowFromPage(page, window.settled);
  checkPrepend(window, older);
  return older;
}

export function prependTranscriptPage(window: TranscriptWindow, page: TranscriptPage): TranscriptWindow {
  return prependTranscriptWindow(window, windowFromPage(page, window.settled));
}

/** A held page has already been byte-validated. Join it to the latest live
 * suffix without scanning its UTF-8 content again in the scroll handler. */
export function prependTranscriptWindow(window: TranscriptWindow, older: TranscriptWindow): TranscriptWindow {
  checkPrepend(window, older);
  return {
    ...window,
    text: older.text + window.text, start: older.start, total: Math.max(window.total, older.total),
    steerOffsets: window.steerOffsets ?? older.steerOffsets,
    steerOffsetsAuthoritative: window.steerOffsetsAuthoritative ?? older.steerOffsetsAuthoritative,
  };
}

/** Only the rendered view receives a synthetic newline; never advance a byte
 * cursor or concatenate a future page to a synthetic byte. */
export function renderTranscriptWindow(window: TranscriptWindow): string {
  return window.settled && window.end === window.total && window.text && !window.text.endsWith("\n")
    ? window.text + "\n" : window.text;
}
