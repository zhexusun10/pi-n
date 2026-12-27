// Exercise the actual dispatch and recovery paths with controlled IPC and HTTP ordering.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { invalidateBackendBaseUrl, resetApiBaseForTest } from "../src/services/apiBase";
import { apiOperation, isReadRequest, sendApiJson as jsonRequest, requestPolicy } from "../src/services/apiClient";
import { ApiRequestError, hasUnknownOutcome, ReadTransportError } from "../src/services/apiErrors";
import { workspaceCatalog } from "../src/services/backend/catalog";
import { conversationApi } from "../src/services/backend/conversation";
import { wireSnapshot } from "./fixtures/wire-snapshot";
import { connectionApi } from "../src/services/backend/connection";
import { plannerApi } from "../src/services/backend/planner";
import { settingsApi } from "../src/services/backend/settings";
import { projectionReadStart } from "../src/services/observationOrder";
import { RunSnapshotStore } from "../src/services/runSnapshotStore";
import { snapshotBelongsToWorkspace } from "../src/services/workspaceConversations";
import { fixtureConfig, planningActivity, runFixture } from "./fixtures/run-snapshot";
import { planningFailureDisposition } from "../src/services/planningErrors";
import { createWebTerminal, killWebTerminal, subscribeWebTerminalEvents } from "../src/services/webTerminal";
import { defaultConfig, emptySnapshot, type Snapshot } from "../src/types";

const before = "11111111-1111-4111-8111-111111111111";
const after = "22222222-2222-4222-8222-222222222222";
const replacement = "33333333-3333-4333-8333-333333333333";
const reply = (epoch: string, result: unknown = null) =>
  Response.json({ result }, { headers: { "x-pi-n-instance": epoch } });
const plan = (signal?: AbortSignal) => plannerApi.planGoalStream({ goal: "new plan", config: defaultConfig }, () => {}, signal);

function setup(t: TestContext, desktop = true) {
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__, oldFetch = globalThis.fetch;
  const server = { port: 1421, epoch: before };
  if (desktop) host.__TAURI_INTERNALS__ = { invoke: async () => `http://127.0.0.1:${server.port}` };
  else delete host.__TAURI_INTERNALS__;
  resetApiBaseForTest();
  t.after(() => {
    globalThis.fetch = oldFetch;
    host.__TAURI_INTERNALS__ = oldTauri;
    resetApiBaseForTest();
  });
  return server;
}

for (const desktop of [false, true]) for (const read of ["none", "pending", "ready"]) {
  for (const write of ["save_graph", "plan_goal_stream"] as const) {
    test(`${desktop ? "IPC" : "browser"} first ${write} with ${read} bootstrap`, async t => {
      setup(t, desktop);
      const calls: string[] = [];
      const bootstrap = Promise.withResolvers<Response>();
      let committed = 0;
      globalThis.fetch = async (input, init) => {
        const command = String(input).split("/").at(-1)!;
        calls.push(command);
        if (command === "bootstrap" && read === "pending") return bootstrap.promise;
        if (command === write) {
          const token = new Headers(init?.headers).get("X-Pi-N-Operation");
          if (token?.startsWith(after + ":")) ++committed;
          throw new TypeError("lost reply");
        }
        return reply(after, command === "operation_status" ? { state: "unknown" } : null);
      };
      const initial = read === "none" ? undefined : jsonRequest("bootstrap");
      if (read === "ready") await initial;
      await assert.rejects(write === "save_graph" ? jsonRequest(write) : plan(), hasUnknownOutcome);
      bootstrap.resolve(reply(before));
      await initial;
      assert.deepEqual(calls, [
        ...(initial ? ["bootstrap"] : []), ...(read === "ready" ? [] : ["operation_epoch"]), write, "operation_status",
      ]);
      assert.equal(committed, 1);
    });
  }
}

