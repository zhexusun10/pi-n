import { directConfig } from "../src/services/configFields.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  getCachedApiUrl,
  invalidateBackendBaseUrl,
  normalizeBackendBaseUrl,
  resetApiBaseForTest,
  resolveApiUrl,
  resolveBackendBaseUrl,
} from "../src/services/apiBase.ts";
import { ApiRequestError, classifyBackendUrlError, CompletedWithoutResultError, DesktopBackendError, hasUnknownOutcome, isTransientReadError } from "../src/services/apiErrors.ts";
import { BROWSER_API_MEDIA_TYPE } from "../src/services/apiContract.generated.ts";
import { planningFailureDisposition } from "../src/services/planningErrors.ts";
import {
  getDesktopTitlebarInset, isMacosPlatform, isMacosTauriDesktop, isTauriDesktop, isWindowsTauriDesktop, usesAppleShortcuts,
} from "../src/services/desktopPlatform.ts";
import { getKeepAwakeStatus, setKeepAwake } from "../src/services/keepAwake.ts";
import { readDesktopDrop } from "../src/services/desktopDrop.ts";
import { workspaceCatalog } from "../src/services/backend/catalog.ts";
import { connectionApi } from "../src/services/backend/connection.ts";
import { historyApi } from "../src/services/backend/history.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { imageApi } from "../src/services/backend/images.ts";
import { plannerApi } from "../src/services/backend/planner.ts";
import { runQueries } from "../src/services/backend/runs.ts";
import { settingsApi } from "../src/services/backend/settings.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { startSnapshotPolling } from "../src/services/snapshotPolling.ts";
import {
  enableRuntimeEvents,
  isRuntimeEventsConnected,
  notifyExecutionSettled,
  RUNTIME_EVENTS_RETRY_MS,
  setRuntimeEventsConnectedForTest,
  subscribeExecutionOutput,
  subscribeHookActivity,
  subscribeHookRunChanges,
  subscribePlanningOutput,
  subscribeRuntimeEventsStatus,
  subscribeSessionUi,
  subscribeCommandOpenings,
  subscribeSettledOutputs,
  subscribeSnapshotChanges,
  type RuntimeEventsStatus,
} from "../src/services/runtimeEvents.ts";
import { piExtensions } from "../src/services/piExtensions.ts";
import { providerAuth } from "../src/services/providerAuth.ts";
import { defaultConfig } from "../src/types.ts";
import { directSnapshot, wireSnapshot } from "./fixtures/wire-snapshot.ts";

const { getDesktopBackendState, subscribeDesktopBackendState } = connectionApi;

type TauriGlobal = typeof globalThis & {
  isTauri?: boolean;
  __PI_N_WINDOWS_AUTOSTART__?: boolean;
  __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  __TAURI__?: {
    core?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
};

class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];

  readonly url: string;
  readyState = MockEventSource.CONNECTING;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Set<(event: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.({} as Event);
  }

  emitError(nextReadyState = MockEventSource.CONNECTING): void {
    this.readyState = nextReadyState;
    this.onerror?.({} as Event);
  }

  emitEvent(type: string, data: unknown): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    const event = { data: JSON.stringify(data) } as MessageEvent;
    for (const listener of bucket) listener(event);
  }
}

function clearTauriGlobals(): void {
  const host = globalThis as TauriGlobal;
  delete host.isTauri;
  delete host.__PI_N_WINDOWS_AUTOSTART__;
  delete host.__TAURI_INTERNALS__;
  delete host.__TAURI__;
  resetApiBaseForTest();
}

function installTauriInvoke(
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
): void {
  const host = globalThis as TauriGlobal;
  host.isTauri = true;
  host.__TAURI_INTERNALS__ = { invoke };
  delete host.__TAURI__;
  resetApiBaseForTest();
}

function flushMicrotasks(): Promise<void> {
  // Drain pending continuations without assuming a fixed promise chain depth.
  return new Promise(resolve => setImmediate(resolve));
}

const jsonResponse = (result: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify({ result }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });

