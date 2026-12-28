import assert from 'node:assert/strict';
import test from 'node:test';
import { readPrivateStream } from '../src/services/backend/privateStream.ts';
import { invalidateBackendBaseUrl, resetApiBaseForTest } from '../src/services/apiBase.ts';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { createDesktopTerminal, resizeDesktopTerminal, writeDesktopTerminal, subscribeDesktopTerminalEvents } from '../src/services/desktopTerminal.ts';
import { createWebTerminal, killWebTerminal, subscribeWebTerminalEvents } from '../src/services/webTerminal.ts';

function stubTransport(mode: 'desktop' | 'browser', call: (command: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>) {
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: typeof invoke } };
  const originalTauri = host.__TAURI_INTERNALS__;
  const originalFetch = globalThis.fetch;
  async function invoke(command: string, args: Record<string, unknown> = {}) { return call(command, args); }
  const originalWindow = Object.getOwnPropertyDescriptor(host, 'window');
  if (mode === 'desktop') {
    Object.defineProperty(host, 'window', { configurable: true, value: host });
    Object.assign(host, { __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback() {} } });
  } else delete host.__TAURI_INTERNALS__;
  const epoch = crypto.randomUUID();
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Content-Type'), BROWSER_API_MEDIA_TYPE);
    assert.match(headers.get('X-Pi-N-Request-Id') ?? '', /^[0-9a-f-]{36}$/);
    const command = String(input).split('/').at(-1)!;
    const token = headers.get('X-Pi-N-Operation');
    if (command === 'operation_epoch' || command === 'operation_status') {
      assert.equal(token, null);
      return Response.json({ result: command === 'operation_epoch' ? null : { state: 'unknown' } },
        { headers: { 'X-Pi-N-Instance': epoch } });
    }
    if (command === 'terminal_stream') assert.equal(token, null);
    else assert.ok(token?.startsWith(epoch + ':'));
    const result = await call(command, JSON.parse(String(init?.body)), init?.signal ?? undefined);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify({ result: result ?? null }));
  };
  resetApiBaseForTest();
  return () => {
    globalThis.fetch = originalFetch;
    host.__TAURI_INTERNALS__ = originalTauri;
    if (originalWindow) Object.defineProperty(host, 'window', originalWindow);
    else Reflect.deleteProperty(host, 'window');
    resetApiBaseForTest();
  };
}

for (const mode of ['desktop', 'browser'] as const) {
  test(`${mode} rejects and closes a terminal without current session metadata`, async () => {
    const closed: unknown[] = [];
    const restore = stubTransport(mode, async (command, args) => {
      if (command === 'terminal_create') return { sessionId: 'unsupported', shell: 'sh', cwd: args.workspacePath };
      if (command === 'terminal_kill') closed.push(args.sessionId);
    });
    try {
      await assert.rejects(createDesktopTerminal('/repo'), /Unsupported terminal session format/);
      assert.deepEqual(closed, ['unsupported']);
    } finally { restore(); }
  });
}

for (const transport of ['binary', 'postMessage']) test(`desktop terminal grants credit only after rendering and orders exit after the tail (${transport})`, { timeout: 5000 }, async () => {
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const received: string[] = [];
  const restore = stubTransport('desktop', async (command, args) => {
    if (command === 'terminal_create') {
      const output = args.output as { onmessage(value: unknown): void };
      for (const byte of [0, 128, 255, 1, 2]) {
        output.onmessage(transport === 'binary' ? new Uint8Array([byte]).buffer : [byte]);
      }
      output.onmessage({ sessionId: 'new', exitCode: 3 });
      return { sessionId: 'new', shell: 'sh', cwd: '/repo', ptyBackend: 'unix' };
    }
    if (command === 'terminal_ack') received.push('ack:' + args.through);
  });
  const unsubscribe = await subscribeDesktopTerminalEvents({
    async onOutput({ data }) {
      if (data[0] === 1) await release.promise;
      received.push(String(data[0]));
    },
    onExit({ exitCode }) { received.push('exit:' + exitCode); done.resolve(); },
  });
  try {
    await createDesktopTerminal('/repo');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, ['0', '128', '255']);
    release.resolve();
    await done.promise;
    assert.deepEqual(received, ['0', '128', '255', '1', 'ack:4', '2', 'exit:3']);
  } finally { release.resolve(); unsubscribe(); restore(); }
});