for (const port of [1421, 1422]) for (const readFirst of [true, false]) {
  for (const write of ["save_graph", "plan_goal_stream"] as const) {
    test(`desktop reconnect to ${port} recovers ${write} after ${readFirst ? "a read" : "no intervening read"}`, async t => {
      const server = setup(t);
      const calls: string[] = [];
      let posted: string | null = null, lookedUp: string | undefined;
      globalThis.fetch = async (input, init) => {
        const command = String(input).split("/").at(-1)!;
        calls.push(command);
        assert.equal(new URL(String(input)).port, String(server.port));
        if (command === write) {
          posted = new Headers(init?.headers).get("X-Pi-N-Operation");
          throw new TypeError("lost the HTTP response after dispatch");
        }
        if (command === "operation_status") {
          lookedUp = JSON.parse(String(init?.body)).operationId;
          return reply(server.epoch, { state: "unknown", response: null });
        }
        return reply(server.epoch);
      };
      await jsonRequest("bootstrap");
      server.port = port;
      server.epoch = after;
      await connectionApi.retryDesktopBackend();
      if (readFirst) await jsonRequest("snapshot");
      let operationId: string | undefined;
      const request = write === "plan_goal_stream" ? plan() : jsonRequest("save_graph", {
        originalGoal: "new graph", graph: { nodes: [{ id: "task", task: "work" }], edges: [] },
        config: { repository: "/repo", model: "test/mock" },
      });
      await assert.rejects(request, error => {
        operationId = (error as Error & { operationId?: string }).operationId;
        return hasUnknownOutcome(error);
      });
      assert.deepEqual(calls, ["bootstrap", readFirst ? "snapshot" : "operation_epoch", write, "operation_status"]);
      assert.ok(String(posted).startsWith(after + ":"));
      assert.equal(lookedUp, posted);
      assert.equal(operationId, posted);
    });
  }
}

for (const desktop of [false, true]) {
  test(`${desktop ? "WebView" : "browser"} concurrent writers share identity lookup but cancellation is per caller`, async t => {
    setup(t, desktop);
    invalidateBackendBaseUrl();
    const pending = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<void>();
    const ids: string[] = [];
    let probes = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/operation_epoch")) {
        ++probes;
        first.resolve();
        return pending.promise;
      }
      ids.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
      return reply(after);
    };
    const controller = new AbortController();
    const cancelled = jsonRequest("save_graph", {}, { signal: controller.signal });
    const writes = [jsonRequest("save_graph"), jsonRequest("control", { action: "pause" })];
    await first.promise;
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(ids.length, 0);
    pending.resolve(reply(after));
    await Promise.all(writes);
    assert.equal(probes, 1);
    assert.equal(new Set(ids).size, 2);
    assert.ok(ids.every(id => id.startsWith(after + ":")));
  });
}

