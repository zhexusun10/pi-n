import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { Session as BaseSession } from './session.mjs';
import { turnError } from './result.mjs';
import { replay } from './content.mjs';
import { enabledSettings } from './runtime.mjs';

const invalid = message => RequestError.invalidParams(undefined, message);

// V2 replays replace entities, rather than appending a second copy to a
// client's existing transcript. Thoughts and text have separate ID spaces.
function* history(cwd, transcript) {
  const messages = new Map();
  const updates = [];
  for (const update of replay(cwd, transcript.messages, true)) {
    if (!update.messageId) { updates.push(update); continue; }
    const sessionUpdate = update.sessionUpdate.replace(/_chunk$/, '');
    const key = `${sessionUpdate}:${update.messageId}`;
    if (!messages.has(key)) {
      const message = { sessionUpdate, messageId: update.messageId, content: [] };
      messages.set(key, message);
      updates.push(message);
    }
    messages.get(key).content.push(update.content);
  }
  yield* updates;
}

export class Session extends BaseSession {
  queue = new Map();
  inserted = new Set();
  state = { state: 'idle' };
  approvals = 0;

  config() {
    return super.config().map(({ id: configId, ...option }) => ({ configId, ...option }));
  }

  commands(commands) {
    return super.commands(commands).map(command => ({ type: 'command', ...command }));
  }

  configure(option, initial = false) {
    if (this.active || (this.syncing && !initial) || option.type !== 'id') throw invalid('Expected an idle session and a select option');
    const mode = this.mode;
    const result = super.configure(option, initial);
    // Mode changes select a different transcript even without a new prompt.
    if (mode !== this.mode) void this.clearCursor().catch(() => this.cancel());
    return result;
  }

  selection() {
    return { configOptions: this.config(), availableCommands: this.availableCommands };
  }

  async open(transcript, params) {
    await this.setup(transcript);
    return this.defaults(params);
  }

  defaults(params) {
    for (const option of params.configOptions ?? []) {
      // Initial values are preferences. Ignore unavailable models/levels, but
      // never silently accept a bad explicit session/set_config_option.
      if (option.type === 'id' && this.config().find(o => o.configId === option.configId)?.options.some(o => o.value === option.value)) {
        this.configure(option, true);
      }
    }
    this.availableCommands = this.commands(this.mode === 'compile' ? [] : this.directCommands);
    return this.selection();
  }

  remember(transcript) {
    for (const messageId of transcript.userMessageIds) {
      if (messageId.startsWith('key-')) this.inserted.add(messageId);
    }
  }

  async resume(params, restored) {
    const changed = !isDeepStrictEqual(params.mcpServers, this.options.mcpServers);
    if (this.syncing || (this.active && (params.replayFrom || changed || params.configOptions?.length))) {
      throw invalid('Cannot reload a busy session');
    }
    this.syncing = true;
    try {
      if (changed) {
        await this.release();
        this.options.mcpServers = params.mcpServers;
      }
      if (!restored && params.configOptions?.length) this.defaults(params);
      if (restored || params.replayFrom) {
        const { readAcpTranscript } = await import('../pi-transcript-compat.ts');
        const { file, plannerFile } = this.options;
        const load = path => path && (path === restored?.file ? restored : readAcpTranscript(path, this.id, this.cwd));
        // Both contexts belong to the same ACP session for retry purposes,
        // but only the selected mode's transcript may be replayed.
        const direct = (restored || this.mode === 'direct') && load(file);
        const planner = (restored || this.mode === 'compile') && load(plannerFile);
        if (direct) this.remember(direct);
        if (planner) this.remember(planner);
        if (params.replayFrom) {
          const transcript = this.mode === 'compile' ? planner : direct;
          if (transcript) for (const update of history(this.cwd, transcript)) await this.update(update);
          await this.endCursor();
          await this.update({ sessionUpdate: 'replay_complete' });
        }
      }
      await this.report(this.state);
      return this.selection();
    } finally {
      this.syncing = false;
      this.startNext();
    }
  }

  dialog(event, rpc) {
    if (event.method !== 'input' || event.title !== 'pi-n:acp:message-id') return super.dialog(event, rpc);
    // The worker records the opaque ID with the message, not the retry key.
    // A command can inject further user messages; only the first is the prompt.
    const user = event.placeholder === 'user';
    const value = (user ? this.turn?.userMessageId : this.turn?.messageId) ?? randomUUID();
    if (user && this.turn) this.turn.userMessageId = undefined;
    rpc.send({ type: 'extension_ui_response', id: event.id, value });
  }