function completedPlan(): Response {
  const snapshot = wireSnapshot("run-1");
  return new Response(`event: complete\ndata: ${JSON.stringify({ snapshot })}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

const validProviderCatalog = {
  providers: [{ id: "openai", name: "OpenAI", methods: [{ id: "api_key", name: "API Key" }], configured: true, authType: "api_key" }],
  models: [{
    provider: "openai",
    id: "gpt-5",
    name: "GPT-5",
    api: "responses",
    contextWindow: 128000,
    available: true,
    thinkingLevels: ["off", "high"],
    thinkingLevelFallbacks: {},
  }],
  warning: null,
};

const mismatch = (error: unknown) => error instanceof ApiRequestError && error.code === "PROTOCOL_MISMATCH" &&
  error.status === 415 && !isTransientReadError(error) && !hasUnknownOutcome(error);
const branch = { runId: "run", branchSequence: 7, node: "task", executionId: "writer", oldText: "old", instruction: "new" };

test("desktop drops preserve bytes through the WebView2 binary and postMessage transports", async t => {
  t.after(clearTauriGlobals);
  const path = "C:\\示例\\图片 1.png";
  const bytes = [0, 128, 255, 1];
  let calls = 0;
  let response: unknown;
  installTauriInvoke(async (cmd, args) => {
    assert.equal(cmd, "read_desktop_drop");
    assert.deepEqual(args, { path, limit: bytes.length, referenceOnly: false });
    calls++;
    return response;
  });
  for (response of [Uint8Array.from(bytes).buffer, bytes, []]) {
    const file = await readDesktopDrop(path, bytes.length, false, "image/png");
    assert.ok(file instanceof File);
    assert.equal(file.name, "图片 1.png");
    assert.equal(file.type, "image/png");
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], Array.isArray(response) ? response : bytes);
  }
  assert.equal(calls, 3, "each native drop can be claimed only once");
  for (response of [[256], [-1], [1.5], ["1"], [0, 1, 2, 3, 4], null]) {
    await assert.rejects(readDesktopDrop(path, bytes.length), /Unexpected desktop drop response/);
  }
});

test("browser protocol prevents legacy JSON-only admission, including edits and planning streams", async t => {
  clearTauriGlobals();
  t.after(clearTauriGlobals);
  const requests: string[] = [], admitted: string[] = [];
  let legacy = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    const url = String(input);
    requests.push(url);
    const media = new Headers(init.headers).get("Content-Type");
    if (!legacy) return jsonResponse({ conversations: [], snapshot: wireSnapshot("") }, { "X-Pi-N-Instance": crypto.randomUUID() });
    // v2.9.1 strips media parameters and rejects non-JSON POSTs before
    // decoding their fields. Simulate replacement without changing origin.
    if (media?.split(";")[0].trim().toLowerCase() === "application/json") admitted.push(url);
    return new Response("JSON POST required", { status: 415 });
  });
  await settingsApi.bootstrap();
  legacy = true;
  await assert.rejects(settingsApi.bootstrap(), mismatch);
  await assert.rejects(conversationApi.editNode(branch), mismatch);
  await assert.rejects(conversationApi.startDirect({ goal: "Start", config: directConfig(defaultConfig) }), mismatch);
  await assert.rejects(plannerApi.planGoalStream({ goal: "Plan", config: defaultConfig }, () => {}),
    error => mismatch(error) && planningFailureDisposition(error) === "rejected");
  await assert.rejects(imageApi.getWorkspaceImage("run", "image.png"), mismatch);
  assert.deepEqual(admitted, []);
  assert.deepEqual(requests, ["/api/bootstrap", "/api/bootstrap", "/api/edit_node", "/api/start_direct", "/api/plan_goal_stream",
    "/api/get_workspace_image"], "a refused command cannot be retried or read back as an uncertain write");
});

test("a same-port desktop downgrade rejects identified JSON and Planner writes without a second dispatch", async t => {
  const base = "http://127.0.0.1:41904";
  const instance = crypto.randomUUID();
  let lookups = 0;
  installTauriInvoke(async () => { lookups++; return base; });
  t.after(clearTauriGlobals);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    assert.equal(url.origin, base);
    assert.equal(headers.get("Content-Type"), BROWSER_API_MEDIA_TYPE);
    calls.push(url.pathname);
    if (calls.length === 1) return jsonResponse({ conversations: [], snapshot: wireSnapshot("") }, { "X-Pi-N-Instance": instance });
    assert.ok(headers.get("X-Pi-N-Operation")?.startsWith(instance + ":"));
    assert.ok(headers.has("X-Pi-N-Request-Id"));
    return Response.json({ errorInfo: { code: "PROTOCOL_MISMATCH" } }, { status: 415 });
  });
  await settingsApi.bootstrap();
  await assert.rejects(conversationApi.editNode(branch), mismatch);
  await assert.rejects(conversationApi.startDirect({ goal: "Start", config: directConfig(defaultConfig) }), mismatch);
  await assert.rejects(plannerApi.planGoalStream({ goal: "Plan", config: defaultConfig }, () => {}), mismatch);
  assert.deepEqual(calls, ["/api/bootstrap", "/api/edit_node", "/api/start_direct", "/api/plan_goal_stream"]);
  assert.equal(lookups, 1);
});

for (const desktop of [false, true]) {
  test(`${desktop ? "desktop" : "browser"} Direct recovers a lost opening response through the original receipt`, async t => {
    const origin = desktop ? "http://127.0.0.1:41905" : "";
    clearTauriGlobals();
    if (desktop) installTauriInvoke(async () => origin);
    t.after(clearTauriGlobals);
    const epoch = crypto.randomUUID(), runId = crypto.randomUUID();
    const headers = { "X-Pi-N-Instance": epoch };
    const calls: string[] = [];
    let token: string | null = null;
    const opening = { goal: "work", config: directConfig({ ...defaultConfig, repository: "/direct" }) };
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url === origin + "/api/operation_epoch") return jsonResponse(null, headers);
      const body = JSON.parse(String(init.body));
      if (url === origin + "/api/start_direct") {
        assert.deepEqual(body, JSON.parse(JSON.stringify({ ...opening, detail: "metadata", compact: true })));
        token = new Headers(init.headers).get("X-Pi-N-Operation");
        assert.ok(token?.startsWith(epoch + ":"));
        return new Response('{"result":', { headers });
      }
      if (url === origin + "/api/operation_status") {
        assert.deepEqual(body, { operationId: token });
        return jsonResponse({ operationId: token, state: "completed", response: null,
          outcome: { projection: "snapshot", status: 200, runId } }, headers);
      }
      assert.equal(url, origin + "/api/snapshot");
      assert.deepEqual(body, { runId, detail: "metadata", compact: true });
      return jsonResponse(directSnapshot(runId), headers);
    });
    const run = await conversationApi.startDirect(opening);
    assert.equal(run.runId, runId);
    assert.deepEqual(run.events.map(event => event.type), ["direct_opened"]);
    assert.equal("approved" in run || "approvalSequence" in run || "planningId" in run, false);
    assert.deepEqual(calls, ["operation_epoch", "start_direct", "operation_status", "snapshot"].map(
      name => origin + "/api/" + name));
  });
}

test("desktop Direct never resends an uncertain opening or accepts a Planner projection", async t => {
  const origin = "http://127.0.0.1:41906";
  installTauriInvoke(async () => origin);
  t.after(clearTauriGlobals);
  const epoch = crypto.randomUUID(), runId = crypto.randomUUID();
  const headers = { "X-Pi-N-Instance": epoch };
  const commands: string[] = [];
  let token: string | null = null;
  let scenario = "unknown";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    const command = new URL(String(input)).pathname.slice(5);
    commands.push(command);
    if (command === "operation_epoch") return jsonResponse(null, headers);
    if (command === "start_direct") {
      token = new Headers(init.headers).get("X-Pi-N-Operation");
      return new Response('{"result":', { headers });
    }
    if (command === "operation_status") {
      assert.deepEqual(JSON.parse(String(init.body)), { operationId: token });
      if (scenario === "unknown") return jsonResponse({ operationId: token, state: "unknown" }, headers);
      return jsonResponse({ operationId: token, state: "completed", response: null,
        outcome: { projection: "snapshot", status: 200, runId,
          ...(scenario === "planner" && { planningId: "unexpected" }) } }, headers);
    }
    assert.equal(command, "snapshot");
    return jsonResponse(wireSnapshot(runId), headers);
  });
  const send = () => conversationApi.startDirect({ goal: scenario, config: directConfig(defaultConfig) });
  await assert.rejects(send(), hasUnknownOutcome);
  assert.deepEqual(commands.splice(0), ["operation_epoch", "start_direct", "operation_status"]);
  scenario = "planner";
  await assert.rejects(send(), CompletedWithoutResultError);
  assert.deepEqual(commands.splice(0), ["start_direct", "operation_status"]);
  scenario = "wrong-mode";
  await assert.rejects(send(), CompletedWithoutResultError);
  assert.deepEqual(commands, ["start_direct", "operation_status", "snapshot"]);
});

test("browser protocol stays attached across Tauri port rotation and opaque CORS failures", async t => {
  const first = "http://127.0.0.1:41901", next = "http://127.0.0.1:41902";
  let port = first, opaque = false;
  installTauriInvoke(async () => port);
  t.after(clearTauriGlobals);
  const requests: [string, string | null][] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    const url = String(input);
    requests.push([url, new Headers(init.headers).get("Content-Type")]);
    if (url.startsWith(first)) {
      port = next;
      throw new TypeError("Connection refused");
    }
    if (opaque) throw new TypeError("Failed to fetch");
    return Response.json({ error: "Version mismatch", errorInfo: { code: "PROTOCOL_MISMATCH" } }, { status: 415 });
  });
  await assert.rejects(settingsApi.bootstrap(), mismatch);
  await assert.rejects(conversationApi.editNode(branch), mismatch);
  opaque = true;
  await assert.rejects(conversationApi.editNode(branch), DesktopBackendError);
  assert.deepEqual(requests, [
    [first + "/api/bootstrap", BROWSER_API_MEDIA_TYPE],
    [next + "/api/bootstrap", BROWSER_API_MEDIA_TYPE],
    [next + "/api/operation_epoch", BROWSER_API_MEDIA_TYPE],
    [next + "/api/operation_epoch", BROWSER_API_MEDIA_TYPE],
  ]);
});

test("browser mode retains exact relative /api URLs across all services without invoking IPC", async () => {
  clearTauriGlobals();
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  MockEventSource.instances = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;

  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url === "/api/plan_goal_stream") return completedPlan();
    if (url === "/api/get_workspace_image") {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    if (url === "/api/pi_extensions") {
      return jsonResponse({ globalDirectory: "/ext", extensions: [] });
    }
    if (url === "/api/provider_auth") {
      return jsonResponse(validProviderCatalog);
    }
    return jsonResponse(wireSnapshot(""), { "x-pi-n-events": "1", "x-pi-n-instance": crypto.randomUUID() });
  }) as typeof fetch;

  const unsub = subscribeSnapshotChanges(() => {});
  try {
    assert.equal(isTauriDesktop(), false);
    assert.equal(getDesktopTitlebarInset(), 0);
    assert.deepEqual(getDesktopBackendState(), {
      isDesktop: false,
      phase: "browser",
      error: null,
      closed: false,
    });
    assert.equal(getCachedApiUrl("/api/events"), "/api/events");
    assert.equal(await resolveApiUrl("/api/bootstrap"), "/api/bootstrap");

    await runQueries.snapshot();
    const plan = await plannerApi.planGoalStream({ goal: "Ship desktop", config: defaultConfig }, () => {});
    assert.equal(plan.runId, "run-1");
    const blob = await imageApi.getWorkspaceImage("run-1", "img.png");
    assert.equal(blob.size, 4);
    await piExtensions.catalog(true);
    providerAuth.setCachedCatalog(null);
    await providerAuth.catalog(true);

    assert.deepEqual(requestedUrls, [
      "/api/snapshot",
      "/api/plan_goal_stream",
      "/api/get_workspace_image",
      "/api/pi_extensions",
      "/api/provider_auth",
    ]);
    assert.equal(MockEventSource.instances.length, 1);
    assert.equal(MockEventSource.instances[0].url, "/api/events");

    // Browser network error copy stays unchanged.
    globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
    await assert.rejects(
      runQueries.snapshot(),
      error => error instanceof Error && !(error instanceof DesktopBackendError) && /npm run backend/.test(error.message),
    );
  } finally {
    unsub();
    setRuntimeEventsConnectedForTest(false);
    globalThis.fetch = originalFetch;
    (globalThis as unknown as { EventSource: unknown }).EventSource = originalEventSource;
    clearTauriGlobals();
  }
});

test("Tauri mode waits for narrow backend_url IPC once and routes every service call to the dynamic origin", async () => {
  const originalFetch = globalThis.fetch;
  const commands: string[] = [];
  const requestedUrls: string[] = [];
  const observedPhases: string[] = [];
  let resolveIpc!: (url: string) => void;

  installTauriInvoke(cmd => {
    commands.push(cmd);
    return new Promise<string>(resolve => {
      resolveIpc = resolve;
    });
  });

  const unsubState = subscribeDesktopBackendState(() => {
    observedPhases.push(getDesktopBackendState().phase);
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.endsWith("/api/plan_goal_stream")) return completedPlan();
    if (url.endsWith("/api/get_workspace_image")) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "image/webp" },
      });
    }
    if (url.endsWith("/api/pi_extensions")) {
      return jsonResponse({ globalDirectory: "/ext", extensions: [] });
    }
    if (url.endsWith("/api/provider_auth")) {
      return jsonResponse(validProviderCatalog);
    }
    return jsonResponse(wireSnapshot(""), { "X-Pi-N-Instance": crypto.randomUUID() });
  }) as typeof fetch;

  try {
    assert.equal(isTauriDesktop(), true);
    assert.equal(getCachedApiUrl("/api/bootstrap"), null);
    assert.equal(getDesktopBackendState().phase, "connecting");

    providerAuth.setCachedCatalog(null);
    const pendingSnapshot = runQueries.snapshot();
    const pendingImage = imageApi.getWorkspaceImage("run-1", "a.webp");
    const pendingExtensions = piExtensions.catalog(true);
    const pendingProviders = providerAuth.catalog(true);

    await flushMicrotasks();
    // No fetch may fire before backend_url resolves, and concurrent calls share one IPC call.
    assert.deepEqual(commands, ["backend_url"]);
    assert.deepEqual(requestedUrls, []);

    resolveIpc("http://127.0.0.1:54321/");
    const [, imageBlob] = await Promise.all([
      pendingSnapshot,
      pendingImage,
      pendingExtensions,
      pendingProviders,
    ]);
    assert.equal(imageBlob.size, 3);

    // Subsequent streaming call reuses the cached dynamic origin without re-invoking IPC.
    const plan = await plannerApi.planGoalStream({ goal: "Stream in desktop", config: defaultConfig }, () => {});
    assert.equal(plan.runId, "run-1");

    assert.deepEqual(commands, ["backend_url"]);
    assert.deepEqual(requestedUrls.sort(), [
      "http://127.0.0.1:54321/api/get_workspace_image",
      "http://127.0.0.1:54321/api/pi_extensions",
      "http://127.0.0.1:54321/api/plan_goal_stream",
      "http://127.0.0.1:54321/api/provider_auth",
      "http://127.0.0.1:54321/api/snapshot",
    ]);
    assert.equal(getDesktopBackendState().phase, "ready");
    assert.equal("baseUrl" in getDesktopBackendState(), false);
    assert.equal(getCachedApiUrl("/api/snapshot"), "http://127.0.0.1:54321/api/snapshot");
    assert.ok(observedPhases.includes("ready"));
  } finally {
    unsubState();
    globalThis.fetch = originalFetch;
    clearTauriGlobals();
  }
});

for (const reentry of ["ready", "error", "IPC"]) {
  test(`desktop readiness reserves one attempt before re-entry from ${reentry}`, async context => {
    let probes = 0;
    let joined: Promise<string> | undefined;
    installTauriInvoke(async () => {
      const attempt = ++probes;
      if (attempt === 1 && reentry === "error") throw { kind: "not_ready", message: "backend initializing" };
      if (attempt === 1 && reentry === "IPC") joined = resolveBackendBaseUrl();
      return `http://127.0.0.1:${43000 + attempt}`;
    });
    context.after(clearTauriGlobals);
    if (reentry === "error") await assert.rejects(resolveBackendBaseUrl(), { kind: "not_ready" });
    if (reentry === "ready") await resolveBackendBaseUrl();

    const before = probes;
    const unsubscribe = subscribeDesktopBackendState(() => {
      if (getDesktopBackendState().phase === "connecting") joined = resolveBackendBaseUrl();
    });
    const retry = connectionApi.retryDesktopBackend();
    unsubscribe();
    assert.ok(joined, "retry announces connecting and starts IPC synchronously");
    await retry;
    assert.equal(probes - before, 1);
    assert.equal(await joined, `http://127.0.0.1:${43000 + probes}`);
  });
}