for (const desktop of [false, true]) {
  const label = desktop ? "IPC" : "browser";
  test(`${label} a cancelled Planner cannot cancel the JSON writer's cold handshake`, async t => {
    setup(t, desktop);
    const active = Promise.withResolvers<void>(), probe = Promise.withResolvers<Response>();
    const calls: string[] = [];
    let writes = 0;
    globalThis.fetch = async (input, init) => {
      const name = String(input).split("/").at(-1)!;
      calls.push(name);
      if (name === "operation_epoch") { active.resolve(); return probe.promise; }
      if (new Headers(init?.headers).get("X-Pi-N-Operation")?.startsWith(after + ":")) writes++;
      return reply(after);
    };
    const controller = new AbortController();
    const stream = plan(controller.signal);
    const graph = jsonRequest("save_graph");
    await active.promise;
    controller.abort();
    await assert.rejects(stream, { name: "AbortError" });
    assert.deepEqual(calls, ["operation_epoch"]);
    probe.resolve(reply(after));
    await graph;
    assert.deepEqual(calls, ["operation_epoch", "save_graph"]);
    assert.equal(writes, 1);
  });

  test(`${label} unissued work can prepare again; a dispatched token can never be replaced`, async t => {
    setup(t, desktop);
    const calls: string[] = [], tokens: string[] = [];
    let epoch: string | undefined;
    globalThis.fetch = async (input, init) => {
      const name = String(input).split("/").at(-1)!;
      calls.push(name);
      if (name !== "operation_epoch") tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
      return epoch ? reply(epoch) : Response.json({ result: null });
    };
    const op = apiOperation("terminal_write", { sessionId: "pty", data: "test" });
    await assert.rejects(op.send());
    assert.equal(op.dispatched, false);
    const unissued = op.operationId;
    assert.equal(unissued, undefined);
    epoch = "not-an-instance";
    await assert.rejects(op.send());
    assert.deepEqual(calls, ["operation_epoch", "operation_epoch"]);
    epoch = after;
    invalidateBackendBaseUrl();
    await op.send();
    invalidateBackendBaseUrl();
    await assert.rejects(op.send(), /already dispatched/);
    assert.deepEqual(calls, ["operation_epoch", "operation_epoch", "operation_epoch", "terminal_write"]);
    assert.deepEqual(tokens, [op.operationId]);
    assert.ok(op.operationId?.startsWith(after + ":"));
  });

  test(`${label} existing tokens survive same-port replacement and bind operationKey without probing`, async t => {
    setup(t, desktop);
    const operationKey = crypto.randomUUID(), operationId = `${before}:${Date.now()}:${crypto.randomUUID()}`;
    const calls: [string, string | null][] = [];
    const committed = new Set<string>();
    let epoch = before;
    globalThis.fetch = async (input, init) => {
      const token = new Headers(init?.headers).get("X-Pi-N-Operation");
      calls.push([String(input).split("/").at(-1)!, token]);
      if (token?.startsWith(epoch + ":")) committed.add(token);
      return reply(epoch);
    };
    await jsonRequest("control", {}, { operationKey, operationId });
    invalidateBackendBaseUrl();
    epoch = after;
    await jsonRequest("control", {}, { operationKey });
    await assert.rejects(jsonRequest("control", {}, { operationKey, operationId: `${after}:${Date.now()}:${before}` }));
    assert.deepEqual(calls, [["control", operationId], ["control", operationId]]);
    assert.deepEqual([...committed], [operationId]);
  });

  test(`${label} business receipts validate before dispatch; pending polls never use an HTTP token`, async t => {
    setup(t, desktop);
    const calls: string[] = [], ids: string[] = [];
    let polls = 0, writes = 0;
    globalThis.fetch = async (input, init) => {
      const name = String(input).split("/").at(-1)!;
      const { requestId, operation } = JSON.parse(String(init?.body));
      const token = new Headers(init?.headers).get("X-Pi-N-Operation");
      calls.push(operation ?? name);
      if (name === "operation_epoch") return reply(after);
      ids.push(requestId);
      if (operation === "send_queued") assert.ok(token?.startsWith(after + ":"));
      else assert.equal(token, null);
      if (operation === "recover_stopped" && ++polls === 1) return Response.json({ result: { pending: true } });
      if (operation !== "recover_withdrawal") writes++;
      return Response.json({ result: { pending: false } });
    };
    for (const operation of ["withdraw", "recover_withdrawal", "recover_stopped"]) {
      assert.equal(requestPolicy("composer_command", { operation }).identity, "businessRequestId");
      for (const requestId of [undefined, null, "", [before], before.replaceAll("-", ""), "A".repeat(36), "invalid"]) {
        await assert.rejects(jsonRequest("composer_command", { operation, requestId }), /business requestId/);
      }
    }
    for (const operation of [null, "", "retired", ["poll"], { toString: () => "catalog" }, new String("poll")]) {
      assert.equal(isReadRequest("composer_command", { operation }), false);
      assert.equal(isReadRequest("snapshot", { operation }), false);
      await assert.rejects(jsonRequest("composer_command", { operation }), /Invalid operation/);
    }
    for (const operationId of ["", "invalid", `${before}:NaN:${after}`]) {
      await assert.rejects(jsonRequest("terminal_write", {}, { operationId }), /Invalid operation token/);
    }
    assert.deepEqual(calls, []);
    const send = (operation: string, requestId: string) =>
      jsonRequest("composer_command", { operation, requestId }, { operationKey: requestId });
    await send("withdraw", before);
    await send("recover_withdrawal", before);
    assert.deepEqual(await send("recover_stopped", after), { pending: true });
    assert.deepEqual(await send("recover_stopped", after), { pending: false });
    const queuedId = crypto.randomUUID();
    await send("send_queued", queuedId);
    assert.deepEqual(calls, ["withdraw", "recover_withdrawal", "recover_stopped", "recover_stopped", "operation_epoch", "send_queued"]);
    assert.deepEqual(ids, [before, before, after, after, queuedId]);
    assert.equal(writes, 3);
  });

  test(`${label} delayed headers cannot overwrite a new same-port instance`, async t => {
    setup(t, desktop);
    const pending = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
    const calls: string[] = [], writes: string[] = [];
    globalThis.fetch = async (input, init) => {
      const name = String(input).split("/").at(-1)!;
      calls.push(name);
      if (name === "bootstrap") { started.resolve(); return pending.promise; }
      if (name === "control") writes.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
      return reply(after);
    };
    const stale = jsonRequest("bootstrap");
    await started.promise;
    invalidateBackendBaseUrl();
    await jsonRequest("control");
    pending.resolve(reply(before));
    await stale;
    await jsonRequest("control");
    assert.deepEqual(calls, ["bootstrap", "operation_epoch", "control", "control"]);
    assert.equal(new Set(writes).size, 2);
    assert.ok(writes.every(token => token.startsWith(after + ":")));
  });
}

