// Exercise the actual dispatch and recovery paths with controlled IPC and HTTP ordering.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { invalidateBackendBaseUrl, resetApiBaseForTest } from "../src/services/apiBase";
import { jsonRequest } from "../src/services/apiClient";
import { hasUnknownOutcome } from "../src/services/apiErrors";
import { connectionApi } from "../src/services/backend/connection";
import { plannerApi } from "../src/services/backend/planner";
import { planningFailureDisposition } from "../src/services/planningErrors";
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
