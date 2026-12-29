import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAgentDir } from '../agent-dir.mjs';
import { ExecutionSession, compileControl } from '../headless/session.mjs';
import { ExecutionTurn } from '../headless/turn.mjs';
import { claimWriter } from '../headless/lease.mjs';
import { ref } from '../headless/catalog.mjs';
import { pathKey, workerCwd } from '../path-identity.mjs';
import { turnError } from '../headless/result.mjs';
import { DirectToolCatalog } from './catalog.mjs';

class WorkspaceBusy extends Error {}

// Local launch grants execution. The peer can neither authorize tools nor
// receive the private worker stream (thoughts, arguments, tool bodies, IDs).
class PeerSession extends ExecutionSession {
  settings() { return { idleMinutes: 0, trustProject: false }; }

  // A listener's FIFO serializes its tasks.
  claimCapacity() {
    return claimWriter(this.options.workerDirectory, pathKey(this.cwd),
      () => new WorkspaceBusy());
  }

  newTurn() { return new ExecutionTurn(); }
  authorizeCompile() { return true; }

  dialog(event, rpc) {
    const allowed = event.method === 'confirm' && event.title === 'pi-n:acp:permission' &&
      this.turn && !this.turn.cancellation.signal.aborted;
    rpc.send({ type: 'extension_ui_response', id: event.id, ...(allowed ? { confirmed: true } : { cancelled: true }) });
  }

  reportUsage({ tokens, cost }) {
    return { input: tokens.input, output: tokens.output, total: tokens.total, costUsd: cost };
  }

  onDirect(event, turn) {
    if (event.type === 'pi_n_a2a_tools') return this.options.catalog.update(event.names);
    turn.observe(event);
    this.observeReply(event);
  }

  onCompile(event) {
    if (event.type === 'started') {
      this.options.initialized();
      this.options.progress('Planning', { phase: 'planning' });
    } else if (event.type === 'progress') {
      const completed = event.nodes.filter(node => node.status === 'completed').length;
      const total = event.nodes.length;
      this.options.progress('Compile · ' + event.phase + ' · ' + completed + '/' + total,
        { phase: event.phase, completed, total });
    } else this.observeReply(event);
  }

  observeReply({ type, message }) {
    if (type !== 'message_end' || message.role !== 'assistant' || ['error', 'aborted'].includes(message.stopReason)) return;
    const text = message.content.filter(part => part?.type === 'text').map(part => part.text).join('');
    if (!text.trim()) return;
    // A stop can be followed by another Planner review or a background
    // wake. Only commit the last complete reply after native settlement.
    if (this.answer && !this.reported) {
      this.options.progress(this.answer);
      this.reported = true;
    }
    if (message.stopReason === 'stop' && !message.content.some(part => part?.type === 'toolCall')) {
      this.answer = text;
      this.reported = false;
    } else {
      // Tool narration cannot supersede a delivered answer if the review
      // is interrupted. Only the Runtime decides whether work was delivered.
      this.options.progress(text);
    }
  }
}

export function createRunner({ cwd: listenerCwd, mode, model }) {
  // Match Pi's Direct transcript without changing the listener's task-store key.
  const cwd = mode === 'direct' ? workerCwd(listenerCwd) : listenerCwd;
  const catalog = mode === 'direct' ? new DirectToolCatalog(cwd, model) : undefined;
  const root = resolveAgentDir();
  const directory = join(root, 'a2a-sessions');
  const workerDirectory = join(root, 'a2a-runtime');
  const run = async ({ contextId, text, singlePart, signal, emit, progress, store }) => {
    for (const path of [directory, workerDirectory]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const control = mode === 'compile' && singlePart ? compileControl(text) : undefined;
    const { id, initialized } = store.session(contextId, control);
    let file;
    if (mode === 'direct') {
      const { findAcpTranscript } = await import('../pi-transcript-compat.ts');
      file = findAcpTranscript(cwd, id, directory);
      if (!file && initialized) throw new Error('Missing Direct history');
    }
    const session = new PeerSession({ id, cwd, directory, file, workerDirectory, mode, hasRun: initialized,
      initialized: () => store.initialized(contextId), progress, adapter: 'a2a',
      trusted: false, mcpServers: [], a2a: 'turn', catalog });
    const close = () => { void session.close()?.catch(() => {}); };
    signal.addEventListener('abort', close, { once: true });
    try {
      const { models } = await session.setup();
      if (model) {
        const selected = models.find(item => ref(item) === model);
        if (!selected) throw new Error('Unknown model');
        session.select(selected, selected.preferred ?? session.thinking);
      }
      signal.throwIfAborted();
      const result = await session.run({ message: text, images: [], control }, { signal });
      if (result.stopReason === 'end_turn' && session.answer) emit(session.answer);
      return result;
    } catch (error) {
      if (error instanceof WorkspaceBusy) return { stopReason: 'busy' };
      return turnError(error);
    } finally {
      signal.removeEventListener('abort', close);
      await session.close();
      if (session.options.file) store.initialized(contextId);
    }
  };
  return { catalog, run };
}