test("retiring a pending handshake cannot dispatch its write or poison the replacement", async t => {
  setup(t);
  const pending = Promise.withResolvers<Response>(), active = Promise.withResolvers<void>();
  const tokens: string[] = [];
  let probes = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/operation_epoch")) {
      if (probes++ === 0) { active.resolve(); return pending.promise; }
    } else tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    return reply(replacement);
  };
  const retired = jsonRequest("save_graph");
  await active.promise;
  const rejected = assert.rejects(retired, error => !hasUnknownOutcome(error));
  await connectionApi.retryDesktopBackend();
  await rejected;
  await jsonRequest("save_graph");
  pending.resolve(reply(before));
  await new Promise(resolve => setImmediate(resolve));
  await jsonRequest("save_graph");
  assert.equal(probes, 2);
  assert.equal(tokens.length, 2);
  assert.ok(tokens.every(id => id.startsWith(replacement + ":")));
});

test("unidentified transport refuses JSON and Planner before admission and can recover", async t => {
  setup(t);
  let healthy = false;
  const calls: string[] = [];
  globalThis.fetch = async input => {
    calls.push(String(input).split("/").at(-1)!);
    return reply(healthy ? after : "-".repeat(36));
  };
  const [one, two, stream] = await Promise.allSettled([jsonRequest("control"), jsonRequest("save_graph"), plan()]);
  assert.ok(one.status === "rejected" && two.status === "rejected" && stream.status === "rejected");
  assert.equal(hasUnknownOutcome(one.reason), false);
  assert.notEqual(one.reason.requestId, two.reason.requestId);
  assert.equal(planningFailureDisposition(stream.reason, false), "rejected");
  assert.deepEqual(calls, ["operation_epoch"]);
  healthy = true;
  await jsonRequest("save_graph");
  assert.deepEqual(calls, ["operation_epoch", "operation_epoch", "save_graph"]);
});

test("a business retry after reconnect never mints a second identity", async t => {
  setup(t);
  let epoch = before;
  const tokens: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/control")) tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    return reply(epoch);
  };
  const send = () => jsonRequest("control", { action: "steer" }, { operationKey: "original-attempt" });
  await send();
  epoch = after;
  await connectionApi.retryDesktopBackend();
  await send();
  await jsonRequest("control", {}, { operationKey: "new-attempt" });
  assert.ok(tokens[0].startsWith(before + ":"));
  assert.equal(tokens[0], tokens[1]);
  assert.ok(tokens[2].startsWith(after + ":"));
});