test('private stream fences buffered frames on backend retirement and stops on protocol refusal', async t => {
  resetApiBaseForTest();
  const seen: string[] = [];
  let cancelled = false;
  const page = { key: 'surface', cols: 80, rows: 24, data: 'paint' };
  const frame = 'data: ' + JSON.stringify(page) + '\n\n';
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame + frame)); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const watch = () => readPrivateStream(new AbortController(), 'session_tui_stream', { keys: ['surface'] }, paint => {
    seen.push(paint.data);
    invalidateBackendBaseUrl();
  });
  await watch();
  assert.deepEqual(seen, ['paint']);
  assert.equal(cancelled, true);
  fetch.mock.mockImplementation(async () => new Response('mismatch', { status: 415 }));
  const reported = Promise.withResolvers<void>();
  t.mock.method(console, 'error', () => reported.resolve());
  let done = false;
  const parked = watch().then(() => { done = true; });
  await reported.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false, 'a refusal cannot cause a timed reconnect');
  invalidateBackendBaseUrl();
  await parked;
  assert.equal(fetch.mock.callCount(), 2);
});

test('a late refusal from a retired private stream cannot block the next reader', async t => {
  resetApiBaseForTest();
  const reading = Promise.withResolvers<void>();
  const body = Promise.withResolvers<unknown>();
  const response = new Response(null, { status: 415 });
  response.json = () => { reading.resolve(); return body.promise; };
  t.mock.method(globalThis, 'fetch', async () => response);
  const result = readPrivateStream(new AbortController(), 'session_tui_stream', { keys: ['screen'] }, () => {});
  await reading.promise;
  invalidateBackendBaseUrl();
  body.resolve({});
  assert.equal(await result, undefined);
});