test("only typed IPC failures classify a process; native readiness timeout is not retried", async context => {
  for (const error of ["closed stdout", new Error("already shut down"), { kind: "closed" },
    { kind: "foreign", message: "exited unexpectedly" }]) {
    assert.equal(classifyBackendUrlError(error).kind, "ipc_unavailable");
  }
  let probes = 0;
  installTauriInvoke(async () => {
    probes++;
    throw { kind: "readiness_timeout", message: "stderr: closed stdout" };
  });
  context.after(clearTauriGlobals);
  await assert.rejects(settingsApi.bootstrap(), { kind: "readiness_timeout", detail: "stderr: closed stdout" });
  assert.equal(probes, 1);
  assert.equal(getDesktopBackendState().closed, false);
});

test("only explicit desktop Retry asks the supervisor for a new process", async context => {
  const probes: unknown[] = [];
  installTauriInvoke(async (cmd, args) => {
    assert.equal(cmd, "backend_url");
    probes.push(args?.restart);
    if (probes.length < 4) throw { kind: "closed", message: "Pi^n backend exited unexpectedly" };
    return "http://127.0.0.1:43210";
  });
  context.after(clearTauriGlobals);
  await assert.rejects(resolveBackendBaseUrl());
  await assert.rejects(connectionApi.retryDesktopBackend());
  await assert.rejects(resolveBackendBaseUrl());
  await Promise.all([connectionApi.retryDesktopBackend(), connectionApi.retryDesktopBackend()]);
  assert.deepEqual(probes, [false, true, false, true]);
});

test("desktop URL waiters follow a refresh during ready publication and before the await resumes", async context => {
  const first = "http://127.0.0.1:43101";
  const second = "http://127.0.0.1:43102";
  let probes = 0;
  installTauriInvoke(async () => ++probes === 1 ? first : second);
  context.after(clearTauriGlobals);
  let refresh: Promise<void> | undefined;
  const unsubscribe = subscribeDesktopBackendState(() => {
    if (getDesktopBackendState().phase !== "ready") return;
    unsubscribe();
    refresh = connectionApi.retryDesktopBackend();
  });
  context.after(unsubscribe);
  const ready = resolveBackendBaseUrl();
  const path = resolveApiUrl("/api/snapshot");
  assert.deepEqual(await Promise.all([ready, path]), [second, second + "/api/snapshot"]);
  await refresh;
  assert.equal(probes, 2);
});

test("superseded desktop waiters share even a fast replacement failure without waiting out the old IPC", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const old = Promise.withResolvers<string>();
  let probes = 0;
  installTauriInvoke(() => ++probes === 1 ? old.promise : Promise.reject({ kind: "closed", message: "backend already shut down" }));
  context.after(clearTauriGlobals);
  const waits = [
    resolveBackendBaseUrl(),
    resolveApiUrl("/api/snapshot", new AbortController().signal),
    connectionApi.retryDesktopBackend(),
  ];
  await Promise.all(waits.map(wait => assert.rejects(wait, { kind: "closed" })));
  old.resolve("http://127.0.0.1:43101");
  await flushMicrotasks();
  assert.equal(probes, 2);
  assert.equal(getDesktopBackendState().closed, true);
  assert.equal(getCachedApiUrl("/api/events"), null);
});

