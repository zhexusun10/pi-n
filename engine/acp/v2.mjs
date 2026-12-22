import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { Session as BaseSession } from './session.mjs';
import { replay } from './content.mjs';
import { enabledSettings } from './runtime.mjs';

const invalid = message => RequestError.invalidParams(undefined, message);

// V2 replays replace entities, rather than appending a second copy to a
// client's existing transcript. Thoughts and text have separate ID spaces.
function* history(cwd, manager) {
  const messages = new Map();
  const updates = [];
  for (const update of replay(cwd, { entries: manager.getEntries(), leafId: manager.getLeafId() })) {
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
  queue = [];
  submissions = new Map();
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
    return super.configure(option, initial);
  }

  selection() {
    return { configOptions: this.config(), availableCommands: this.availableCommands };
  }

  async open(manager, params) {
    await this.setup(manager);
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

  remember(manager) {
    for (const entry of manager.getEntries()) {
      const messageId = entry.message?.piNAcpMessageId;
      if (entry.message?.role === 'user' && messageId?.startsWith('key-')) {
        this.submissions.set(messageId, Promise.resolve({ messageId }));
      }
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
        const { getHostSessionManager } = await import('../pi-history-compat.ts');
        const SessionManager = await getHostSessionManager();
        const { file, directory, plannerFile, plannerDirectory } = this.options;
        const load = (path, dir) => path && (path === restored?.getSessionFile() ? restored : SessionManager.open(path, dir));
        // Both contexts belong to the same ACP session for retry purposes,
        // but only the selected mode's transcript may be replayed.
        const direct = (restored || this.mode === 'direct') && load(file, directory);
        const planner = (restored || this.mode === 'compile') && load(plannerFile, plannerDirectory);
        if (direct) this.remember(direct);
        if (planner) this.remember(planner);
        if (params.replayFrom) {
          const manager = this.mode === 'compile' ? planner : direct;
          if (manager) for (const update of history(this.cwd, manager)) await this.update(update);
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
    if (this.closed) return;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      // V2 uses upserts for the entire lifecycle, including the first frame.
      update = { ...update, sessionUpdate: 'tool_call_update' };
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

  submit({ prompt, idempotencyKey }) {
    enabledSettings();
    if (this.closed || !this.availableCommands) throw invalid('Session is not ready');
    // Scope the digest to the session: a fork copies the transcript but not
    // its retry keys. A held retry shares the original pending receipt.
    const messageId = idempotencyKey == null ? randomUUID() : 'key-' + createHash('sha256')
      .update(JSON.stringify([this.id, idempotencyKey])).digest('base64url');
    if (this.submissions.has(messageId)) return this.submissions.get(messageId);
    const input = this.prepare(prompt);
    const receipt = Promise.withResolvers();
    if (idempotencyKey != null) this.submissions.set(messageId, receipt.promise);
    this.queue.push({ messageId, prompt, input, receipt });
    this.startNext();
    return receipt.promise;
  }

  startNext() {
    if (this.active || this.syncing || this.closed || !this.queue.length) return;
    void this.drain().catch(() => {
      // A failed state notification means we can no longer deliver results.
      this.active = false;
      this.cancel();
    });
  }

  // The receipt belongs to insertion, not completion. Hold subsequent prompts
  // outside Pi so cancellation can withdraw them without executing any hooks.
  async drain() {
    while (this.queue.length && !this.closed && !this.syncing) {
      const { messageId, prompt, input, receipt } = this.queue.shift();
      this.active = true;
      this.cancelled = false;
      receipt.resolve({ messageId });
      let result;
      try {
        if (this.cursorId) {
          await this.update({ sessionUpdate: 'cursor_update', cursorId: this.cursorId, capabilities: null });
          this.cursorId = undefined;
        }
        await this.report({ state: 'running' });
        await this.update({ sessionUpdate: 'user_message', messageId, content: prompt });
        result = this.cancelled ? { stopReason: 'cancelled' } : await this.run(prompt, input, { userMessageId: messageId });
      } catch (error) {
        const code = error instanceof RequestError ? error.code : -32603;
        result = { stopReason: 'error', error: { code, message: error.message } };
      }
      await this.endCursor();
      await this.report({ state: 'idle', ...result });
      this.active = false;
    }
  }

  cancel() {
    for (const { messageId, receipt } of this.queue.splice(0)) {
      this.submissions.delete(messageId);
      receipt.reject(RequestError.requestCancelled());
    }
    this.cancelled = true;
    super.cancel();
  }
}