test('browser terminals share a live stream and resume only complete frames', { timeout: 5000 }, async () => {
  type Connection = {
    sessions: unknown;
    signal: AbortSignal;
    controller: ReadableStreamDefaultController<Uint8Array>;
  };
  let next = Promise.withResolvers<Connection>();
  const requests: string[] = [];
  const restore = stubTransport('browser', async (command, args, signal) => {
    requests.push(command);
    if (command === 'terminal_create') return { sessionId: args.workspacePath, shell: 'sh', cwd: args.workspacePath, ptyBackend: 'unix' };
    if (command !== 'terminal_stream') return;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { next.resolve({ sessions: args.sessions, signal: signal!, controller }); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const events: string[] = [];
  const received = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const stop = subscribeWebTerminalEvents({
    onOutput: ({ sessionId, data }) => {
      events.push(sessionId + ':' + atob(data));
      received.resolve();
    },
    onExit: ({ sessionId, exitCode }) => {
      events.push(sessionId + ':exit:' + exitCode);
      if (sessionId === 'active') finished.resolve();
    },
  });
  const encode = (text: string) => new TextEncoder().encode(text);
  const frame = (page: unknown) => 'data: ' + JSON.stringify(page) + '\n\n';
  try {
    await createWebTerminal('idle');
    const first = await next.promise;
    next = Promise.withResolvers<Connection>();
    await createWebTerminal('active');
    const shared = await next.promise;
    assert.ok(first.signal.aborted);
    assert.deepEqual(shared.sessions, [{ sessionId: 'idle', cursor: 0 }, { sessionId: 'active', cursor: 0 }]);
    const start = frame({ sessionId: 'active', chunks: [btoa('ready')], cursor: 1 });
    const end = frame({ sessionId: 'active', chunks: [btoa('bye')], cursor: 2, exited: true, exitCode: 7 });
    shared.controller.enqueue(encode(': keepalive\n\n' + start.slice(0, 12)));
    shared.controller.enqueue(encode(start.slice(12) + end.slice(0, -1)));
    await received.promise;
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.deepEqual(events, ['active:ready']);
    assert.deepEqual(requests, ['terminal_create', 'terminal_stream', 'terminal_create', 'terminal_stream']);
    next = Promise.withResolvers<Connection>();
    shared.controller.close();
    const resumed = await next.promise;
    assert.deepEqual(resumed.sessions, [{ sessionId: 'idle', cursor: 0 }, { sessionId: 'active', cursor: 1 }]);
    resumed.controller.enqueue(encode(frame({ sessionId: 'idle', missing: true }) + end));
    await finished.promise;
    assert.deepEqual(events, [
      'active:ready', 'idle:\r\n[Terminal session is no longer available]\r\n', 'idle:exit:null',
      'active:bye', 'active:exit:7',
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(resumed.signal.aborted, 'last exit closes the shared stream');
  } finally {
    stop();
    await Promise.all(['idle', 'active'].map(killWebTerminal));
    restore();
  }
});

for (const mode of ['desktop', 'browser'] as const) {
  test(`${mode} terminal resizes finish in order without blocking another session`, async () => {
    const firstStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sizes: number[] = [];
    const restore = stubTransport(mode, async (command, args) => {
      assert.equal(command, 'terminal_resize');
      if (args.sessionId !== 'resize-main') return;
      if (args.cols === 80) { firstStarted.resolve(); await release.promise; }
      sizes.push(Number(args.cols));
    });
    try {
      const first = resizeDesktopTerminal('resize-main', 80, 24);
      await firstStarted.promise;
      const intermediate = resizeDesktopTerminal('resize-main', 100, 30);
      const last = resizeDesktopTerminal('resize-main', 120, 40);
      assert.equal(intermediate, last);
      await resizeDesktopTerminal('resize-other', 90, 30);
      release.resolve();
      await Promise.all([first, last]);
      assert.deepEqual(sizes, [80, 120], 'the PTY must finish at the most recent requested size');
    } finally { release.resolve(); restore(); }
  });

  test(`${mode} terminal pastes preserve Unicode, input order and the backend byte limit`, async () => {
    const firstStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const paste = 'a'.repeat(8191) + '😀' + '汉'.repeat(10_000) + 'b'.repeat(16_000) + '🚀';
    const chunks: string[] = [];
    let firstWrite = true;
    const restore = stubTransport(mode, async (command, args) => {
      assert.equal(command, 'terminal_write');
      if (args.sessionId !== 'paste-main') return;
      if (firstWrite) { firstWrite = false; firstStarted.resolve(); await release.promise; }
      chunks.push(String(args.data));
    });
    try {
      const first = writeDesktopTerminal('paste-main', paste);
      await firstStarted.promise;
      const last = writeDesktopTerminal('paste-main', '\r');
      await writeDesktopTerminal('paste-other', 'independent');
      release.resolve();
      await Promise.all([first, last]);
      assert.ok(chunks.length > 1);
      assert.ok(chunks.every(chunk => chunk.isWellFormed() && Buffer.byteLength(chunk, 'utf8') <= 64 * 1024));
      assert.equal(chunks.join(''), paste + '\r');
    } finally { release.resolve(); restore(); }
  });

  test(`${mode} terminal resize failures do not block queued or later sizes`, async () => {
    const attempted: number[] = [];
    const restore = stubTransport(mode, async (command, args) => {
      assert.equal(command, 'terminal_resize');
      attempted.push(Number(args.cols));
      if (args.cols === 80) throw new Error('resize rejected');
    });
    try {
      const failed = assert.rejects(resizeDesktopTerminal('resize-retry', 80, 24));
      const queued = resizeDesktopTerminal('resize-retry', 120, 40);
      await Promise.all([failed, queued]);
      await resizeDesktopTerminal('resize-retry', 90, 30);
      assert.deepEqual(attempted, [80, 120, 90]);
    } finally { restore(); }
  });
}