test("desktop readiness failure keeps concurrent read and write diagnostics independent", async context => {
  let probes = 0;
  installTauriInvoke(async () => { probes++; throw { kind: "closed", message: "backend already shut down" }; });
  context.after(clearTauriGlobals);
  const [write, read] = await Promise.allSettled([
    conversationApi.control("pause", { runId: "one" }), runQueries.snapshot(),
  ]);
  assert.equal(probes, 1);
  assert.ok(write.status === "rejected" && read.status === "rejected");
  for (const { reason } of [write, read]) {
    assert.ok(reason instanceof DesktopBackendError);
    assert.equal(reason.kind, "closed");
    assert.equal(reason.message, getDesktopBackendState().error);
  }
  assert.notEqual(write.reason.requestId, read.reason.requestId);
  assert.equal(write.reason.outcomeUnknown, false, "readiness failed before the write could be sent");
  assert.equal(read.reason.outcomeUnknown, false);
});

test("desktop startup shares slow readiness and lets the cold model catalog finish", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  let ready!: (url: string) => void;
  let finishCatalog!: (response: Response) => void;
  let probes = 0;
  let catalogReads = 0;
  installTauriInvoke(() => {
    probes++;
    return new Promise<string>(resolve => { ready = resolve; });
  });
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/api/bootstrap")) return jsonResponse({ conversations: [], snapshot: wireSnapshot("") });
    catalogReads++;
    return new Promise<Response>(resolve => { finishCatalog = resolve; });
  };
  providerAuth.setCachedCatalog(null);
  try {
    const startup = settingsApi.bootstrap();
    const catalog = providerAuth.catalog();
    const picker = providerAuth.catalog();
    const results = Promise.all([startup, catalog, picker]);
    void results.catch(() => {});
    context.mock.timers.tick(20_000);
    assert.equal(probes, 1);
    assert.equal(catalogReads, 0);
    ready("http://127.0.0.1:54321");
    await startup;
    assert.equal(catalogReads, 1);
    context.mock.timers.tick(30_000);
    finishCatalog(jsonResponse(validProviderCatalog));
    const [, prefetched, selected] = await results;
    assert.deepEqual(prefetched, validProviderCatalog);
    assert.deepEqual(selected, validProviderCatalog);
    assert.equal(catalogReads, 1);
  } finally {
    providerAuth.setCachedCatalog(null);
    globalThis.fetch = originalFetch;
    clearTauriGlobals();
  }
});

test("Windows login extends only the shared cold readiness attempt, not reconnects", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const cold = Promise.withResolvers<string>();
  let probes = 0;
  installTauriInvoke(() => ++probes === 1 ? cold.promise : new Promise(() => {}));
  try {
    (globalThis as TauriGlobal).__PI_N_WINDOWS_AUTOSTART__ = true;
    const retry = connectionApi.retryDesktopBackend();
    const waiting = resolveBackendBaseUrl();
    context.mock.timers.tick(119_999);
    assert.equal(probes, 1);
    cold.resolve("http://127.0.0.1:54322");
    assert.deepEqual(await Promise.all([retry, waiting]), [undefined, "http://127.0.0.1:54322"]);

    const reconnect = assert.rejects(connectionApi.retryDesktopBackend(), error =>
      error instanceof DesktopBackendError && error.kind === "readiness_timeout" && isTransientReadError(error));
    context.mock.timers.tick(45_000);
    await reconnect;
    assert.equal(probes, 2);
  } finally {
    clearTauriGlobals();
  }
});

test("desktop readiness timeout exposes retry and ignores a late IPC reply", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let late!: (url: string) => void;
  let probes = 0;
  installTauriInvoke(() => ++probes === 1
    ? new Promise<string>(resolve => { late = resolve; })
    : Promise.resolve("http://127.0.0.1:54322"));
  try {
    const failed = assert.rejects(settingsApi.bootstrap(), { name: "DesktopBackendError", kind: "readiness_timeout" });
    context.mock.timers.tick(45_000);
    await failed;
    assert.equal(getDesktopBackendState().phase, "error");
    assert.equal(probes, 1, "bootstrap must not repeat the full readiness deadline");

    late("http://127.0.0.1:54321");
    await flushMicrotasks();
    assert.equal(getDesktopBackendState().phase, "error");
    const phases: string[] = [];
    const unsubscribe = subscribeDesktopBackendState(() => phases.push(getDesktopBackendState().phase));
    const retry = connectionApi.retryDesktopBackend();
    unsubscribe();
    assert.deepEqual(phases, ["connecting"], "retry clears the error before bootstrap starts");
    assert.equal(await retry, undefined);
    assert.equal(await resolveBackendBaseUrl(), "http://127.0.0.1:54322");
    assert.equal(getDesktopBackendState().phase, "ready");
    assert.equal(probes, 2);
    assert.deepEqual(phases, ["connecting"], "unmounted readers stop observing the shared attempt");
  } finally {
    clearTauriGlobals();
  }
});

test("backend URL validation rejects non-loopback or malformed URLs and classifies not-ready vs closed errors", async () => {
  assert.equal(normalizeBackendBaseUrl("http://127.0.0.1:41234/"), "http://127.0.0.1:41234");
  assert.equal(normalizeBackendBaseUrl("http://localhost:41234"), "http://localhost:41234");
  for (const invalid of [
    "",
    "not-a-url",
    "https://example.com:443",
    "http://127.0.0.1:0",
    "http://127.0.0.1:54321/api",
    "http://user:pass@127.0.0.1:54321",
    null,
  ]) {
    assert.throws(
      () => normalizeBackendBaseUrl(invalid),
      error => error instanceof DesktopBackendError && error.kind === "invalid_url",
    );
  }

  try {
    // Missing invoke when window.isTauri === true never silently falls back to relative URLs.
    const host = globalThis as TauriGlobal;
    host.isTauri = true;
    delete host.__TAURI_INTERNALS__;
    resetApiBaseForTest();
    await assert.rejects(
      resolveBackendBaseUrl(),
      error => error instanceof DesktopBackendError && error.kind === "ipc_unavailable",
    );

    // Not-ready failure is not permanently cached and recovers on next attempt.
    let attempt = 0;
    installTauriInvoke(async () => {
      attempt++;
      if (attempt === 1) throw { kind: "not_ready", message: "stderr: exited unexpectedly" };
      return "http://127.0.0.1:49001";
    });
    await assert.rejects(
      resolveBackendBaseUrl(),
      error => error instanceof DesktopBackendError && error.kind === "not_ready",
    );
    assert.equal(getDesktopBackendState().phase, "error");
    assert.equal(getDesktopBackendState().closed, false);

    assert.equal(await resolveBackendBaseUrl(), "http://127.0.0.1:49001");
    assert.equal(getDesktopBackendState().phase, "ready");

    // Closed/exited sidecar is surfaced immediately by bootstrap without extra retries.
    let closedInvokes = 0;
    installTauriInvoke(async () => {
      closedInvokes++;
      throw { kind: "closed", message: "进程已退出" };
    });
    await assert.rejects(
      settingsApi.bootstrap(),
      error => error instanceof DesktopBackendError && error.kind === "closed" && error.detail === "进程已退出",
    );
    assert.equal(closedInvokes, 1);
    assert.equal(getDesktopBackendState().phase, "error");
    assert.equal(getDesktopBackendState().closed, true);
  } finally {
    clearTauriGlobals();
  }
});

