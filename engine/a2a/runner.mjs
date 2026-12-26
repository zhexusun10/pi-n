import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAgentDir } from '../agent-dir.mjs';
import { compileControl, Session } from '../acp/session.mjs';
import { DirectToolCatalog } from './catalog.mjs';

// Reuse Pi's Direct worker and native Compile lifecycle, not the ACP wire
// protocol. Only local launch options set permissions; the peer has no vote.
class AgentTurn extends Session {
  prepare({ text, control }) {
    // Native Compile already treats slash input as literal. Keep transport
    // labels and ACP skill expansion out of the user's review checklist.
    if (this.mode === 'compile') return { message: text, images: [], control };
    return super.prepare([{ type: 'text', text: `A2A user message:\n${text}` }]);
  }

  settings() {
    return { maxWorkers: 1, idleMinutes: 0, trustProject: false, workerDirectory: this.options.workerDirectory };
  }

  async permission(_call, signal) {
    return !signal.aborted;
  }

  event(event) {
    if (event.type === 'pi_n_a2a_tools') return this.options.catalog.update(event.names);
    super.event(event);
  }

  async update(update) {
    // Never export private reasoning, tool inputs, UI notices or node logs.
    if (update.sessionUpdate === 'agent_message_chunk' && update.messageId === this.turn?.messageId &&
        update.content.type === 'text') this.client(update.content.text);
  }
}

export function createRunner({ cwd, mode, model }) {
  const catalog = mode === 'direct' ? new DirectToolCatalog(cwd, model) : undefined;
  const root = resolveAgentDir();
  const directory = join(root, 'a2a-sessions');
  const plannerDirectory = join(root, 'a2a-planner-sessions');
  const workerDirectory = join(root, 'a2a-runtime');
  const contexts = new Map();

  const run = async ({ contextId, text, singlePart, signal, emit }) => {
    for (const path of [directory, workerDirectory]) mkdirSync(path, { recursive: true, mode: 0o700 });
    // Context IDs are opaque peer input, never local session IDs or paths.
    const previous = contexts.get(contextId);
    const control = mode === 'compile' && singlePart ? compileControl(text) : undefined;
    if (control && !previous) throw new Error('Unknown Compile context');
    const options = previous ?? {
      id: randomUUID(), cwd, directory, plannerDirectory, workerDirectory, mode,
      trusted: false, mcpServers: [], a2a: 'turn', catalog,
    };
    contexts.delete(contextId);
    contexts.set(contextId, options);
    if (contexts.size > 128) contexts.delete(contexts.keys().next().value);
    const session = new AgentTurn(options, emit);
    const close = () => { void session.close()?.catch(() => {}); };
    signal.addEventListener('abort', close, { once: true });
    try {
      await session.open();
      if (model) session.configure({ configId: 'model', value: model });
      signal.throwIfAborted();
      const result = await session.prompt({ text, control }, signal);
      if (result.stopReason !== 'end_turn') throw new Error('Incomplete Piⁿ turn');
    } finally {
      signal.removeEventListener('abort', close);
      await session.close();
    }
  };
  return { catalog, run };
}