for (const desktop of [false, true]) {
  test(`first bootstrap after a same-port restart restores the active Planner (desktop=${desktop})`, async t => {
    setup(t, desktop);
    const config = fixtureConfig({ repository: "/workspace" });
    const runId = "active", planningId = "turn";
    const snapshot = {
      ...wireSnapshot(runId), ...runFixture(runId, 1, planningActivity), phase: "planning", config, planningId,
      planning: { runId, planningId, status: "running", roles: {}, totalPlanningDuration: 1,
        modelDuration: 1, repository: config.repository },
    };
    const bootstrap = (epoch: string, title: string) =>
      reply(epoch, { config, conversations: [], snapshot: { ...snapshot, title } });
    const first = Promise.withResolvers<Response>(), late = Promise.withResolvers<Response>();
    let reads = 0;
    globalThis.fetch = async url => {
      if (String(url).endsWith("/operation_epoch")) return reply(before);
      if (++reads === 1) return first.promise;
      if (reads === 2) return late.promise;
      return bootstrap(after, "fresh");
    };
    await jsonRequest("operation_epoch");
    const store = new RunSnapshotStore(emptySnapshot);
    const restore = settingsApi.bootstrap();
    const delayed = settingsApi.bootstrap();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    first.resolve(bootstrap(after, "detected restart"));
    const { snapshot: current } = await restore;
    const since = projectionReadStart(current);
    const belongs = (value: Snapshot) => snapshotBelongsToWorkspace(value, config.repository);
    late.resolve(bootstrap(before, "retired"));
    const { snapshot: stale } = await delayed;
    assert.ok(since !== undefined && since >= connectionApi.started);
    assert.ok(store.selectRead(current, since, belongs));
    assert.equal(store.getView().title, "fresh");
    const earlier = projectionReadStart(stale);
    assert.ok(earlier !== undefined && earlier < connectionApi.started);
    assert.equal(store.selectRead(stale, earlier, belongs), null);
    assert.equal(store.getView().title, "fresh");
    assert.equal(reads, 3);
  });

  test(`observed same-origin replacement retires caches and reads once (desktop=${desktop})`, async t => {
    setup(t, desktop);
    let epoch = before, files = 0;
    const late = Promise.withResolvers<Response>();
    const tokens: string[] = [];
    globalThis.fetch = async (url, init) => {
      const command = String(url).split("/").at(-1);
      if (command === "list_files") return reply(epoch, { files: [++files === 1 ? "old" : "new"] });
      if (command === "snapshot") return late.promise;
      if (command === "control") tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
      return reply(epoch);
    };
    const prior = connectionApi.lifetime;
    const repo = "/same-port";
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["old"]);
    assert.equal(connectionApi.lifetime, prior, "first handshake preserves readers");
    const delayed = jsonRequest("snapshot");
    epoch = after;
    await jsonRequest("operation_epoch");
    assert.ok(prior.aborted);
    const active = connectionApi.lifetime;
    assert.notEqual(active, prior);
    late.resolve(reply(before));
    await delayed;
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new"]);
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new"]);
    assert.equal(files, 2);
    assert.equal(connectionApi.lifetime, active);
    await jsonRequest("control", {});
    assert.ok(tokens[0].startsWith(after + ":"));
  });
}

test("shared catalog readers discard a late file list even if the menu was empty at restart", async t => {
  setup(t, false);
  const repo = "/pending-at-restart";
  let epoch = before, reads = 0;
  const delayed = Promise.withResolvers<Response>();
  globalThis.fetch = async url => {
    if (String(url).endsWith("/list_files")) {
      return ++reads === 1 ? delayed.promise : reply(epoch, { files: ["current"] });
    }
    return reply(epoch);
  };
  await jsonRequest("operation_epoch");
  const empty = workspaceCatalog.snapshot(repo);
  const observed: Array<readonly string[] | undefined> = [];
  t.after(workspaceCatalog.subscribe(() => observed.push(workspaceCatalog.snapshot(repo).files)));
  const first = workspaceCatalog.listFiles(repo);
  const second = workspaceCatalog.listFiles(repo);
  assert.equal(reads, 1);
  epoch = after;
  await jsonRequest("operation_epoch");
  assert.notEqual(workspaceCatalog.snapshot(repo), empty);
  assert.deepEqual(await workspaceCatalog.listFiles(repo), ["current"]);
  delayed.resolve(reply(before, { files: ["retired"] }));
  await Promise.all([first, second]);
  assert.deepEqual(observed, [undefined, ["current"]]);
  assert.deepEqual(workspaceCatalog.snapshot(repo).files, ["current"]);
  assert.equal(reads, 2);
});

test("repeated same-port replacements allow one fresh read and never replay writes", async t => {
  setup(t, false);
  const epochs = [before, after, replacement, before];
  const calls: string[] = [];
  globalThis.fetch = async url => {
    calls.push(String(url).split("/").at(-1)!);
    return reply(epochs.shift()!);
  };
  await jsonRequest("operation_epoch");
  await assert.rejects(jsonRequest("bootstrap"), ReadTransportError);
  await jsonRequest("control", { action: "pause", runId: "run" });
  assert.deepEqual(calls, ["operation_epoch", "bootstrap", "bootstrap", "control"]);
});

