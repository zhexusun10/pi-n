import type { SessionContext, TokenUsage } from "../types";

/** Pi reports uncached input separately from cache reads and cache writes. */
export function consumedTokenCount(usage?: TokenUsage | null): number | undefined {
  const count = usage?.consumedTokens;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function formatTokenCount(value?: number): string {
  if (value == null || !Number.isSafeInteger(value) || value < 0) return "—";

  if (value > 0 && value < 10) return "<0.01k";
  const thousands = Math.round(value / 10) / 100;
  // Promote rounded values too, so the display never reaches 1000k.
  const useMillions = thousands >= 1_000;
  const count = useMillions ? value / 1_000_000 : thousands;
  return `${count.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 2 })}${useMillions ? "M" : "k"}`;
}

/** Pi reports uncached input, cache reads and cache writes separately. */
export function formatCacheHitRate(usage?: TokenUsage | null): string {
  if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite]
    .every(value => Number.isSafeInteger(value) && value >= 0)) return "—";

  const all = usage.input + usage.cacheRead + usage.cacheWrite;
  const warmInput = usage.warming?.inputTokens ?? 0;
  const warmReads = usage.warming?.cacheRead ?? 0;
  const totalInput = all - warmInput;
  const reads = usage.cacheRead - warmReads;
  if (![all, warmInput, warmReads].every(Number.isSafeInteger) || warmReads < 0 || warmReads > warmInput ||
      reads < 0 || reads > totalInput) return "—";
  return `${totalInput > 0 ? Math.round(reads / totalInput * 100) : 0}%`;
}

/**
 * Totals for the whole Pi session, not one attempt of it: a follow-up or retry
 * resumes the same session file, so its usage keeps accumulating there. The
 * backend aggregates the per-session totals from every Execution and Planner
 * turn that wrote to that session.
 */
export function sessionTokenUsage(
  sessionUsage: Record<string, TokenUsage> | undefined | null,
  sessionId?: string | null,
): TokenUsage | undefined {
  if (!sessionUsage || !sessionId || !Object.hasOwn(sessionUsage, sessionId)) return undefined;
  return sessionUsage[sessionId];
}

/** Same lookup for the session's context snapshot, which never accumulates. */
export function sessionContext(
  sessionContexts: Record<string, SessionContext> | undefined | null,
  sessionId?: string | null,
): SessionContext | undefined {
  if (!sessionContexts || !sessionId || !Object.hasOwn(sessionContexts, sessionId)) return undefined;
  return sessionContexts[sessionId];
}

/** Context recorded by one attempt. A session-level context always describes
 * its newest turn, so an older attempt must use this instead. */
export function attemptSessionContext(
  metrics?: { contextTokens: number; contextPeak: number; contextUsage?: SessionContext } | null,
): SessionContext | undefined {
  const safe = (value?: number) => Number.isSafeInteger(value) && (value as number) >= 0
    ? value as number : undefined;
  if (metrics?.contextUsage) {
    const tokens = safe(metrics.contextUsage.tokens) ?? 0;
    const peak = safe(metrics.contextUsage.peak) ?? 0;
    const window = safe(metrics.contextUsage.window);
    return { tokens, peak: Math.max(tokens, peak), ...(window ? { window } : {}) };
  }
  const tokens = safe(metrics?.contextTokens);
  const peak = safe(metrics?.contextPeak);
  // A turn can end before Pi reports any context.
  if (!tokens && !peak) return undefined;
  return { tokens: tokens ?? 0, peak: Math.max(tokens ?? 0, peak ?? 0) };
}

const knownCount = (value?: number): value is number =>
  value != null && Number.isSafeInteger(value) && value > 0;

/**
 * Pi's estimate of the retained session context, including trailing messages
 * and context edits. A missing window is not inferred from another model.
 * This is not cumulative: each call re-reads the prefix.
 */
export function formatContextUsed(context?: SessionContext | null): string {
  const tokens = context?.tokens;
  const windowTokens = context?.window;
  const used = knownCount(tokens) ? formatTokenCount(tokens) : "—";
  if (!knownCount(windowTokens)) return used;
  const size = `${used} / ${formatTokenCount(windowTokens)}`;
  return knownCount(tokens) ? `${size} (${Math.round(tokens / windowTokens * 100)}%)` : size;
}
