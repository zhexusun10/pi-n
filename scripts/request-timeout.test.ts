import assert from "node:assert/strict";
import test from "node:test";
import { RequestTimeoutError, combineAbortSignals, throwIfAborted, withRequestTimeout } from "../src/services/requestTimeout.ts";
import { createUuid } from "../src/lib/uuid.ts";
import { fileApi } from "../src/services/backend/files.ts";
import { historyApi } from "../src/services/backend/history.ts";
import { settingsApi } from "../src/services/backend/settings.ts";
import { wireSnapshot } from "./fixtures/wire-snapshot.ts";
import { fixtureFileChanges, fixtureFileChangeSummary } from "./fixtures/current-api.mjs";

test("cancellation checkpoints work without AbortSignal.throwIfAborted or reason", () => {
  const signal = { aborted: false } as AbortSignal;
  throwIfAborted(signal);
  throwIfAborted(undefined);
  assert.throws(() => throwIfAborted({ aborted: true } as AbortSignal),
    error => error instanceof DOMException && error.name === "AbortError");
  const caller = new AbortController();
  const reason = new Error("Conversation changed");
  caller.abort(reason);
  assert.throws(() => throwIfAborted(caller.signal), error => error === reason);
});

const response = (result: unknown) => new Response(JSON.stringify({ result }));

test("a stalled transport or response body times out and aborts with an actionable error", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const body of [false, true]) {
    let signal!: AbortSignal;
    const pending = withRequestTimeout(async current => {
      signal = current;
      if (body) await Promise.resolve();
      return await new Promise<never>(() => {});
    }, 100, "Timed out");
    const rejected = assert.rejects(pending, error => error instanceof RequestTimeoutError && error.message === "Timed out");
    context.mock.timers.tick(100);
    await rejected;
    assert.equal(signal.aborted, true);
  }
});

test("caller cancellation retains its reason and a successful request removes its timer", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const caller = new AbortController();
  const reason = new DOMException("Navigation", "AbortError");
  const cancelled = withRequestTimeout(async () => new Promise<never>(() => {}), 100, "Timeout", caller.signal);
  const rejected = assert.rejects(cancelled, error => error === reason);
  caller.abort(reason); await rejected;
  let signal!: AbortSignal;
  assert.equal(await withRequestTimeout(async current => { signal = current; return "ok"; }, 100, "Timeout"), "ok");
  context.mock.timers.tick(1000);
  assert.equal(signal.aborted, false);
});

test("an already-cancelled caller never starts transport or mutation work", async () => {
  const caller = new AbortController();
  const reason = new DOMException("Left the conversation", "AbortError");
  caller.abort(reason);
  let calls = 0;
  await assert.rejects(withRequestTimeout(async () => {
    calls++;
    return "must not run";
  }, 100, "Timeout", caller.signal), error => error === reason);
  assert.equal(calls, 0);
});

test("timed-out history leaves the deduplication map and bootstrap does not retry another full deadline", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Promise<Response>(() => {}); };
  try {
    const history = historyApi.history("timeout-history");
    assert.equal(historyApi.history("timeout-history"), history);
    const rejected = assert.rejects(history, RequestTimeoutError);
    context.mock.timers.tick(15_000); await rejected;
    globalThis.fetch = async () => { calls++; return response(wireSnapshot("timeout-history")); };
    assert.deepEqual(await historyApi.history("timeout-history"), wireSnapshot("timeout-history"));
    assert.equal(calls, 2);
    globalThis.fetch = async () => { calls++; return new Promise<Response>(() => {}); };
    const bootstrap = settingsApi.bootstrap();
    const failed = assert.rejects(bootstrap, RequestTimeoutError);
    context.mock.timers.tick(15_000); await failed;
    assert.equal(calls, 3, "a deadline must not trigger three more stalled bootstrap attempts");
  } finally { globalThis.fetch = original; }
});

