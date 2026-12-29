import { usageResponse } from "./usage-response.mjs";

const CODEX_BASE = "https://chatgpt.com/backend-api";
const PLANS = new Map([
  ["plus", "Plus"], ["pro", "Pro"], ["prolite", "Pro Lite"], ["promax", "Pro Max"],
  ["team", "Business"], ["business", "Business"], ["self_serve_business_prolite", "Business"],
  ["self_serve_business_usage_based", "Business"], ["business_standard", "Business Standard"],
  ["business_premium", "Business Premium"],
  ["free", "Free"], ["go", "Go"], ["edu", "Edu"], ["enterprise", "Enterprise"],
]);

function creditBalance(credits) {
  if (credits?.unlimited === true) return "unlimited";
  const balance = credits?.balance;
  const amount = typeof balance === "string" && balance.trim() ? Number(balance) : balance;
  if (Number.isFinite(amount)) return amount;
  if (credits?.has_credits === true) return "available";
  return credits?.has_credits === false ? 0 : null;
}

// A weekly-only plan can put its week in primary_window. Business seats
// can have different limits even when they share the same plan_type.
export function codexUsageSnapshot(data, now = Date.now()) {
  const limits = data?.rate_limit;
  const windows = [limits?.primary_window, limits?.secondary_window];
  function readWindow(seconds) {
    const entry = windows.find(w => w?.limit_window_seconds === seconds && Number.isFinite(w.used_percent));
    if (!entry) return null;
    const reset = entry.reset_at ?? (Number.isFinite(entry.reset_after_seconds)
      ? Math.floor(now / 1000) + entry.reset_after_seconds : null);
    return {
      remaining: Math.max(0, Math.min(100, 100 - entry.used_percent)),
      resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null,
    };
  }
  const weekly = readWindow(7 * 86400);
  const fiveHour = readWindow(5 * 3600);
  const credits = creditBalance(data?.credits);
  if (!weekly && !fiveHour && credits === null) throw new Error("Missing Codex usage");
  return { plan: PLANS.get(data?.plan_type) ?? null, weekly, fiveHour, credits };
}

// As in Pi's Codex transport, use the workspace claim for account routing.
function codexClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  } catch {
    return null;
  }
}

export async function readCodexUsage(runtime, signal, cached) {
  // Only Pi's Codex OAuth grant can access this route. Don't forward custom
  // provider headers or let a configured URL or redirect receive the token.
  if (runtime.getProvider("openai-codex")?.baseUrl !== CODEX_BASE) return null;
  const resolved = await runtime.getAuth("openai-codex", { signal });
  if (resolved?.source !== "OAuth") return null;
  const token = resolved.auth.apiKey;
  const claims = codexClaims(token);
  const account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof account !== "string" || !account) throw new Error("Missing Codex account");
  return cached(token, async () => {
    const response = await fetch(`${CODEX_BASE}/wham/usage`, {
      signal, redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": account, Accept: "application/json" },
    });
    return usageResponse(response, "Codex", codexUsageSnapshot);
  }, () => claims["https://api.openai.com/profile"]?.email ?? claims.email);
}
