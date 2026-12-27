import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { commandOwners, discover, key, previewCommands, workerSelection } from './catalog.mjs';
import { PiRpc } from './pi-rpc.mjs';
import { directResult } from './result.mjs';
import { promptContent, replay, toolCall, Turn } from './content.mjs';
import { claimWorker, enabledSettings } from './runtime.mjs';

const invalid = message => RequestError.invalidParams(undefined, message);
const modes = [
  { id: 'direct', name: 'Direct', description: 'One Pi agent with client tool permissions.' },
  { id: 'compile', name: 'Compile', description: 'Chat with Planner. Piⁿ automatically approves and executes compiled graphs.' },
];
const permissions = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
];

// Both adapters check the original message parts before flattening attachments.
export function compileControl(text) {
  const command = text.trim();
  return command === '/retry-publication' ? command : undefined;
}

export class Session {
  skills = new Set();

  constructor(options, client) {
    this.options = options;
    this.id = options.id;
    this.cwd = options.cwd;
    this.mode = options.mode;
    this.client = client;
  }

  // A different transport can reuse the turn lifecycle without enabling ACP
  // or inheriting ACP's project trust, idle pool or tool permissions.
  settings() {
    return enabledSettings();
  }

  update(update) {
    return this.client.notify('session/update', { sessionId: this.id, update });
  }

  event(event) {
    if (event.type === 'extension_ui_request') {
      if (event.method === 'setStatus' && event.statusKey === 'pi-n:acp:policy') this.policyReady = event.statusText === 'ready';
      if (event.method === 'setStatus' && event.statusKey === 'pi-n:acp:rss') this.workerRss = Number(event.statusText);
      if (['confirm', 'select', 'input', 'editor'].includes(event.method)) void this.dialog(event, this.rpc);
    }
    const turn = this.turn;
    if (!turn) return;
    // Don't start the clock for worker startup, local commands or later model
    // requests. T3 keeps notices in the timeline, so report a past interval.
    if (event.type === 'turn_start' && this.options.notices && !turn.last && !turn.waitNotice) {
      turn.waitNotice = setTimeout(() => {
        if (turn.cancellation.signal.aborted) return;
        void this.update({ sessionUpdate: 'notice', severity: 'info',
          title: 'Piⁿ · No text or tool calls from the model in the first 10 seconds.' }).catch(() => this.cancel());
      }, 10000);
    }
    for (const update of turn.updates(this.cwd, event)) {
      if (turn.waitNotice) {
        clearTimeout(turn.waitNotice);
        turn.waitNotice = undefined;
      }
      void this.update(update).catch(() => this.cancel());
    }
  }

  async permission(call, signal) {
    const subject = this.options.v2 ? { title: call.title, subject: { type: 'tool_call', toolCall: call } } : { toolCall: call };
    const { outcome } = await this.client.request('session/request_permission', {
      sessionId: this.id, options: permissions, ...subject,
    }, { cancellationSignal: signal, stopWaitingOnCancel: true });
    return !signal.aborted && outcome.outcome === 'selected' && outcome.optionId === 'allow';
  }