test("Tauri fetch failure probes backend_url to report closed sidecar or transparently follow a rotated port", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Case 1: sidecar restarts on a new port; stale-port connection refusal retries on the new port.
    let currentUrl = "http://127.0.0.1:42001";
    installTauriInvoke(async () => currentUrl);
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith("http://127.0.0.1:42001")) {
        currentUrl = "http://127.0.0.1:42002";
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse(wireSnapshot(""));
    }) as typeof fetch;

    const snap = await runQueries.snapshot();
    assert.deepEqual(snap, wireSnapshot(""));
    assert.deepEqual(seenUrls, [
      "http://127.0.0.1:42001/api/snapshot",
      "http://127.0.0.1:42002/api/snapshot",
    ]);
    assert.equal(getDesktopBackendState().phase, "ready");
    assert.equal(getCachedApiUrl("/api/snapshot"), "http://127.0.0.1:42002/api/snapshot");

    // Case 2: sidecar shuts down mid-session; fetch error surfaces the real closed diagnostic.
    installTauriInvoke(async () => {
      if (seenUrls.length === 2) return "http://127.0.0.1:42002";
      throw { kind: "closed", message: "Pi^n backend has already shut down." };
    });
    await resolveBackendBaseUrl();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      throw new TypeError("Load failed");
    }) as typeof fetch;

    await assert.rejects(
      runQueries.snapshot(),
      error => error instanceof DesktopBackendError && error.kind === "closed" && /already shut down/.test(error.message),
    );
    assert.equal(getDesktopBackendState().phase, "error");
    assert.equal(getDesktopBackendState().closed, true);

    // Case 3: caller abort while waiting for backend_url only rejects the aborted caller.
    let resolvePending!: (url: string) => void;
    installTauriInvoke(() => new Promise<string>(resolve => { resolvePending = resolve; }));
    const controller = new AbortController();
    const aborted = resolveApiUrl("/api/snapshot", controller.signal);
    const sibling = resolveApiUrl("/api/bootstrap");
    controller.abort(new DOMException("Left view", "AbortError"));
    await assert.rejects(aborted, error => error instanceof DOMException && error.name === "AbortError");
    resolvePending("http://127.0.0.1:42003");
    assert.equal(await sibling, "http://127.0.0.1:42003/api/bootstrap");

    // Case 4: long-running planGoalStream probes backend_url when the stream terminates without completion.
    let streamPhase = 0;
    installTauriInvoke(async () => {
      streamPhase++;
      if (streamPhase === 1) return "http://127.0.0.1:42004";
      throw { kind: "closed", message: "Pi^n backend exited unexpectedly after startup (exit status: 9)." };
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/operation_epoch")) return jsonResponse(null, { "X-Pi-N-Instance": crypto.randomUUID() });
      if (String(input).endsWith("/api/operation_status")) return jsonResponse({state:"unknown"});
      assert.equal(String(input), "http://127.0.0.1:42004/api/plan_goal_stream");
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    await assert.rejects(
      plannerApi.planGoalStream({ goal: "Long stream", config: defaultConfig }, () => {}),
      error => error instanceof DesktopBackendError && error.kind === "closed" && /exit status: 9/.test(error.message),
    );
    assert.equal(getDesktopBackendState().phase, "error");
    assert.equal(getDesktopBackendState().closed, true);
  } finally {
    globalThis.fetch = originalFetch;
    clearTauriGlobals();
  }
});

test("SSE reconnects cleanly in browser mode using relative /api/events", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  clearTauriGlobals();
  const originalEventSource = globalThis.EventSource;
  MockEventSource.instances = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;

  const statuses: RuntimeEventsStatus[] = [];
  const snapshots: string[] = [];
  const unsubStatus = subscribeRuntimeEventsStatus(status => statuses.push(status));
  const unsubSnap = subscribeSnapshotChanges(event => snapshots.push(event.version));
  let updates = 0;
  const unsubscribeUi = subscribeSessionUi(() => updates++, () => ["active", "alternate"]);
  let openings = 0;
  const unsubscribeOpenings = subscribeCommandOpenings(() => openings++);
  try {
    enableRuntimeEvents();
    assert.equal(MockEventSource.instances.length, 1);
    assert.equal(MockEventSource.instances[0].url, "/api/events");

    MockEventSource.instances[0].emitOpen();
    await flushMicrotasks();
    assert.deepEqual(statuses.at(-1), { connected: true, reconnected: false });

    MockEventSource.instances[0].emitError(MockEventSource.CLOSED);
    await flushMicrotasks();
    assert.deepEqual(statuses.at(-1), { connected: false, reconnected: false });

    context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
    assert.equal(MockEventSource.instances.length, 2);
    assert.equal(MockEventSource.instances[1].url, "/api/events");

    MockEventSource.instances[1].emitOpen();
    MockEventSource.instances[1].emitEvent("snapshot_changed", { runId: "r1", version: "v2" });
    MockEventSource.instances[1].emitEvent("session_ui_changed", {});
    MockEventSource.instances[1].emitEvent("command_opening", {});
    await flushMicrotasks();
    assert.deepEqual(statuses.at(-1), { connected: true, reconnected: true });
    assert.deepEqual(snapshots, ["v2"]);
    assert.equal(updates, 1);
    MockEventSource.instances[1].emitEvent("session_ui_changed", { scopes: ["other"] });
    MockEventSource.instances[1].emitEvent("session_ui_changed", { scopes: ["alternate", "active"] });
    await flushMicrotasks();
    assert.equal(updates, 2, "ignore unrelated scopes and coalesce both Home roles");
    assert.equal(openings, 1);
  } finally {
    unsubscribeOpenings();
    unsubscribeUi();
    unsubSnap();
    unsubStatus();
    setRuntimeEventsConnectedForTest(false);
    (globalThis as unknown as { EventSource: unknown }).EventSource = originalEventSource;
    clearTauriGlobals();
  }
});

test("SSE in Tauri mode waits for backend_url, avoids orphaned streams on unsubscribe, and re-resolves URL on reconnect", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const originalEventSource = globalThis.EventSource;
  MockEventSource.instances = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;

  const statuses: RuntimeEventsStatus[] = [];
  const snapshots: string[] = [];
  const unsubStatus = subscribeRuntimeEventsStatus(status => statuses.push(status));

  try {
    // 1. Unsubscribing while backend_url is still pending must never open an orphaned EventSource.
    let resolveEarly!: (url: string) => void;
    installTauriInvoke(() => new Promise<string>(resolve => { resolveEarly = resolve; }));
    enableRuntimeEvents();
    const unsubEarly = subscribeSnapshotChanges(() => {});
    await flushMicrotasks();
    assert.equal(MockEventSource.instances.length, 0);
    unsubEarly();
    resolveEarly("http://127.0.0.1:43000");
    await flushMicrotasks();
    assert.equal(MockEventSource.instances.length, 0);

    // 2. Connect -> disconnect (even in CONNECTING state) -> temporary not-ready -> reconnect on rotated port.
    invalidateBackendBaseUrl();
    const responses: Array<string | Error> = [
      "http://127.0.0.1:43001",
      new Error("backend restarting"),
      "http://127.0.0.1:43002",
    ];
    let invokeCount = 0;
    installTauriInvoke(async cmd => {
      assert.equal(cmd, "backend_url");
      const next = responses[invokeCount++] ?? "http://127.0.0.1:43002";
      if (next instanceof Error) throw { kind: "not_ready", message: next.message };
      return next;
    });

    const unsubSnap = subscribeSnapshotChanges(event => snapshots.push(event.version));
    try {
      enableRuntimeEvents();
      await flushMicrotasks();
      assert.equal(MockEventSource.instances.length, 1);
      assert.equal(MockEventSource.instances[0].url, "http://127.0.0.1:43001/api/events");

      MockEventSource.instances[0].emitOpen();
      await flushMicrotasks();
      assert.deepEqual(statuses.at(-1), { connected: true, reconnected: false });

      // Simulate TCP disconnect (WebKit/WebView2 emits error with readyState === CONNECTING).
      MockEventSource.instances[0].emitError(MockEventSource.CONNECTING);
      await flushMicrotasks();
      assert.equal(MockEventSource.instances[0].closed, true);
      assert.equal(getDesktopBackendState().phase, "connecting", "the retired URL cannot still advertise readiness");
      assert.equal(getCachedApiUrl("/api/events"), null);
      assert.deepEqual(statuses.at(-1), { connected: false, reconnected: false });

      // First retry hits transient not-ready error; handled cleanly and reschedules.
      context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
      await flushMicrotasks();
      assert.equal(MockEventSource.instances.length, 1);
      assert.equal(getDesktopBackendState().phase, "error");

      // Second retry resolves the new dynamic port and reconnects.
      context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
      await flushMicrotasks();
      assert.equal(MockEventSource.instances.length, 2);
      assert.equal(MockEventSource.instances[1].url, "http://127.0.0.1:43002/api/events");
      assert.equal(getDesktopBackendState().phase, "ready");

      MockEventSource.instances[1].emitOpen();
      MockEventSource.instances[1].emitEvent("snapshot_changed", { runId: "r2", version: "v9" });
      await flushMicrotasks();
      assert.deepEqual(statuses.at(-1), { connected: true, reconnected: true });
      assert.deepEqual(snapshots, ["v9"]);
    } finally {
      unsubSnap();
    }
  } finally {
    unsubStatus();
    setRuntimeEventsConnectedForTest(false);
    (globalThis as unknown as { EventSource: unknown }).EventSource = originalEventSource;
    clearTauriGlobals();
  }
});

