import { usageResponse } from "./usage-response.mjs";

const ANTHROPIC_BASE = "https://api.anthropic.com";

function usageWindow(window) {
  if (!Number.isFinite(window?.utilization)) return null;
  const reset = typeof window.resets_at === "string" ? Date.parse(window.resets_at) : NaN;
  return {
    remaining: Math.max(0, Math.min(100, 100 - window.utilization)),
    resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : null,
  };
}

// Claude reports spending, not a credit balance. Never mix this with the
// included subscription windows or assume a missing monthly cap is zero.
function extraSpend(extra) {
  if (extra?.is_enabled !== true || !Number.isFinite(extra.used_credits)) return null;
  const { currency = "USD", decimal_places: decimals = 2 } = extra;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      !Number.isInteger(decimals) || decimals < 0 || decimals > 6) return null;
  const scale = 10 ** decimals;
  return {
    currency,
    used: extra.used_credits / scale,
    limit: Number.isFinite(extra.monthly_limit) ? extra.monthly_limit / scale : null,
  };
}

export function claudeUsageSnapshot(data) {
  const fiveHour = usageWindow(data?.five_hour);
  const weekly = usageWindow(data?.seven_day);
  const sonnet = usageWindow(data?.seven_day_sonnet);
  const opus = usageWindow(data?.seven_day_opus);
  const extra = extraSpend(data?.extra_usage);
  if (!fiveHour && !weekly && !sonnet && !opus && !extra) throw new Error("Missing Claude usage");
  return { fiveHour, weekly, sonnet, opus, extra };
}

export async function readClaudeUsage(runtime, signal, cached) {
  if (runtime.getProvider("anthropic")?.baseUrl !== ANTHROPIC_BASE) return null;
  if ((await runtime.checkAuth("anthropic", { signal }))?.type !== "oauth") return null;
  const resolved = await runtime.getAuth("anthropic", { signal });
  if (resolved?.source !== "OAuth" || !resolved.auth.apiKey) return null;
  const token = resolved.auth.apiKey;
  const headers = {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": "Pi-n",
    Accept: "application/json",
  };
  return cached(token, async () => {
    const response = await fetch(`${ANTHROPIC_BASE}/api/oauth/usage`, { signal, redirect: "error", headers });
    return usageResponse(response, "Claude", claudeUsageSnapshot);
  }, async () => {
    const response = await fetch(`${ANTHROPIC_BASE}/api/oauth/profile`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]), redirect: "error", headers,
    });
    if (!response.ok) return response.body?.cancel();
    return (await response.json())?.account?.email;
  });
}
