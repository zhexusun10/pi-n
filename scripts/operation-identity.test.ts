// Exercise the actual dispatch and recovery paths with controlled IPC and HTTP ordering.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { invalidateBackendBaseUrl, resetApiBaseForTest } from "../src/services/apiBase";
import { apiOperation, isReadRequest, sendApiJson as jsonRequest, requestPolicy } from "../src/services/apiClient";
import { hasUnknownOutcome } from "../src/services/apiErrors";
import { connectionApi } from "../src/services/backend/connection";
import { plannerApi } from "../src/services/backend/planner";
import { planningFailureDisposition } from "../src/services/planningErrors";
import { createWebTerminal, killWebTerminal, subscribeWebTerminalEvents } from "../src/services/webTerminal";
import { defaultConfig } from "../src/types";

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