function mockEventSources(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const host = globalThis as { EventSource?: unknown };
  const original = host.EventSource;
  host.EventSource = MockEventSource;
  MockEventSource.instances = [];
  context.after(() => {
    setRuntimeEventsConnectedForTest(false);
    host.EventSource = original;
    clearTauriGlobals();
  });
  return MockEventSource.instances;
}

test("a subscriber joining during shell attachment shares one readiness attempt and SSE source", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  context.after(subscribeSnapshotChanges(() => {}));
  let probes = 0, joined = 0;
  context.after(subscribeDesktopBackendState(() => {
    if (getDesktopBackendState().phase !== "connecting") return;
    joined++;
    context.after(subscribePlanningOutput(() => {}));
  }));
  (globalThis as TauriGlobal).__TAURI_INTERNALS__ = { invoke: async () => {
    probes++;
    return "http://127.0.0.1:43200";
  } };
  enableRuntimeEvents();
  await flushMicrotasks();
  assert.equal(joined, 1);
  assert.equal(probes, 1);
  assert.deepEqual(sources.map(source => source.url), ["http://127.0.0.1:43200/api/events"]);
});

test("queued relative SSE cannot outlive shell attachment or silence desktop polling", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  const versions: string[] = [];
  const statuses: RuntimeEventsStatus[] = [];
  context.after(subscribeSnapshotChanges(event => versions.push(event.version)));
  context.after(subscribeRuntimeEventsStatus(status => statuses.push(status)));
  enableRuntimeEvents();
  sources[0].emitOpen();
  await flushMicrotasks();
  sources[0].emitEvent("snapshot_changed", { runId: "r", version: "browser" });
  // No intervening HTTP request to notice IPC before queued delivery.
  (globalThis as TauriGlobal).__TAURI_INTERNALS__ = { invoke: async () => "http://127.0.0.1:43200" };
  await flushMicrotasks();
  assert.deepEqual(versions, []);
  assert.equal(isRuntimeEventsConnected(), false);
  assert.equal(sources[0].closed, true);
  context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
  await flushMicrotasks();
  assert.equal(sources[1].url, "http://127.0.0.1:43200/api/events");
  sources[1].emitOpen();
  sources[1].emitEvent("snapshot_changed", { runId: "r", version: "desktop" });
  await flushMicrotasks();
  assert.deepEqual(versions, ["desktop"]);
  assert.deepEqual(statuses.map(s => s.connected), [true, false, true]);
  delete (globalThis as TauriGlobal).__TAURI_INTERNALS__;
  assert.equal(isRuntimeEventsConnected(), false, "a quiet stale stream cannot suspend the watchdog");
  assert.equal(sources[1].closed, true);
});

test("old SSE cleanup cannot unsubscribe a remounted callback from a fresh connection", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  const versions: string[] = [];
  const receive = (event: { version: string }) => versions.push(event.version);
  const stop = subscribeSnapshotChanges(receive);
  enableRuntimeEvents();
  sources[0].emitEvent("snapshot_changed", { runId: "r", version: "old" });
  stop();
  context.after(subscribeSnapshotChanges(receive));
  stop();
  sources[1].emitEvent("snapshot_changed", { runId: "r", version: "fresh" });
  await flushMicrotasks();
  assert.deepEqual(versions, ["fresh"]);
  assert.equal(sources[1].closed, false);
});

test("protocol refusal stops snapshot retries and reports once until manual reconnection", async context => {
  mockEventSources(context);
  const host = globalThis as { document?: unknown };
  const original = host.document;
  host.document = Object.assign(new EventTarget(), { hidden: false });
  installTauriInvoke(async () => "http://127.0.0.1:43200");
  await resolveBackendBaseUrl();
  const id = "test", store = new RunSnapshotStore(wireSnapshot(id));
  let reads = 0, reports = 0;
  const unsubscribe = connectionApi.subscribeProtocolMismatch(() => reports++);
  const scheduler = startSnapshotPolling(store);
  context.after(() => { scheduler.stop(); unsubscribe(); host.document = original; });
  context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", async () => ++reads === 1
    ? new Response("contract", { status: 415 })
    : jsonResponse({ snapshot: wireSnapshot(id), version: "fresh", activity: [] }));
  scheduler.update({ runIds: [id], viewedRunId: id, viewedPhase: "draft", viewedHasActiveExecutions: false,
    heldRunId: "", workingRunIds: [], hiddenNotifications: false });
  context.mock.timers.tick(0);
  await flushMicrotasks();
  assert.equal(reports, 1);
  store.push(id);
  context.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.equal(reads, 1);
  assert.equal(store.status(id).suspended, false);
  await connectionApi.retryDesktopBackend();
  context.mock.timers.tick(0);
  await flushMicrotasks();
  assert.equal(store.status(id).version, "fresh");
});

for (const stale of ["completed", "missing"]) {
  test(`an SSE-triggered poll cannot mark the replacement sidecar's Run ${stale}`, async context => {
    const sources = mockEventSources(context);
    const host = globalThis as { document?: unknown };
    const original = host.document;
    host.document = Object.assign(new EventTarget(), { hidden: false });
    let now = 0, reads = 0;
    context.mock.method(performance, "now", () => now);
    installTauriInvoke(async () => "http://127.0.0.1:43200");
    await resolveBackendBaseUrl();
    const late = Promise.withResolvers<Response>();
    context.mock.method(globalThis, "fetch", async () => ++reads === 1 ? late.promise :
      jsonResponse({ snapshot: directSnapshot(runId), version: "fresh", activity: [] }));
    const runId = "active";
    const store = new RunSnapshotStore(directSnapshot(runId));
    const scheduler = startSnapshotPolling(store);
    context.after(() => {
      scheduler.stop();
      host.document = original;
    });
    scheduler.update({ viewedRunId: runId, viewedPhase: "running", viewedHasActiveExecutions: true,
      runIds: [runId], heldRunId: "", workingRunIds: [runId], hiddenNotifications: false });
    enableRuntimeEvents();
    sources[0].emitOpen();
    sources[0].emitEvent("snapshot_changed", { runId, version: "old" });
    await flushMicrotasks();
    context.mock.timers.tick(0);
    await flushMicrotasks();
    assert.equal(reads, 1);

    await connectionApi.retryDesktopBackend();
    late.resolve(stale === "missing" ? Response.json({ errorInfo: { code: "RUN_NOT_FOUND", message: "Run not found" } }, { status: 404 })
      : jsonResponse({ version: "old", activity: [], snapshot: { ...directSnapshot(runId, 2), phase: "completed", turnOutcome: { status: "completed", sequence: 2 },
        events: [...directSnapshot(runId).events, { type: "finished", sequence: 2, timestamp: 2 }] } }));
    await flushMicrotasks();
    assert.equal(store.status(runId).suspended, false);
    assert.equal(store.indicators.get()[runId].completion, undefined);
    assert.equal(store.getView().phase, "running");
    now += RUNTIME_EVENTS_RETRY_MS;
    context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
    await flushMicrotasks();
    assert.equal(store.status(runId).version, "fresh");
    assert.equal(reads, 2);
  });
}

