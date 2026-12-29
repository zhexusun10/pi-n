import { createHmac } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentDir } from "./agent-dir.mjs";
import { writeJson } from "./atomic-file.mjs";
import { currentUsage, usageAge, usageProviders, usageRetryDelay, usageWindows } from "./contracts/provider-usage.ts";

const allowedAges = new Set(Object.values(usageAge));
const MAX_AGE = 24 * 60 * 60_000;

function displayEmail(value) {
  if (typeof value !== "string") return;
  const email = value.trim();
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) return email;
}

function pathFor(provider) {
  return join(resolveAgentDir(), `usage-${provider}.json`);
}

// Only normalized quota data is persisted. Bind it to the current Pi grant,
// including opaque Claude grants, without writing a token or account ID.
// A rotated grant is a cache miss. Never trust an unverified local DTO.
function tag(token, provider, record) {
  return createHmac("sha256", token).update(`pi-n:usage:v1:${provider}:`).update(JSON.stringify(record)).digest("hex");
}

function restore(provider, token) {
  try {
    const { record, signature } = JSON.parse(readFileSync(pathFor(provider), "utf8"));
    if (record && signature === tag(token, provider, record)) return record;
  } catch { /* Missing or damaged cache: use the provider. */ }
}

// A quota-only poll must not erase credits or renew their original lifetime.
function usageWithCredits({ data, priorCredits }, now) {
  if (!priorCredits || now - priorCredits.at >= MAX_AGE) return data;
  return { ...data, credits: priorCredits.value };
}

function cachedUsage(record, now) {
  if (!record || now < record.at || now - record.at >= MAX_AGE) return;
  const ageMs = now - record.at;
  const data = usageWithCredits(record, now);
  const cached = currentUsage(data, now);
  const hit = { cached, ageMs, ...(record.durationMs && { durationMs: record.durationMs }) };
  if (cached === data) return hit;
  // One reset must not erase other limits during a cold start or cooldown.
  // A partial reading can paint immediately but cannot satisfy a live poll.
  if (usageWindows.some(key => cached[key]) || cached.credits != null || cached.extra) {
    return { ...hit, revalidate: true };
  }
}

// One host serves all windows. A warm start may return an older reading
// immediately; the client follows it with a normal age-bounded refresh.
export class ProviderUsageCache {
  slots = new Map();

  clear(provider) {
    if (!usageProviders.includes(provider)) return;
    this.slots.delete(provider);
    try { rmSync(pathFor(provider), { force: true }); } catch { /* Best effort. */ }
  }

  async read(provider, token, request, load, loadEmail) {
    const owner = tag(token, provider, null);
    let slot = this.slots.get(provider);
    if (slot?.owner !== owner) {
      slot = { owner, record: restore(provider, token), retryAt: 0, failures: 0 };
      this.slots.set(provider, slot);
    }
    const result = await this.readQuota(slot, provider, token, request, load);
    if (!result || (result.retryAfterSeconds && !result.cached)) return result;

    // Profile lookups are optional and shared once per grant, never persisted.
    if (loadEmail && !result.retryAfterSeconds) {
      slot.email ??= Promise.resolve().then(loadEmail).then(displayEmail).catch(() => undefined);
    }
    const email = await slot.email;
    if (this.slots.get(provider) !== slot) return null;
    if (!email) return result;
    return result.cached
      ? { ...result, cached: { ...result.cached, email } }
      : { ...result, email };
  }

  async readQuota(slot, provider, token, request, load) {
    const now = Date.now();
    const hit = cachedUsage(slot.record, now);
    const maxAge = allowedAges.has(request.maxAgeMs) ? request.maxAgeMs : usageAge.hover;
    if (now < slot.retryAt) {
      return { retryAfterSeconds: Math.ceil((slot.retryAt - now) / 1000), cached: hit?.cached };
    }
    if (hit && (request.cacheFirst === true || (!hit.revalidate && hit.ageMs < maxAge))) return hit;
    if (slot.pending) {
      const data = await slot.pending;
      // A second window may be waiting for a post-turn sample. Let it
      // distinguish when the shared read started from when it finished.
      if (!data || data.retryAfterSeconds) return data;
      return { cached: data, ageMs: 0, durationMs: slot.record.durationMs };
    }
    slot.pending = load().then(({ email, ...data }) => {
      // A replaced grant can no longer publish to any waiting window or disk.
      if (this.slots.get(provider) !== slot) return null;
      if (data.retryAfterSeconds) {
        slot.retryAt = Date.now() + data.retryAfterSeconds * 1000;
        return data;
      }
      slot.email = displayEmail(email) ?? slot.email;
      slot.failures = 0;
      const at = Date.now();
      const record = { at, durationMs: Math.max(0, at - now), data };
      if (provider === "openai-codex" && data.credits == null && hit?.cached.credits != null) {
        record.priorCredits = slot.record.priorCredits ?? { at: slot.record.at, value: hit.cached.credits };
      }
      slot.record = record;
      try {
        writeJson(pathFor(provider), { record, signature: tag(token, provider, record) });
      } catch { /* Read-only profile: keep the in-memory snapshot. */ }
      return usageWithCredits(record, at);
    }).catch(error => {
      slot.retryAt = Date.now() + usageRetryDelay(slot.failures++);
      throw error;
    }).finally(() => { slot.pending = undefined; });
    return slot.pending;
  }
}