test("a lost write retains the same request binding without Web Crypto and across digest providers", async t => {
  setup(t, false);
  const operationKey = crypto.randomUUID();
  const body = { action: "steer", runId: "run", node: "worker", executionId: "attempt",
    requestId: crypto.randomUUID(), instruction: "继续 🚀" };
  const tokens: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/operation_epoch")) return reply(before);
    if (String(url).endsWith("/operation_status")) return reply(before, { operationId: tokens[0], state: "unknown" });
    tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    if (tokens.length === 1) throw new TypeError("lost reply");
    return reply(before, "accepted");
  };
  const original = Object.getOwnPropertyDescriptor(crypto, "subtle");
  const restore = () => {
    if (original) Object.defineProperty(crypto, "subtle", original);
    else Reflect.deleteProperty(crypto, "subtle");
  };
  t.after(restore);
  const send = (instruction = body.instruction) => jsonRequest("control", { ...body, instruction }, { operationKey });
  Object.defineProperty(crypto, "subtle", { configurable: true, value: undefined });
  await assert.rejects(send(), hasUnknownOutcome);
  assert.equal(await send(), "accepted");
  await assert.rejects(send("changed"), e => e instanceof ApiRequestError && e.code === "IDEMPOTENCY_CONFLICT");
  Object.defineProperty(crypto, "subtle", { configurable: true, value: {
    digest: async () => { throw new Error("digest unavailable"); },
  } });
  assert.equal(await send(), "accepted");
  restore();
  assert.equal(await send(), "accepted");
  assert.ok(tokens[0].startsWith(before + ":"));
  assert.deepEqual(tokens, Array(4).fill(tokens[0]));
});

test("a token minted without a business key only recovers its original request", async t => {
  setup(t, false);
  const runId = "run", original = { runId, title: "A" };
  const calls: string[] = [];
  const first = apiOperation("composer_rename", original);
  globalThis.fetch = async (url, init) => {
    const name = String(url).split("/").at(-1)!;
    calls.push(name);
    if (name === "operation_epoch") return reply(before);
    if (name === "operation_status") return reply(after, { operationId: first.operationId, state: "completed",
      response: { status: 200, body: { result: original } } });
    assert.equal(new Headers(init?.headers).get("X-Pi-N-Operation"), first.operationId);
    if (calls.length === 2) return reply(before, original);
    throw new TypeError("response lost");
  };
  await first.send();
  const operationId = first.operationId;
  assert.ok(operationId);
  invalidateBackendBaseUrl();
  await assert.rejects(jsonRequest("composer_rename", { runId, title: "B" }, { operationId }),
    e => e instanceof ApiRequestError && e.code === "IDEMPOTENCY_CONFLICT" && !hasUnknownOutcome(e));
  assert.deepEqual(calls, ["operation_epoch", "composer_rename"]);
  assert.deepEqual(await jsonRequest("composer_rename", { title: "A", runId }, { operationId }), original);
  assert.deepEqual(calls, ["operation_epoch", "composer_rename", "composer_rename", "operation_status"]);
});

test("repeating an unverified token after a lost conflict cannot claim a prior receipt", async t => {
  setup(t, false);
  const operationId = `${before}:${Date.now()}:${crypto.randomUUID()}`;
  const calls: string[] = [];
  globalThis.fetch = async url => {
    const name = String(url).split("/").at(-1)!;
    calls.push(name);
    if (name === "operation_status") return reply(after, { operationId, state: "completed",
      response: { status: 200, body: { result: { runId: "run", title: "A" } } } });
    throw new TypeError("lost 409");
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(jsonRequest("composer_rename", { runId: "run", title: "B" }, { operationId }),
      hasUnknownOutcome);
  }
  assert.deepEqual(calls, ["composer_rename", "composer_rename"]);
});