test("same-port desktop Retry separates history reads and workspace catalogs", async context => {
  installTauriInvoke(async () => "http://127.0.0.1:43203");
  context.after(clearTauriGlobals);
  await resolveBackendBaseUrl();
  const oldHistory = Promise.withResolvers<Response>();
  const newHistory = Promise.withResolvers<Response>();
  const oldFiles = Promise.withResolvers<Response>();
  let histories = 0, files = 0, skills = 0;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    switch (new URL(String(input)).pathname) {
      case "/api/history": return ++histories === 1 ? oldHistory.promise : newHistory.promise;
      case "/api/list_files": return ++files === 1 ? oldFiles.promise : jsonResponse({ files: ["new"] });
      case "/api/list_skills": return jsonResponse({ skills: [{ name: "skill-" + ++skills }] });
      default: throw new Error("Unexpected request: " + String(input));
    }
  });
  const runId = "same-run", repo = "/same-path";
  const before = historyApi.history(runId);
  const delayed = workspaceCatalog.listFiles(repo);
  assert.equal((await workspaceCatalog.listSkills(repo))[0].name, "skill-1");

  await connectionApi.retryDesktopBackend();
  const after = historyApi.history(runId);
  assert.notEqual(before, after);
  assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new"]);
  assert.equal((await workspaceCatalog.listSkills(repo))[0].name, "skill-2");
  oldFiles.resolve(jsonResponse({ files: ["old"] }));
  oldHistory.resolve(jsonResponse({ ...wireSnapshot(runId), title: "old" }));
  assert.deepEqual(await delayed, ["old"]);
  assert.equal((await before).title, "old");
  assert.equal(historyApi.history(runId), after);
  newHistory.resolve(jsonResponse({ ...wireSnapshot(runId), title: "new" }));
  assert.equal((await after).title, "new");
  assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new"]);
  assert.deepEqual({ histories, files, skills }, { histories: 2, files: 2, skills: 2 });
});

test("a cancelled bootstrap cannot enable SSE through late HTTP headers", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  const late = Promise.withResolvers<Response>();
  context.mock.method(globalThis, "fetch", () => late.promise);
  context.after(subscribeSnapshotChanges(() => {}));
  const controller = new AbortController();
  const loading = settingsApi.bootstrap(controller.signal);
  controller.abort();
  await assert.rejects(loading, error => error === controller.signal.reason);
  late.resolve(jsonResponse({ conversations: [], snapshot: wireSnapshot("") }, { "x-pi-n-events": "1" }));
  await flushMicrotasks();
  assert.equal(sources.length, 0);
});

test("a delayed same-origin response cannot advertise events after a newer instance was observed", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  const late = Promise.withResolvers<Response>();
  context.mock.method(globalThis, "fetch", (url: string) => url.endsWith("/snapshot") ? late.promise :
    Promise.resolve(jsonResponse({ conversations: [], snapshot: wireSnapshot("") }, { "x-pi-n-instance": crypto.randomUUID() })));
  context.after(subscribeSnapshotChanges(() => {}));
  const read = runQueries.snapshot();
  await settingsApi.bootstrap();
  late.resolve(jsonResponse(wireSnapshot(""), { "x-pi-n-events": "1" }));
  assert.deepEqual(await read, wireSnapshot(""));
  assert.equal(sources.length, 0);
});

test("a late relative response cannot enable desktop events when the shell attaches", async context => {
  const sources = mockEventSources(context);
  clearTauriGlobals();
  const late = Promise.withResolvers<Response>();
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = input => {
    assert.equal(String(input), "/api/snapshot");
    return late.promise;
  };
  context.after(subscribeSnapshotChanges(() => {}));
  const read = runQueries.snapshot();
  // Attaching IPC at runtime doesn't reset the module or explicitly invalidate.
  (globalThis as TauriGlobal).__TAURI_INTERNALS__ = { invoke: async () => "http://127.0.0.1:43200" };
  await resolveBackendBaseUrl();
  late.resolve(jsonResponse(wireSnapshot(""), { "x-pi-n-events": "1" }));
  assert.deepEqual(await read, wireSnapshot(""));
  assert.equal(sources.length, 0);
});

for (const force of [false, true]) {
  test(`live Tauri SSE retires without onerror on ${force ? "force refresh with port reuse" : "URL invalidation"}`, async context => {
    const sources = mockEventSources(context);
    const first = "http://127.0.0.1:43201";
    const second = force ? first : "http://127.0.0.1:43202";
    let probes = 0;
    installTauriInvoke(async () => ++probes === 1 ? first : second);
    await resolveBackendBaseUrl();
    const statuses: RuntimeEventsStatus[] = [];
    const received: string[] = [];
    context.after(subscribeRuntimeEventsStatus(status => statuses.push(status)));
    context.after(subscribeSnapshotChanges(event => received.push(event.version)));
    context.after(subscribePlanningOutput(event => received.push(event.planningId)));
    context.after(subscribeExecutionOutput("run", "exec", () => received.push("output")));
    context.after(subscribeSettledOutputs(() => received.push("settled")));
    context.after(subscribeHookActivity(id => received.push(id)));
    context.after(subscribeHookRunChanges(() => received.push("hooks")));
    const emit = (source: MockEventSource) => {
      source.emitEvent("snapshot_changed", { runId: "run", version: "snapshot" });
      source.emitEvent("planning_output_available", { runId: "run", planningId: "planning" });
      source.emitEvent("output_available", { runId: "run", executionId: "exec", totalBytes: 5, settled: true });
      source.emitEvent("hook_activity", { hookId: "activity" });
      source.emitEvent("hook_runs_changed", {});
    };

    enableRuntimeEvents();
    const old = sources[0];
    old.emitOpen();
    // Leave an open status queued in one case, an established connection in the other.
    if (!force) {
      await flushMicrotasks();
      assert.deepEqual(statuses.splice(0), [{ connected: true, reconnected: false }]);
    }
    assert.equal(isRuntimeEventsConnected(), true);
    emit(old);
    notifyExecutionSettled("run", "exec");
    if (!force) invalidateBackendBaseUrl();
    const replacement = force ? connectionApi.retryDesktopBackend() : resolveBackendBaseUrl();
    const retired = { closed: old.closed, connected: isRuntimeEventsConnected() };
    await replacement;
    enableRuntimeEvents(); // A fresh capability header must not bypass or duplicate the retry.
    old.emitOpen();
    emit(old);
    await flushMicrotasks();
    assert.deepEqual({ ...retired, received, statuses }, {
      closed: true, connected: false, received: [], statuses: [{ connected: false, reconnected: false }],
    });
    assert.equal(isRuntimeEventsConnected(), false);
    context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS - 1);
    assert.equal(sources.length, 1);
    context.mock.timers.tick(1);
    await flushMicrotasks();
    assert.deepEqual(sources.map(source => source.url), [first + "/api/events", second + "/api/events"]);

    const current = sources[1];
    current.emitOpen();
    emit(current);
    old.emitError();
    await flushMicrotasks();
    assert.deepEqual(received, ["snapshot", "planning", "output", "settled", "activity", "hooks"]);
    assert.deepEqual(statuses.slice(1), [{ connected: true, reconnected: true }]);
    assert.equal(isRuntimeEventsConnected(), true);
    assert.equal(getCachedApiUrl("/api/events"), current.url);
    context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
    assert.equal(sources.length, 2);
    assert.equal(probes, 2);
  });
}

test("Tauri SSE stops dispatch if an earlier listener invalidates the backend", async context => {
  const sources = mockEventSources(context);
  installTauriInvoke(async () => "http://127.0.0.1:43203");
  await resolveBackendBaseUrl();
  const received: string[] = [];
  context.after(subscribeExecutionOutput("run", "exec", () => {
    received.push("output");
    invalidateBackendBaseUrl();
  }));
  context.after(subscribeSettledOutputs(() => received.push("settled")));
  enableRuntimeEvents();
  sources[0].emitEvent("output_available", { runId: "run", executionId: "exec", totalBytes: 5, settled: true });
  await flushMicrotasks();
  assert.deepEqual(received, ["output"]);
});

