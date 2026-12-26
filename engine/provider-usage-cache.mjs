import { createHmac } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentDir } from "./agent-dir.mjs";
import { writeJson } from "./atomic-file.mjs";

const RECOVERY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const MAX_AGE = 24 * 60 * 60_000;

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

function usable(record, now) {
  if (!record || now < record.at || now - record.at >= MAX_AGE) return false;
  const { weekly, fiveHour, sonnet, opus } = record.data;
  return ![weekly, fiveHour, sonnet, opus].some(limit => limit?.resetsAt && limit.resetsAt * 1000 <= now);
}

// One host serves all windows. A warm start may return an older reading
// immediately; the client follows it with a normal age-bounded refresh.
export class ProviderUsageCache {
  slots = new Map();

  clear(provider) {
    if (provider !== "anthropic" && provider !== "openai-codex") return;
    this.slots.delete(provider);
    try { rmSync(pathFor(provider), { force: true }); } catch { /* Best effort. */ }
  }

  async read(provider, token, request, load) {
    const owner = tag(token, provider, null);
    let slot = this.slots.get(provider);
    if (slot?.owner !== owner) {
      slot = { owner, record: restore(provider, token), retryAt: 0, failures: 0 };
      this.slots.set(provider, slot);
    }
    const now = Date.now();
    const record = usable(slot.record, now) ? slot.record : undefined;
    const ageMs = record ? now - record.at : Infinity;
    const maxAge = [10_000, 15_000, 30_000, 60_000, 300_000].includes(request.maxAgeMs) ? request.maxAgeMs : 15_000;
    if (now < slot.retryAt) {
      return { retryAfterSeconds: Math.ceil((slot.retryAt - now) / 1000), cached: record?.data };
    }
    if (record && (ageMs < maxAge || request.cacheFirst === true)) {
      return { cached: record.data, ageMs };
    }
    if (slot.pending) return slot.pending;
    slot.pending = load().then(data => {
      if (data.retryAfterSeconds) {
        slot.retryAt = Date.now() + data.retryAfterSeconds * 1000;
        return data;
      }
      slot.failures = 0;
      slot.record = { at: Date.now(), data };
      // A superseded request must not repopulate a logged-out account.
      if (this.slots.get(provider) === slot) {
        try {
          writeJson(pathFor(provider), { record: slot.record, signature: tag(token, provider, slot.record) });
        } catch { /* Read-only profile: keep the in-memory snapshot. */ }
      }
      return data;
    }).catch(error => {
      slot.retryAt = Date.now() + RECOVERY_MS[Math.min(slot.failures++, RECOVERY_MS.length - 1)];
      throw error;
    }).finally(() => { slot.pending = undefined; });
    return slot.pending;
  }
}
