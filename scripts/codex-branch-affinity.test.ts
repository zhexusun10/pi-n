import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { CodexBranchAffinity } from '../engine/codex-branch-affinity.ts';
import { withCodemodeFreeform } from '../engine/codemode-freeform.ts';
import { createPiNModelRuntime } from '../engine/pi-provider-compat.ts';
import { closeOpenAICodexWebSocketSessions } from '../pi/packages/ai/src/api/openai-codex-responses.ts';
import { InMemoryCredentialStore } from '../pi/packages/ai/src/index.ts';

const done = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } };
const token = 'a.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64') + '.b';

async function fixture(t: TestContext) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify('openai-codex', async () => ({
    type: 'oauth', access: token, refresh: 'unused', expires: Date.now() + 600_000,
  }));
  const affinity = new CodexBranchAffinity();
  const runtime = await createPiNModelRuntime({
    credentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  }, send => withCodemodeFreeform(affinity.wrap(send)));
  t.after(() => runtime.dispose());
  const model = runtime.getModel('openai-codex', 'gpt-6-luna')!;
  const root = randomUUID(), child = randomUUID(), sibling = randomUUID();
  for (const id of [child, sibling]) {
    const header = { id, piNCodexAffinity: root };
    affinity.bind(header);
  }
  return { runtime, model, root, child, sibling };
}

test('Codex SSE: branch routing changes only session-id, not child identity, custom endpoints or uncached calls', async t => {
  const { runtime, model, root, child } = await fixture(t);
  const seen: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const headers = new Headers(init?.headers);
    const raw = init!.body!;
    const body = JSON.parse(typeof raw === 'string' ? raw : zstdDecompressSync(raw as Uint8Array).toString());
    seen.push([headers.get('session-id'), headers.get('x-client-request-id'), body.prompt_cache_key]);
    return new Response('data: ' + JSON.stringify(done) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const request = (sessionId: string, target = model, cache = true) =>
    runtime.streamSimple(target, { messages: [] }, {
      sessionId, fetch, transport: 'sse', maxRetries: 0, cacheRetention: cache ? 'short' : 'none',
    }).result();
  for (const response of [await request(root), await request(child),
    await request(child, { ...model, baseUrl: 'https://gateway.invalid/v1' }), await request(child, model, false)]) {
    assert.equal(response.stopReason, 'stop', response.errorMessage);
  }
  assert.deepEqual(seen, [[root, root, root], [root, child, child], [child, child, child], [null, null, undefined]]);
});

test('Codex auto: a failed branch handshake keeps affinity on SSE fallback and restores the constructor', async t => {
  const { runtime, model, root, child } = await fixture(t);
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; closeOpenAICodexWebSocketSessions(child); });
  const routes: (string | null)[] = [];
  const failing = class {
    constructor(_url: string, options: { headers: HeadersInit }) {
      routes.push(new Headers(options.headers).get('session-id'));
      throw new Error('handshake failed');
    }
  } as unknown as typeof WebSocket;
  globalThis.WebSocket = failing;
  const result = await runtime.streamSimple(model, { messages: [] }, {
    sessionId: child, transport: 'auto', maxRetries: 0,
    fetch: async (_, init) => {
      routes.push(new Headers(init?.headers).get('session-id'));
      return new Response('data: ' + JSON.stringify(done) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  }).result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.deepEqual(routes, [root, root]);
  assert.equal(globalThis.WebSocket, failing);
});

test('Codex WebSocket: concurrent siblings keep separate sockets, keys and continuations; unrelated calls stay isolated', async t => {
  const { runtime, model, root, child, sibling } = await fixture(t);
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    readyState = 1;
    headers: Headers;
    keys: string[] = [];
    previous: (string | undefined)[] = [];
    constructor(_url: string, options: { headers: HeadersInit }) {
      super();
      this.headers = new Headers(options.headers);
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(data: string) {
      const body = JSON.parse(data);
      this.keys.push(body.prompt_cache_key);
      this.previous.push(body.previous_response_id);
      const response = { ...done.response, id: 'resp_' + this.headers.get('x-client-request-id') };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ ...done, response }),
      })));
    }
    close() { this.readyState = 3; }
  }
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
    for (const id of [root, child, sibling]) closeOpenAICodexWebSocketSessions(id);
  });
  const ctor = Socket as unknown as typeof WebSocket;
  globalThis.WebSocket = ctor;
  const request = (sessionId: string) => runtime.streamSimple(model, { messages: [] }, {
    sessionId, transport: 'websocket-cached', maxRetries: 0, timeoutMs: 2000,
    fetch: async () => { throw new Error('Unexpected SSE fallback'); },
  }).result();
  const pending = [request(child), request(sibling), request(root)];
  const independent = Reflect.construct(globalThis.WebSocket, ['wss://chatgpt.com/backend-api/codex/responses', {
    headers: { 'session-id': child, 'x-client-request-id': child },
  }]) as Socket;
  assert.equal(independent.headers.get('session-id'), child);
  const replies = await Promise.all(pending);
  replies.push(await request(child));
  for (const response of replies) assert.equal(response.stopReason, 'stop', response.errorMessage);
  assert.equal(globalThis.WebSocket, ctor);
  assert.equal(sockets.length, 4);
  for (const id of [root, child, sibling]) {
    const socket = sockets.find(s => s !== independent && s.headers.get('x-client-request-id') === id)!;
    assert.equal(socket.headers.get('session-id'), root);
    assert.deepEqual(socket.keys, id === child ? [child, child] : [id]);
    assert.deepEqual(socket.previous, id === child ? [undefined, 'resp_' + child] : [undefined]);
  }
});
