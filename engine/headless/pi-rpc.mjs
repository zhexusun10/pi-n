import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { childClosed, scheduleTermination } from '../process-tree.mjs';

const entry = fileURLToPath(new URL('../entrypoint.mjs', import.meta.url));

export function cleanEnvironment() {
  const env = { ...process.env };
  // Do not accidentally inherit the enclosing Pi^n task, Git checkout or a
  // different T3 thread's MCP bearer. Client MCP servers get their own env.
  const shared = new Set(['PI_N_GLOBAL_PI_AGENT_DIR', 'PI_N_ISOLATED_PI_MODELS', 'PI_N_UPSTREAM_PI_MODELS', 'PI_N_TRUSTED_GIT']);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if ((name.startsWith('PI_N_') && !shared.has(name)) || name.startsWith('T3_ACP_MCP_') ||
        /^PI_(SESSION_ID|SESSION_FILE|MODEL|PROVIDER|THINKING|REASONING_LEVEL)$/.test(name) ||
        /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/.test(name)) delete env[key];
  }
  return env;
}

function workerEnvironment(cwd) {
  return { ...cleanEnvironment(), PWD: cwd, PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source',
    PI_N_ORIGINAL_ROOT: cwd, PI_N_WORKSPACE_ROOT: cwd, PI_N_SOURCE_ALIAS: cwd };
}

// On Windows, V8's delayed Wasm cache task (also used by fetch) can wake
// the event loop after Node closes its async handle. Use threshold-only
// caching, as in Node 22, until nodejs/node#61999 (24.20 and 26.7).
function workerNodeArgs() {
  if (process.platform !== 'win32') return [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  const affected = major === 23 || (major === 24 && minor < 20) ||
    major === 25 || (major === 26 && minor < 7);
  return affected ? ['--wasm-caching-timeout-ms=0'] : [];
}

export class PiRpc {
  pending = new Map();
  sequence = 0;

  constructor({ cwd, directory, file, id, trusted, mcpServers, v2, a2a, model }, onEvent, onExit) {
    const session = a2a === 'catalog'
      ? ['--no-session', ...(model ? ['--model', model] : [])]
      : ['--session-dir', directory, ...(file ? ['--session', file] : ['--session-id', id])];
    const child = this.child = spawn(process.execPath, [...workerNodeArgs(), entry, '--pi-n-acp-worker', '--mode', 'rpc',
      ...session, trusted ? '--approve' : '--no-approve', '--no-themes'], {
      cwd, env: workerEnvironment(cwd), stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const fail = error => {
      if (this.error) return;
      this.error = error;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      onExit(error);
      child.stdin.end();
    };
    this.closed = childClosed(child).then(() => {
      fail(new Error(`Piⁿ Direct worker exited (${child.signalCode ?? child.exitCode}). Check the provider logs.`));
    });
    child.on('error', fail);
    child.stdin.on('error', fail);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', line => {
      if (this.error) return;
      try {
        const event = JSON.parse(line);
        if (event.type !== 'response') return onEvent(event);
        const request = this.pending.get(event.id);
        if (!request) return;
        this.pending.delete(event.id);
        if (event.success) request.resolve(event.data);
        else request.reject(new Error(event.error || `Pi ${event.command} failed`));
      } catch (error) { fail(error); }
    });
    this.send({ mcpServers, v2, a2a });
  }

  send(frame) {
    if (!this.child.stdin.writableEnded) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  request(type, fields = {}) {
    if (this.error || this.child.stdin.writableEnded) return Promise.reject(this.error ?? new Error('Piⁿ session closed'));
    const id = String(++this.sequence);
    const request = Promise.withResolvers();
    this.pending.set(id, request);
    this.send({ id, type, ...fields });
    return request.promise;
  }

  async close() {
    // Pi disposes extensions, MCP processes and running shells on EOF. Reap
    // the whole tree if it lingers so inherited pipes cannot stall `close`.
    await scheduleTermination(this.child, this.closed, { graceMs: 4000, hardMs: 9000 });
  }
}