  async dialog(event, rpc) {
    let confirmed = false;
    const signal = this.turn?.cancellation.signal;
    // Only the private pre-execution confirmation is an ACP approval. Never
    // auto-accept arbitrary extension dialogs or request credentials in chat.
    if (event.title === 'pi-n:acp:permission' && signal && !signal.aborted) {
      try {
        const { toolCallId, toolName, input } = JSON.parse(event.message);
        confirmed = await this.permission(toolCall(this.cwd, toolCallId, toolName, input), signal);
      } catch { /* Refusal, cancellation and transport failure all block the call. */ }
    } else if (this.turn && event.title !== 'pi-n:tool-file-evidence:v1') {
      await this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text',
        text: 'This command requires an interactive Pi dialog. Use Piⁿ to configure it.' } }).catch(() => {});
    }
    rpc.send({ type: 'extension_ui_response', id: event.id, ...(confirmed ? { confirmed } : { cancelled: true }) });
  }

  commands(commands) {
    this.skills.clear();
    const available = new Map();
    for (let { name, description, source } of commands) {
      // Pi can discover templates with spaces or names already taken by
      // extensions. ACP command names must be unique, single tokens.
      if (!name || /\s/.test(name)) continue;
      if (source === 'prompt' && commandOwners.has(name)) continue;
      if (source === 'skill' && name.startsWith('skill:')) {
        this.skills.add(name.slice(6));
        name = `$${name.slice(6)}`;
      }
      if (!available.has(name)) available.set(name, { name, description: description || name });
    }
    return [...available.values()];
  }

  async publishCommands(commands) {
    this.availableCommands = this.commands(commands);
    await this.update({ sessionUpdate: 'available_commands_update', availableCommands: this.availableCommands });
  }

  // Opening a picker or replaying a thread is metadata work, not a turn.
  async setup(transcript) {
    const trusted = this.options.trusted || this.settings().trustProject;
    const { models, availableModels, commands, initial, thinking } = await discover(this.cwd, trusted);
    this.models = models;
    this.modelOptions = availableModels.map(({ modelId, name }) => ({ value: modelId, name }));
    this.hasThinking = availableModels.some(model => model._meta.reasoningEfforts);
    const saved = transcript?.model;
    const model = saved && models.get(key({ provider: saved.provider, id: saved.modelId }));
    this.select(model || initial, transcript?.thinkingLevel ?? initial.preferred ?? thinking);
    this.directCommands = commands;
    return availableModels;
  }

  async open(transcript, load) {
    const availableModels = await this.setup(transcript);
    if (load) {
      for (const update of replay(this.cwd, transcript.messages)) await this.update(update);
    }
    await this.publishCommands(this.mode === 'compile' ? [] : this.directCommands);
    return { configOptions: this.config(), modes: { currentModeId: this.mode, availableModes: modes },
      models: { currentModelId: this.model.modelId, availableModels } };
  }

  select(model, level) {
    this.model = model;
    this.thinking = model.levels.includes(level) ? level : model.fallback[level] ?? model.levels[0];
  }

  config() {
    const options = [{ type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: this.model.modelId,
      options: this.modelOptions }];
    if (this.hasThinking) options.push({ type: 'select', id: 'thinking', category: 'thought_level', name: 'Thinking',
      currentValue: this.thinking, options: this.model.levels.map(value => ({ value, name: value })) });
    options.push({ type: 'select', id: 'mode', category: 'mode', name: 'Piⁿ Mode', currentValue: this.mode,
      options: modes.map(({ id: value, name, description }) => ({ value, name, description })) });
    return options;
  }

  configure({ configId, value }, initial = false) {
    if (this.turn || !this.model) throw invalid('Cannot configure a busy session');
    if (configId === 'model') {
      const model = this.models.get(value);
      if (!model) throw invalid('Unknown or disabled Piⁿ model');
      if (model !== this.model) this.select(model, model.preferred ?? this.thinking);
    } else if (configId === 'mode' && modes.some(mode => mode.id === value)) {
      if (this.mode !== value) {
        this.mode = value;
        if (value === 'compile') void this.release()?.catch(() => {});
        if (value === 'direct') this.directCommands = previewCommands(this.directCommands.filter(item => item.source));
        if (!initial) void this.publishCommands(value === 'compile' ? [] : this.directCommands).catch(() => {});
      }
    } else if (configId === 'thinking' && this.hasThinking && this.model.levels.includes(value)) this.thinking = value;
    else throw invalid('Unknown Piⁿ configuration option or value');
    return { configOptions: this.config() };
  }

  async acquire(turn, localCommand) {
    await this.closing;
    const settings = this.settings();
    const trusted = this.options.trusted || settings.trustProject;
    const selection = workerSelection();
    if (this.rpc && (this.rpc.error || this.trusted !== trusted || this.workerSelection !== selection ||
        !this.lease.wake(settings.maxWorkers))) await this.release();
    turn.cancellation.signal.throwIfAborted();
    const starting = !this.rpc;
    if (starting) {
      if (this.options.file && !existsSync(this.options.file)) throw RequestError.sessionNotFound(this.id);
      this.lease = await claimWorker(settings.maxWorkers, settings.workerDirectory);
      this.trusted = trusted;
      this.workerSelection = selection;
      this.policyReady = false;
      if (turn.cancellation.signal.aborted) {
        await this.release();
        turn.cancellation.signal.throwIfAborted();
      }
      const rpc = this.rpc = new PiRpc({ ...this.options, trusted },
        event => { if (this.rpc === rpc) this.event(event); },
        error => { if (this.rpc === rpc) this.turn?.settled.reject(error); });
    }
    // A reused worker may have reloaded its extensions. Pi would send an
    // unknown slash command to the model, so check the live registry first.
    if (starting || localCommand) {
      const { commands } = await this.rpc.request('get_commands');
      await this.publishCommands(commands);
      if (localCommand && !commands.some(command => command.name === localCommand && command.source === 'extension')) {
        throw invalid(`/${localCommand} requires ${commandOwners.get(localCommand).name}. Enable it in Piⁿ Settings → Extensions.`);
      }
    }
    const state = await this.rpc.request('get_state');
    // Pi can keep running after a broken extension. Fail closed without the approval hook.
    if (!this.policyReady || state.sessionId !== this.id) throw new Error('Piⁿ ACP worker identity or policy mismatch');
    this.sessionFile = state.sessionFile;
    if (key(state.model) !== this.model.modelId) {
      await this.rpc.request('set_model', { provider: this.model.provider, modelId: this.model.id });
    }
    if (state.thinkingLevel !== this.thinking || key(state.model) !== this.model.modelId) {
      await this.rpc.request('set_thinking_level', { level: this.thinking });
    }
    return this.rpc;
  }

  async usage() {
    const { contextUsage, cost, tokens } = await this.rpc.request('get_session_stats');
    if (contextUsage?.tokens != null) {
      await this.update({ sessionUpdate: 'usage_update', used: contextUsage.tokens, size: contextUsage.contextWindow,
        ...(cost > 0 ? { cost: { currency: 'USD', amount: cost } } : {}) });
    }
    return { totalTokens: tokens.total, inputTokens: tokens.input, outputTokens: tokens.output,
      cachedReadTokens: tokens.cacheRead, cachedWriteTokens: tokens.cacheWrite };
  }

  async compile(input, turn) {
    await this.closing;
    const signal = turn.cancellation.signal;
    signal.throwIfAborted();
    this.settings();
    // The client grants one turn, not individual node tools. Supervised can
    // decline before Planner starts; graph approval itself belongs to Runtime.
    const allowed = await this.permission({ toolCallId: randomUUID(), kind: 'execute', name: 'compile',
      title: 'Run Piⁿ Compile: Planner and all graph nodes may run commands and change files',
      rawInput: { cwd: this.cwd, autoApprove: true } }, signal);
    if (!allowed) return { stopReason: 'cancelled' };
    const { runCompile } = await import('./compile.mjs');
    signal.throwIfAborted();
    const settings = this.settings();
    const lease = await claimWorker(settings.maxWorkers, settings.workerDirectory);
    if (signal.aborted) {
      lease.release();
      signal.throwIfAborted();
    }
    this.lease = lease;
    this.compileTask = runCompile(this, input, turn, this.options.trusted || settings.trustProject);
    try {
      const stopReason = await this.compileTask;
      return { stopReason: signal.aborted ? 'cancelled' : stopReason };
    } finally { this.compileTask = undefined; }
  }

  prepare(prompt) {
    const input = promptContent(prompt);
    if (input.images.length && !this.model.input?.includes('image')) throw invalid('Select a vision model for images');
    // Capture command identity before queuing, without running policy checks.
    // A resource URI or embedded file can flatten to the same message.
    const control = prompt.length === 1 && prompt[0].type === 'text'
      ? compileControl(prompt[0].text) : undefined;
    // Only ACP interprets Direct commands and skill aliases. Shared turn
    // execution must not infer them from another transport's literal text.
    const slash = /^\/(\S+)/.exec(input.message)?.[1];
    const command = commandOwners.has(slash) ? slash : undefined;
    const skill = /^\/?\$(\S+)/.exec(input.message)?.[1];
    return { ...input, command, skill, control };
  }

  async prompt(prompt, signal) {
    if (this.turn || !this.model) throw invalid('Piⁿ session is not ready or is already running');
    return this.run(this.prepare(prompt), { signal });
  }

  async run({ command, skill, control, ...input }, { signal, userMessageId }) {
    const turn = this.turn = new Turn();
    turn.userMessageId = userMessageId;
    // A child can exit during startup, before the prompt receipt exists.
    turn.settled.promise.catch(() => {});
    const cancel = () => this.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (signal?.aborted) return { stopReason: 'cancelled' };
      if (this.mode === 'compile') {
        // ACP v2 acknowledges insertion before reporting an execution error.
        if (commandOwners.get(command)?.factory === 'timeout') throw invalid(`/${command} is only available in ACP Direct mode.`);
        return await this.compile({ ...input, control }, turn);
      }
      // A disabled bundled command must never fall through to a same-name
      // prompt template or a provider. /bg can also be owned by Code Mode.
      const rpc = await this.acquire(turn, command);
      turn.cancellation.signal.throwIfAborted();
      // Pi separates extension commands from arguments at the first ASCII space.
      if (command) input.message = input.message.replace(/^\/(\S+)\s+/, '/$1 ');
      // Resolve against the live registry after binding package extensions.
      if (skill && this.skills.has(skill)) input.message = input.message.replace(/^\/?\$/, '/skill:');
      // RPC acknowledges preflight, NOT completion. Wait through tools, retries and /goal.
      const receipt = rpc.request('prompt', input).then(({ disposition }) => {
        if (disposition === 'handled') turn.settled.resolve(false);
        else if (turn.cancellation.signal.aborted) rpc.send({ type: 'abort' });
        return disposition;
      });
      const [disposition, aborted] = await Promise.all([receipt, turn.settled.promise]);
      const stopReason = directResult(turn, disposition, aborted);
      if (stopReason === 'cancelled') return { stopReason };
      const usage = await this.usage();
      return turn.cancellation.signal.aborted ? { stopReason: 'cancelled' } : { stopReason, usage };
    } catch (error) {
      if (turn.cancellation.signal.aborted) return { stopReason: 'cancelled' };
      if (error instanceof RequestError) throw error;
      throw RequestError.internalError(undefined, error.message);
    } finally {
      clearTimeout(turn.waitNotice);
      signal?.removeEventListener('abort', cancel);
      // A worker can exit on close without sending turn_end or agent_settled.
      for (const update of turn.finishCalls()) await this.update(update).catch(() => {});
      if (this.sessionFile && existsSync(this.sessionFile)) this.options.file = this.sessionFile;
      this.turn = undefined;
      this.idleSince = Date.now();
      let settings;
      try { settings = this.settings(); } catch { /* Disabled mid-turn. */ }
      if (this.rpc && !this.rpc.error && this.policyReady && settings?.idleMinutes && !this.closed) {
        const lease = this.lease;
        lease.park(() => { if (this.lease === lease && !this.turn) void this.release()?.catch(() => {}); });
      } else await this.release();
    }
  }

  cancel() {
    if (!this.turn || this.turn.cancellation.signal.aborted) return;
    this.turn.cancellation.abort();
    this.rpc?.send({ type: 'abort' });
  }

  releaseIfIdle(settings) {
    if (!this.turn && this.rpc && (!settings || !this.lease.held(settings.maxWorkers) ||
        this.trusted !== (this.options.trusted || settings.trustProject) ||
        Date.now() - this.idleSince >= settings.idleMinutes * 60000)) void this.release()?.catch(() => {});
  }

  release() {
    const { rpc, lease } = this;
    if (!lease) return this.closing;
    this.lease = this.rpc = undefined;
    this.workerRss = 0;
    return this.closing = (rpc?.close() ?? this.compileTask?.catch(() => {}) ?? Promise.resolve()).finally(() => lease.release());
  }

  close() {
    this.closed = true;
    this.cancel();
    // RPC unsubscribe on EOF can suppress the final agent_settled frame.
    this.turn?.settled.resolve(true);
    return this.release();
  }
}