test("terminal traffic can evict a one-off digest without losing business keys or trusting a new payload", async t => {
  setup(t, false);
  const operationKey = crypto.randomUUID();
  const original = { runId: "run", title: "A" };
  const ordinary = apiOperation("composer_rename", original);
  const keyed = apiOperation("composer_rename", original, { operationKey });
  const tokens: string[] = [];
  let lost = false, probes = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/operation_status")) {
      probes++;
      return reply(before, { operationId: ordinary.operationId, state: "completed",
        response: { status: 200, body: { result: original } } });
    }
    if (!String(url).endsWith("/composer_rename")) return reply(before);
    tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    if (lost) throw new TypeError("lost response");
    return reply(before, original);
  };
  await ordinary.send();
  await keyed.send();
  for (let i = 0; i < 1024; i++) await jsonRequest("terminal_write", { sessionId: "session", data: "x" });
  const changed = { ...original, title: "B" };
  await assert.rejects(jsonRequest("composer_rename", changed, { operationKey }),
    e => e instanceof ApiRequestError && e.code === "IDEMPOTENCY_CONFLICT");
  await jsonRequest("composer_rename", original, { operationKey });
  const operationId = ordinary.operationId;
  lost = true;
  await assert.rejects(jsonRequest("composer_rename", changed, { operationId }), hasUnknownOutcome);
  assert.equal(probes, 0);
  assert.deepEqual(tokens, [operationId, keyed.operationId, keyed.operationId, operationId]);
  // Only the server can re-establish the binding after eviction.
  lost = false;
  await jsonRequest("composer_rename", original, { operationId });
  lost = true;
  assert.deepEqual(await jsonRequest("composer_rename", original, { operationId }), original);
  assert.equal(probes, 1);
});

test("a changed steer cannot recover another message after a lost conflict response", async t => {
  setup(t, false);
  const requestId = crypto.randomUUID();
  const target = { runId: "run", node: "worker", executionId: "attempt", requestId };
  const calls: string[] = [];
  const tokens: string[] = [];
  globalThis.fetch = async (url, init) => {
    const name = String(url).split("/").at(-1)!;
    calls.push(name);
    if (name === "operation_epoch") return reply(before);
    tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    if (JSON.parse(String(init?.body)).instruction !== "A") throw new TypeError("lost 409");
    return reply(before, wireSnapshot(target.runId));
  };
  await conversationApi.control("steer", { ...target, instruction: "A" });
  await conversationApi.control("steer", { instruction: "A", ...target });
  assert.equal(tokens[0], tokens[1]);
  for (const patch of [{ instruction: "B" }, { instruction: "A", literalSlash: true }]) {
    await assert.rejects(conversationApi.control("steer", { ...target, ...patch }),
      e => e instanceof ApiRequestError && e.code === "IDEMPOTENCY_CONFLICT" && !hasUnknownOutcome(e));
  }
  await assert.rejects(jsonRequest("save_graph", {}, { operationId: tokens[0] }),
    e => e instanceof ApiRequestError && e.code === "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(calls, ["operation_epoch", "control", "control"]);
});

test("pagehide terminal cleanup uses an identified keepalive write, not a headerless beacon", async t => {
  setup(t, false);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const page = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const calls: string[] = [], tokens: string[] = [];
  globalThis.fetch = async (input, init) => {
    const command = String(input).split("/").at(-1)!;
    calls.push(command);
    if (command === "operation_epoch") return reply(after);
    tokens.push(new Headers(init?.headers).get("X-Pi-N-Operation")!);
    if (command === "terminal_kill" && init?.keepalive) calls[calls.length - 1] += ":keepalive";
    return reply(after, { sessionId: "terminal", shell: "sh", cwd: "/workspace", ptyBackend: "unix" });
  };
  const unsubscribe = subscribeWebTerminalEvents({ onExit() {}, onOutput() {} });
  try {
    await createWebTerminal("workspace");
    page.dispatchEvent(new Event("pagehide"));
    assert.deepEqual(calls, ["operation_epoch", "terminal_create", "terminal_kill:keepalive"]);
    assert.equal(new Set(tokens).size, 2);
    assert.ok(tokens.every(token => token.startsWith(after + ":")));
  } finally {
    unsubscribe();
    await killWebTerminal("terminal");
  }
});

test("an older response on the same origin cannot downgrade an observed server epoch", async t => {
  setup(t, false);
  const oldRead = Promise.withResolvers<Response>();
  let token: string | null = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/snapshot")) return oldRead.promise;
    if (String(url).endsWith("/control")) token = new Headers(init?.headers).get("X-Pi-N-Operation");
    return reply(after);
  };
  const late = jsonRequest("snapshot");
  await jsonRequest("bootstrap");
  oldRead.resolve(reply(before));
  await late;
  await jsonRequest("control");
  assert.ok(String(token).startsWith(after + ":"));
});