  async update(update) {
    // close() waits for the foreground work's terminal updates, including idle.
    if (this.closed && !this.active) return;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      // V2 uses upserts for the entire lifecycle, including the first frame.
      update = { ...update, sessionUpdate: 'tool_call_update' };
      if (update.status === 'failed' && this.turn?.cancellation.signal.aborted) update.status = 'cancelled';
      if (update.content) update.content = update.content.map(item => item.type === 'diff'
        ? { type: 'diff', changes: [{ operation: 'add', fileType: 'text', path: item.path }] } : item);
      this.anchor = { type: 'tool_call', toolCallId: update.toolCallId, position: 'after' };
    } else if (update.sessionUpdate.endsWith('_chunk') || update.messageId) {
      const messageId = update.messageId ?? randomUUID();
      update = { ...update, messageId };
      this.anchor = { type: update.sessionUpdate.replace(/_chunk$/, ''), messageId, position: 'after' };
    }
    await super.update(update);
  }

  async clearCursor() {
    const cursorId = this.cursorId;
    this.cursorId = this.anchor = undefined;
    if (cursorId) await this.update({ sessionUpdate: 'cursor_update', cursorId, capabilities: null });
  }

  async endCursor() {
    // T3 0.1.16 identifies itself as 0.0.0. It can fork the whole thread
    // but renders the draft cursor event as an unsupported tool in every turn.
    const peer = (await this.client.initialized).request.info;
    if (peer.name === 't3-code' && peer.version === '0.0.0') return;
    if (this.mode !== 'direct' || !this.anchor || !this.options.file) return;
    this.cursorId ??= randomUUID();
    await this.update({ sessionUpdate: 'cursor_update', cursorId: this.cursorId,
      capabilities: { fork: {} }, anchor: this.anchor });
  }

  report(state) {
    this.state = state;
    return this.update({ sessionUpdate: 'state_update', ...state });
  }

  async permission(call, signal) {
    // Automatic decisions don't block on user action. Avoid flashing an
    // extra action card over the tool for every auto-approved command.
    if (++this.approvals === 1) this.waiting = setTimeout(() => {
      if (!signal.aborted) void this.report({ state: 'requires_action' }).catch(() => this.cancel());
    }, 250);
    try {
      return await super.permission(call, signal);
    } finally {
      if (--this.approvals === 0) {
        clearTimeout(this.waiting);
        if (!signal.aborted && this.state.state === 'requires_action') await this.report({ state: 'running' });
      }
    }
  }

  submit({ prompt, idempotencyKey }, signal) {
    enabledSettings();
    if (this.closed || !this.availableCommands) throw invalid('Session is not ready');
    // Scope the digest to the session: a fork copies the transcript but not
    // its retry keys. A held retry shares the original pending receipt.
    const messageId = idempotencyKey == null ? randomUUID() : 'key-' + createHash('sha256')
      .update(JSON.stringify([this.id, idempotencyKey])).digest('base64url');
    if (this.inserted.has(messageId)) return { messageId };
    let held = this.queue.get(messageId);
    if (!held) {
      held = { prompt, input: this.prepare(prompt), receipt: Promise.withResolvers() };
      this.queue.set(messageId, held);
    }
    // Cancelling any pending retry withdraws the one shared submission.
    const withdraw = () => this.withdraw(messageId);
    if (signal.aborted) withdraw();
    else signal.addEventListener('abort', withdraw, { once: true });
    this.startNext();
    return held.receipt.promise.finally(() => signal.removeEventListener('abort', withdraw));
  }

  withdraw(messageId) {
    const held = this.queue.get(messageId);
    if (!held) return;
    this.queue.delete(messageId);
    held.receipt.reject(RequestError.requestCancelled());
  }

  startNext() {
    if (this.active || this.syncing || this.closed || !this.queue.size) return;
    this.active = this.drain().catch(() => {
      // A failed state notification means we can no longer deliver results.
      this.cancel();
    }).finally(() => {
      this.active = undefined;
      this.startNext();
    });
  }

  // The receipt belongs to insertion, not completion. Hold subsequent prompts
  // outside Pi so cancellation can withdraw them without executing any hooks.
  async drain() {
    while (this.queue.size && !this.closed && !this.syncing) {
      const [messageId, { prompt, input, receipt }] = this.queue.entries().next().value;
      this.queue.delete(messageId);
      if (messageId.startsWith('key-')) this.inserted.add(messageId);
      this.cancelled = false;
      receipt.resolve({ messageId });
      let result;
      try {
        await this.clearCursor();
        await this.report({ state: 'running' });
        await this.update({ sessionUpdate: 'user_message', messageId, content: prompt });
        result = this.cancelled ? { stopReason: 'cancelled' } : await this.run(input, { userMessageId: messageId });
      } catch (error) {
        result = turnError(error);
      }
      if (!this.closed) await this.endCursor();
      if (this.cancelled) result = { stopReason: 'cancelled' };
      await this.report({ state: 'idle', ...result });
    }
  }

  cancel() {
    for (const id of this.queue.keys()) this.withdraw(id);
    this.cancelled = true;
    super.cancel();
  }

  async close() {
    await Promise.all([super.close(), this.active]);
  }
}
