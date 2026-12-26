import {
  currentUsage, nextUsageReset, usageAge, usageRetryDelay,
  type ProviderUsage, type UsageAge, type UsageProvider, type UsageResponse,
} from "../../engine/contracts/provider-usage";
import type { RunIndicator } from "./runIndicators";

type Indicators = Record<string, RunIndicator>;
type Snapshot = ProviderUsage | null | "error" | undefined;
type Load = (options: { cacheFirst: boolean; maxAgeMs: UsageAge }, signal: AbortSignal) => Promise<UsageResponse>;
const TURN_SETTLE_MS = 2_000;
const RESET_SETTLE_MS = 3_000;

// React reads before subscribing, including after a suspended clock. Build
// one immutable view per reset at publication so reads never start timers,
// notify listeners or allocate a fresh snapshot for the same time window.
type Reading = { value: Snapshot; until: number; next?: Reading };
function reading(value: Snapshot): Reading {
  if (!value || value === "error") return { value, until: Infinity };
  const until = nextUsageReset(value);
  // Each step retires at least one of the four quota windows.
  return { value, until, next: Number.isFinite(until) ? reading(currentUsage(value, until)) : undefined };
}

function activity(provider: UsageProvider, before: Indicators, runs: Indicators) {
  let busy = false, active = false, finished = false;
  for (const id in runs) {
    const run = runs[id], prior = before[id];
    const using = run.usageProviders?.includes(provider);
    if (run.working) {
      busy = true;
      if (using) active = true;
    }
    // The Planner may hand off to another provider. A short turn can also
    // complete without a render in which it appeared busy.
    if (!id.startsWith("pending-") && (
      (prior?.working && prior.usageProviders?.includes(provider) && !(run.working && using)) ||
      (!run.working && using && run.completion && run.completion !== prior?.completion)
    )) finished = true;
    if (active && finished) break;
  }
  return { interval: active ? usageAge.active : busy ? usageAge.other : usageAge.idle, finished };
}

// One live grant in this window owns the last confirmed reading. Its first
// subscriber starts the clock. All subscribers share a single timer and read.
export class UsageSession {
  readonly id: number;
  readonly provider: UsageProvider;
  private readonly load: Load;
  private readonly listeners = new Set<() => void>();
  private previous?: Indicators;
  private interval: UsageAge = usageAge.idle;
  private current = reading(undefined);
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: AbortController;
  private closed = false;
  private measuredAt?: number;
  private turnAt = Infinity;
  private resetAt = Infinity;
  private retryAt = 0;
  private failures = 0;

  constructor(id: number, provider: UsageProvider, load: Load) {
    this.id = id;
    this.provider = provider;
    this.load = load;
  }

  private at(now: number) {
    let stage = this.current;
    while (stage.next && stage.until <= now) stage = stage.next;
    return stage;
  }

  getSnapshot = () => this.at(Date.now()).value;
  hover = () => this.check(usageAge.hover);

  subscribe = (listener: () => void) => {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      globalThis.document?.addEventListener("visibilitychange", this.hover);
      this.hover();
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return;
      this.suspend();
      // A synchronous React rebind can reuse the in-flight request.
      queueMicrotask(() => { if (!this.listeners.size) this.pending?.abort(); });
    };
  };

  private suspend() {
    clearTimeout(this.timer);
    globalThis.document?.removeEventListener("visibilitychange", this.hover);
    this.previous = undefined;
    this.interval = usageAge.idle;
  }

  close() {
    this.closed = true;
    this.suspend();
    this.pending?.abort();
    this.listeners.clear();
    this.current = reading(undefined);
  }

  observeRuns(runs: Indicators) {
    if (this.closed || this.previous === runs) return;
    const { interval, finished } = activity(this.provider, this.previous ?? runs, runs);
    this.previous = runs;
    if (!finished && interval === this.interval) return;
    this.interval = interval;
    if (finished) this.turnAt = Math.min(this.turnAt, Date.now() + TURN_SETTLE_MS);
    this.check();
  }

  private publish(next: Reading) {
    if (next.value === this.current.value) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }

  private due(interval: UsageAge) {
    if (this.retryAt) return this.retryAt;
    if (this.measuredAt === undefined) return 0;
    const afterTurn = Math.max(this.turnAt, this.measuredAt + usageAge.turn);
    return Math.min(this.measuredAt + interval, afterTurn, this.resetAt);
  }

  private check(maxAge = this.interval) {
    clearTimeout(this.timer);
    if (!this.listeners.size || globalThis.document?.hidden) return;
    const now = Date.now();
    // Expiry is a display deadline even during a slow read or Retry-After.
    // Give the provider time to settle before asking for the new window.
    if (this.current.until <= now) {
      this.resetAt = Math.min(this.resetAt, this.current.until + RESET_SETTLE_MS);
      this.publish(this.at(now));
    }
    if (!this.pending && now >= this.due(maxAge)) void this.refresh(now, maxAge);
    // A hover can shorten this read's acceptable age, never the poll period.
    const wake = Math.min(this.current.until, this.pending ? Infinity : this.due(this.interval));
    if (Number.isFinite(wake)) {
      this.timer = setTimeout(() => this.check(), Math.min(2_147_483_647, Math.max(0, wake - now)));
    }
  }

  private async refresh(now: number, interval: UsageAge) {
    const request = this.pending = new AbortController();
    const cacheFirst = this.measuredAt === undefined && !this.retryAt;
    const expedited = this.retryAt || this.turnAt <= now || this.resetAt <= now;
    const maxAgeMs = cacheFirst ? usageAge.hover : expedited ? usageAge.turn : interval;
    // Take just the turn that caused this request. A second turn can finish
    // while awaiting the response and must own its own deadline.
    const turn = this.turnAt;
    this.turnAt = Infinity;
    try {
      const result = await this.load({ cacheFirst, maxAgeMs }, request.signal);
      if (request.signal.aborted) return;
      const received = Date.now();
      if (result && "retryAfterSeconds" in result) {
        this.retryAt = received + result.retryAfterSeconds * 1000;
        if (result.cached && (!this.current.value || this.current.value === "error")) this.publish(reading(currentUsage(result.cached, received)));
        else if (this.current.value === undefined) this.publish(reading("error"));
        return;
      }

      this.failures = this.retryAt = 0;
      const hit = result && "cached" in result ? result : undefined;
      this.measuredAt = received - (hit?.ageMs ?? 0);
      const started = Math.min(now, this.measuredAt - (hit?.durationMs ?? 0));
      // Neither an early hover nor a shared poll started before settlement
      // satisfies this turn. Recheck after the shared sample expires.
      if (result && Number.isFinite(turn) && started < turn) this.turnAt = Math.min(this.turnAt, turn);
      if (now >= this.resetAt) this.resetAt = Infinity;
      if (cacheFirst && hit && (hit.revalidate || hit.ageMs >= usageAge.hover)) this.resetAt = 0;
      const data = result && "cached" in result ? result.cached : result;
      this.publish(reading(data ? currentUsage(data, received) : null));
    } catch {
      if (request.signal.aborted) return;
      this.retryAt = Date.now() + usageRetryDelay(this.failures++);
      if (this.current.value === undefined) this.publish(reading("error"));
    } finally {
      if (request.signal.aborted) this.turnAt = Math.min(this.turnAt, turn);
      this.pending = undefined;
      this.check();
    }
  }
}