test("Tauri SSE discards a URL superseded between ready and EventSource construction", async context => {
  const sources = mockEventSources(context);
  let probes = 0;
  installTauriInvoke(async () => `http://127.0.0.1:${43300 + ++probes}`);
  const unsubscribe = subscribeDesktopBackendState(() => {
    if (getDesktopBackendState().phase !== "ready") return;
    unsubscribe();
    queueMicrotask(() => { void connectionApi.retryDesktopBackend(); });
  });
  context.after(unsubscribe);
  context.after(subscribeSnapshotChanges(() => {}));
  enableRuntimeEvents();
  await flushMicrotasks();
  context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
  await flushMicrotasks();
  assert.deepEqual(sources.map(source => source.url), ["http://127.0.0.1:43302/api/events"]);
  assert.equal(probes, 2);
});

test("Tauri SSE cancels queued status and retry when subscriptions end or the document hides", async context => {
  const sources = mockEventSources(context);
  const host = globalThis as { document?: unknown };
  const original = host.document;
  const doc = Object.assign(new EventTarget(), { hidden: false });
  host.document = doc;
  context.after(() => { host.document = original; });
  let probes = 0;
  installTauriInvoke(async () => `http://127.0.0.1:${43400 + ++probes}`);
  await resolveBackendBaseUrl();
  enableRuntimeEvents();
  const unsubscribe = subscribeSnapshotChanges(() => {});
  sources[0].emitOpen();
  unsubscribe();
  const statuses: RuntimeEventsStatus[] = [];
  context.after(subscribeRuntimeEventsStatus(status => statuses.push(status)));
  const stop = subscribeSnapshotChanges(() => {});
  context.after(stop);
  sources[1].emitOpen();
  invalidateBackendBaseUrl();
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  context.mock.timers.tick(2 * RUNTIME_EVENTS_RETRY_MS);
  await flushMicrotasks();
  assert.deepEqual(statuses, []);
  assert.equal(probes, 1);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await flushMicrotasks();
  assert.equal(sources[2].url, "http://127.0.0.1:43402/api/events");
  invalidateBackendBaseUrl();
  stop();
  context.mock.timers.tick(2 * RUNTIME_EVENTS_RETRY_MS);
  await flushMicrotasks();
  assert.equal(probes, 2);
  assert.equal(sources.length, 3);
  assert.deepEqual(statuses, []);
});

test("an old SSE connection cannot invalidate a replacement backend or deliver queued events to new subscribers", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const originalEventSource = globalThis.EventSource;
  MockEventSource.instances = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;
  let port = 43001;
  let resolutions = 0;
  installTauriInvoke(async () => { resolutions++; return `http://127.0.0.1:${port}`; });
  let unsubscribe = () => {};
  try {
    await resolveBackendBaseUrl();
    unsubscribe = subscribeSnapshotChanges(() => {});
    enableRuntimeEvents();
    const oldSource = MockEventSource.instances[0];
    port = 43002;
    invalidateBackendBaseUrl();
    await resolveBackendBaseUrl();
    oldSource.emitError();
    assert.equal(getCachedApiUrl('/api/snapshot'), 'http://127.0.0.1:43002/api/snapshot');
    context.mock.timers.tick(RUNTIME_EVENTS_RETRY_MS);
    await flushMicrotasks();
    assert.equal(resolutions, 2);
    const source = MockEventSource.instances[1];
    assert.equal(source.url, 'http://127.0.0.1:43002/api/events');
    source.emitEvent('snapshot_changed', { runId: 'same-run', version: 'queued-before-close' });
    unsubscribe();
    const versions: string[] = [];
    unsubscribe = subscribeSnapshotChanges(event => versions.push(event.version));
    source.emitEvent('snapshot_changed', { runId: 'same-run', version: 'late-after-close' });
    MockEventSource.instances[2].emitEvent('snapshot_changed', { runId: 'same-run', version: 'current' });
    await flushMicrotasks();
    assert.deepEqual(versions, ['current']);
  } finally {
    unsubscribe();
    setRuntimeEventsConnectedForTest(false);
    (globalThis as unknown as { EventSource: unknown }).EventSource = originalEventSource;
    clearTauriGlobals();
  }
});

test("keep-awake uses live IPC receivers, preferring internals and falling back to core", async () => {
  clearTauriGlobals();
  const host = globalThis as TauriGlobal;
  try {
    await assert.rejects(getKeepAwakeStatus(), /IPC unavailable/);
    await assert.rejects(setKeepAwake(true), /IPC unavailable/);
    host.__TAURI__ = { core: {
      async invoke(command, args) {
        assert.equal(this, host.__TAURI__?.core);
        assert.equal(command, "set_keep_awake");
        assert.deepEqual(args, { enabled: false });
      },
    } };
    host.__TAURI_INTERNALS__ = {
      async invoke(command) {
        assert.equal(this, host.__TAURI_INTERNALS__);
        assert.equal(command, "keep_awake_status");
        return { enabled: true, active: false };
      },
    };
    assert.deepEqual(await getKeepAwakeStatus(), { enabled: true, active: false });
    delete host.__TAURI_INTERNALS__;
    assert.equal(isTauriDesktop(), true);
    assert.deepEqual(await setKeepAwake(false), { enabled: false, active: false });
    host.__TAURI__ = { core: { invoke: async () => null } };
    await assert.rejects(getKeepAwakeStatus(), /Invalid keep-awake status/);
  } finally {
    clearTauriGlobals();
  }
});

test("isMacosTauriDesktop activates only for Tauri desktop on macOS and stays false in browser or Windows Tauri", () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setNavigator = (value: unknown) => {
    Object.defineProperty(globalThis, "navigator", {
      value,
      configurable: true,
      writable: true,
    });
  };
  try {
    clearTauriGlobals();
    setNavigator({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    assert.equal(isMacosPlatform(), true);
    assert.equal(isMacosTauriDesktop(), false);

    installTauriInvoke(async () => "http://127.0.0.1:43000");
    assert.equal(isMacosPlatform(), true);
    assert.equal(isMacosTauriDesktop(), true);

    setNavigator({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
    assert.equal(isMacosPlatform(), false);
    assert.equal(isMacosTauriDesktop(), false);

    setNavigator({ userAgentData: { platform: "macOS" }, platform: "Win32", userAgent: "" });
    assert.equal(isMacosPlatform(), true);
    assert.equal(isMacosTauriDesktop(), true);

    setNavigator({ userAgentData: { platform: "Windows" }, platform: "MacIntel", userAgent: "" });
    assert.equal(isWindowsTauriDesktop(), true);
    assert.equal(usesAppleShortcuts(), false);
    assert.equal(isMacosPlatform(), false);
    assert.equal(isMacosTauriDesktop(), false);

    setNavigator({ platform: "iPhone", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" });
    assert.equal(usesAppleShortcuts(), true);
    assert.equal(isMacosPlatform(), false);
    assert.equal(isMacosTauriDesktop(), false);
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
    clearTauriGlobals();
  }
});

test("getWorkspaceImage accepts all backend-supported image MIME types and rejects unsafe types", async () => {
  const originalFetch = globalThis.fetch;
  clearTauriGlobals();
  try {
    for (const mime of [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/bmp",
      "image/avif",
      "image/x-icon",
      "image/svg+xml",
      "image/svg+xml; charset=utf-8",
    ]) {
      globalThis.fetch = (async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "Content-Type": mime },
        })) as typeof fetch;
      const blob = await imageApi.getWorkspaceImage("run-1", "preview.img");
      assert.equal(blob.size, 4, `expected ${mime} to succeed`);
    }

    for (const mime of ["text/html", "application/json", "image/tiff", ""]) {
      globalThis.fetch = (async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: mime ? { "Content-Type": mime } : {},
        })) as typeof fetch;
      await assert.rejects(
        imageApi.getWorkspaceImage("run-1", "bad.img"),
        /无法加载图片|Unable to load image/,
        `expected ${mime || "(empty)"} to be rejected`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    clearTauriGlobals();
  }
});
