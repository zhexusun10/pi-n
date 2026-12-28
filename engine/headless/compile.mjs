import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { compileResult } from './result.mjs';
import { root } from '../../scripts/pi-baseline.mjs';
import { resolveAgentDir } from '../agent-dir.mjs';
import { cleanEnvironment } from './pi-rpc.mjs';
import { ref } from './catalog.mjs';
import { childClosed, scheduleTermination } from '../process-tree.mjs';

function executable() {
  const name = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';
  // Never run a command from the client's cwd or PATH, and never install or
  // build anything on the client's behalf. Both distributions ship at root.
  for (const dir of [root, join(root, 'backend/target/debug'), join(root, 'backend/target/release')]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  throw new Error('Piⁿ Compile requires the native runtime. Build it with cargo build --manifest-path backend/Cargo.toml --bin pi-n.');
}

// One pipe, one conversation, one accepted turn at a time. Never retry an
// interrupted write: only the native Runtime can decide what was committed.
export class Compiler {
  static async open({ id, adapter, plannerFile, hasRun }) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(id) || !['acp', 'a2a'].includes(adapter)) throw new Error('Invalid Compile session');
    const data = join(resolveAgentDir(), adapter + '-compile', id);
    if ((plannerFile || hasRun) && !existsSync(join(data, 'events.sqlite'))) {
      throw new Error('Missing Piⁿ Compile history; start a new thread instead of replaying a graph.');
    }
    mkdirSync(data, { recursive: true, mode: 0o700 });
    // Runtime::open owns the data directory via its native OS lock. A
    // second PID marker owned by the adapter cannot prove child liveness.
    return new Compiler(data);
  }

  constructor(data) {
    const env = cleanEnvironment();
    for (const name of Object.keys(env)) {
      if (/^(?:(PLANNER|NODE_AGENT|MERGER)_(MODEL|THINKING)|PLANNER_SYSTEM_PROMPT)$/i.test(name)) delete env[name];
    }
    const child = this.child = spawn(executable(), ['--acp-compile'], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...env, PWD: root, PI_N_INSTALLATION_ROOT: root, PI_N_TRUSTED_NODE: process.execPath, PI_N_DATA_DIR: data },
    });
    this.closed = childClosed(child).then(() => {
      this.error ??= new Error('Piⁿ Compile runtime exited');
    });
    child.once('error', error => { this.error = error; });
    child.stdin.on('error', error => { this.error = error; void this.close(); });
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  }

  close() {
    return this.closing ??= scheduleTermination(this.child, this.closed, { graceMs: 12000, hardMs: 17000 });
  }

  async run(session, input, turn) {
    const { cwd, model, thinking, trusted: trustProject, options: { adapter, mcpServers } } = session;
    const config = { repository: cwd, model: ref(model), thinkingLevel: thinking,
      isolatedWorkspacesEnabled: process.env.PI_N_ISOLATED_WORKSPACES_ENABLED === 'true' };
    const signal = turn.cancellation.signal;
    const stop = () => { void this.close(); };
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    let started = false, usage;
    try {
      this.child.stdin.write(JSON.stringify({ adapter, goal: input.message, images: input.images, config,
        trustProject, mcpServers, control: input.control }) + '\n');
      for (;;) {
        const { value, done } = await this.lines.next();
        signal.throwIfAborted();
        if (done) throw this.error ?? new Error('Piⁿ Compile runtime exited before completion');
        const event = JSON.parse(value);
        if (['error', 'complete', 'stopped'].includes(event.type)) {
          const stopReason = compileResult(event);
          if (stopReason !== 'end_turn') await this.close();
          else if (!started) throw new Error('Missing Compile start');
          return { stopReason, usage };
        }
        if (event.type === 'usage') {
          if (!started) continue; // admission failed; no new session usage
          const { tokens, cost, context } = event;
          usage = await session.reportUsage({ tokens: { ...tokens, total: tokens.totalTokens ||
            tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite }, context, cost });
          continue;
        }
        if (event.type === 'started' && !started) started = true;
        else if (!started || event.type === 'started') throw new Error('Unexpected Compile frame');
        await session.onCompile(event, input, turn);
      }
    } catch (error) {
      await this.close();
      throw error;
    } finally { signal.removeEventListener('abort', stop); }
  }
}
