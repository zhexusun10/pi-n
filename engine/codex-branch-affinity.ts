import { AsyncLocalStorage } from 'node:async_hooks';
import { SESSION } from './contracts/execution.generated.ts';
import type { ModelStream } from './pi-provider-compat.ts';

type Route = { child: string; root: string };
const endpoint = 'chatgpt.com/backend-api/codex/responses';

// Pi sets both headers *after* applying caller headers. Edit only the final
// session-id on the official transport. Pi's connection pool, continuation,
// client request ID and prompt_cache_key must all retain the child's ID.
function routedHeaders(input: HeadersInit | undefined, { child, root }: Route) {
  const headers = new Headers(input);
  if (headers.get('session-id') !== child || headers.get('x-client-request-id') !== child) return;
  headers.set('session-id', root);
  return headers;
}

// Pi accepts a per-request fetch, but resolves WebSocket from globalThis at
// connect time. Scope the constructor adapter to in-flight branch streams,
// including reconnects, and leave other async callers and URLs untouched.
const connecting = new AsyncLocalStorage<Route>();
let sockets: { original: typeof WebSocket; adapter: typeof WebSocket; users: number } | undefined;

function acquireSocketAdapter() {
  if (!sockets) {
    const original = globalThis.WebSocket;
    const adapter = new Proxy(original, {
      construct(target, args, newTarget) {
        const route = connecting.getStore();
        if (route && args[0] === 'wss://' + endpoint && args[1]?.headers) {
          const headers = routedHeaders(args[1].headers, route);
          if (headers) args[1] = { ...args[1], headers: Object.fromEntries(headers) };
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    // A locked-down host can still send a normal request without affinity.
    if (!Reflect.set(globalThis, 'WebSocket', adapter)) return () => {};
    sockets = { original, adapter, users: 0 };
  }
  const active = sockets;
  active.users++;
  return () => {
    if (--active.users) return;
    if (globalThis.WebSocket === active.adapter) Reflect.set(globalThis, 'WebSocket', active.original);
    sockets = undefined;
  };
}

// Owned by one CLI services instance. A session switch must not retarget a
// previous session's outstanding requests or its cache warmer.
export class CodexBranchAffinity {
  private readonly roots = new Map<string, string>();

  bind(header: { id: string } | null) {
    if (!header) return;
    const field = SESSION.codexAffinity;
    const root = field in header ? header[field] : undefined;
    if (typeof root === 'string') this.roots.set(header.id, root);
    else this.roots.delete(header.id);
  }

  wrap(send: ModelStream): ModelStream {
    return (model, context, options) => {
      const child = options?.sessionId;
      const root = child && this.roots.get(child);
      if (!root || !child || options.cacheRetention === 'none' ||
          model.provider !== 'openai-codex' || model.api !== 'openai-codex-responses') {
        return send(model, context, options);
      }
      const route = { child, root };
      const fetch: typeof globalThis.fetch = (url, init) => {
        const headers = url === 'https://' + endpoint && routedHeaders(init?.headers, route);
        return (options.fetch ?? globalThis.fetch)(url, headers ? { ...init, headers } : init);
      };
      const start = () => send(model, context, { ...options, fetch });
      if (options.transport === 'sse' || typeof globalThis.WebSocket !== 'function') return start();

      const release = acquireSocketAdapter();
      try {
        const stream = connecting.run(route, start);
        void stream.result().then(release, release);
        return stream;
      } catch (error) {
        release();
        throw error;
      }
    };
  }
}
