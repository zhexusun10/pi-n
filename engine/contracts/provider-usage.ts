// The host and the browser must agree on which readings can satisfy a poll.
export const usageProviders = ["anthropic", "openai-codex"] as const;
export type UsageProvider = typeof usageProviders[number];
export interface UsageWindow { remaining: number; resetsAt: number | null }
export interface ProviderUsage {
  email?: string;
  weekly: UsageWindow | null;
  fiveHour: UsageWindow | null;
  plan?: string | null;
  credits?: number | "unlimited" | "available" | null;
  sonnet?: UsageWindow | null;
  opus?: UsageWindow | null;
  extra?: { currency: string; used: number; limit: number | null } | null;
}
export type UsageResponse = ProviderUsage | { cached: ProviderUsage; ageMs: number; durationMs?: number; revalidate?: boolean } |
  { retryAfterSeconds: number; cached?: ProviderUsage } | null;

export const usageAge = { turn: 10_000, hover: 15_000, active: 30_000, idle: 60_000, other: 300_000 } as const;
export type UsageAge = typeof usageAge[keyof typeof usageAge];
const retryDelays = [5_000, 15_000, 30_000, 60_000, 120_000];
export function usageRetryDelay(previousFailures: number) {
  return retryDelays[Math.min(previousFailures, retryDelays.length - 1)];
}

export const usageWindows = ["weekly", "fiveHour", "sonnet", "opus"] as const;

// Retire each expired percentage independently. Stable identity also tells
// the host whether an otherwise fresh cache hit needs revalidation.
export function currentUsage(data: ProviderUsage, now: number) {
  let current = data;
  for (const key of usageWindows) {
    const reset = data[key]?.resetsAt;
    if (reset && reset * 1000 <= now) current = { ...current, [key]: null };
  }
  return current;
}

export function nextUsageReset(data: ProviderUsage) {
  let due = Infinity;
  for (const key of usageWindows) {
    const reset = data[key]?.resetsAt;
    if (reset) due = Math.min(due, reset * 1000);
  }
  return due;
}