test("file change reads are bounded and carry an explicit empty or multi-execution scope", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  let signal: AbortSignal | null | undefined;
  try {
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      signal = init?.signal;
      return new Promise<Response>(() => {});
    };
    const scoped = fileApi.getFileChanges("changes-run", ["first", "second"]);
    const rejected = assert.rejects(scoped, RequestTimeoutError);
    context.mock.timers.tick(15_000);
    await rejected;
    assert.equal(signal?.aborted, true);
    assert.deepEqual(bodies[0].executionIds, ["first", "second"]);
    assert.equal(bodies[0].executionId, undefined);
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return response(fixtureFileChanges(body));
    };
    await fileApi.getFileChanges("changes-run", []);
    assert.deepEqual(bodies[1].executionIds, []);
    await fileApi.getFileChanges("changes-run", "first");
    assert.equal(bodies[2].executionId, "first");
    assert.equal(bodies[2].executionIds, undefined);
  } finally { globalThis.fetch = original; }
});

test("a run aggregate cannot leak into an execution scope", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => response(fixtureFileChanges({ runId: "changes-run" }));
    await fileApi.getFileChanges("changes-run");
    await assert.rejects(fileApi.getFileChanges("changes-run", []));
    await assert.rejects(fileApi.getFileChanges("changes-run", ["first"]));
  } finally { globalThis.fetch = original; }
});

test("malformed file-change responses are rejected before they reach component state", async () => {
  const original = globalThis.fetch;
  try {
    const item = { path: "file.txt", status: "modified", additions: 1, deletions: 0 };
    const malformedFiles = [
      { ...item, nodes: 1 }, { ...item, nodes: [null] },
      { ...item, owners: 1 }, { ...item, owners: [null] },
      { ...item, owners: [{ kind: "merger", value: { kind: "node" } }] },
      { ...item, executionIds: "execution" }, { ...item, oldPath: {} },
      { ...item, additions: -1 }, { ...item, deletions: "0" },
    ];
    const page = fixtureFileChanges({ runId: "changes-run" }, fixtureFileChangeSummary([item]));
    globalThis.fetch = async () => response(page);
    await fileApi.getFileChanges("changes-run");
    for (const result of [null, {}, { ...page, offset: 1 }, { ...page, limit: 0 }, { ...page, orderVersion: "" },
      ...malformedFiles.map(file => ({ ...page, summary: { ...page.summary, files: [file] } }))]) {
      globalThis.fetch = async () => response(result);
      await assert.rejects(fileApi.getFileChanges("changes-run"), /Invalid file changes response/);
    }
  } finally { globalThis.fetch = original; }
});

test("settings body stalls are bounded", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      const result = response({});
      result.json = () => new Promise<never>(() => {});
      return result;
    };
    const settings = settingsApi.saveConfig({} as never);
    const rejected = assert.rejects(settings, RequestTimeoutError);
    await Promise.resolve();
    context.mock.timers.tick(15_000); await rejected;
  } finally { globalThis.fetch = original; }
});

test("combineAbortSignals falls back when AbortSignal.any is unavailable", () => {
  const originalAny = AbortSignal.any;
  Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
  try {
    const local = new AbortController();
    const lifetime = new AbortController();
    const combined = combineAbortSignals(local.signal, lifetime.signal);
    assert.equal(combined.aborted, false);
    lifetime.abort("lifetime-ended");
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, "lifetime-ended");

    const local2 = new AbortController();
    const lifetime2 = new AbortController();
    const combined2 = combineAbortSignals(local2.signal, lifetime2.signal);
    local2.abort("local-ended");
    assert.equal(combined2.aborted, true);
    assert.equal(combined2.reason, "local-ended");

    const preAborted = new AbortController();
    preAborted.abort("already");
    const combined3 = combineAbortSignals(new AbortController().signal, preAborted.signal);
    assert.equal(combined3.aborted, true);
    assert.equal(combined3.reason, "already");
  } finally {
    Object.defineProperty(AbortSignal, "any", { configurable: true, value: originalAny });
  }
});

test("createUuid returns a valid UUID v4 even when crypto.randomUUID is unavailable", () => {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  assert.match(createUuid(), uuidRegex);
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) },
  });
  try {
    assert.match(createUuid(), uuidRegex);
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
    assert.match(createUuid(), uuidRegex);
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
  }
});
