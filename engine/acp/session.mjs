import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { ExecutionSession, compileControl } from '../headless/session.mjs';
import { commandOwners, previewCommands, ref } from '../headless/catalog.mjs';
import { requestError } from './result.mjs';
import { promptContent, replay, toolCall, Turn } from './content.mjs';
import { enabledSettings } from './runtime.mjs';
import { runtimeDir } from './settings.mjs';
import { claimWorker } from '../headless/lease.mjs';
import { saveMode } from './mode.mjs';

function wireId(model) {
  const value = ref(model);
  // T3 discards ids longer than 128 characters. Aliases are wire-only.
  if (value.length <= 128 && value === value.trim() && !model.provider.includes('/')) return value;
  return `pi-n-${createHash('sha256').update(JSON.stringify([model.provider, model.id])).digest('base64url')}`;
}

const invalid = message => RequestError.invalidParams(undefined, message);
const modes = [
  { id: 'direct', name: 'Direct', description: 'One Pi agent with client tool permissions.' },
  { id: 'compile', name: 'Compile', description: 'Chat with Planner. Piⁿ automatically approves and executes compiled graphs.' },
];
const permissions = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
];

export class Session extends ExecutionSession {
  skills = new Set();

  constructor(options, client) {
    super({ ...options, adapter: 'acp' });
    this.client = client;
  }

  settings() { return enabledSettings(); }

  claimCapacity(settings) { return claimWorker(settings.maxWorkers, runtimeDir()); }

  newTurn() { return new Turn(); }

  update(update) {
    return this.client.notify('session/update', { sessionId: this.id, update });
  }

  onDirect(event, turn) {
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

  async setup(transcript) {
    let data;
    try { data = await super.setup(transcript); }
    catch (error) {
      if (error.authRequired) throw RequestError.authRequired(undefined, error.message);
      throw error;
    }
    const { models, commands } = data;
    this.models = new Map(models.map(model => [wireId(model), model]));
    const availableModels = Array.from(this.models, ([modelId, model]) => {
      const _meta = model.levels.length > 1 ? { reasoningEfforts: model.levels.map(value => ({ value })) }
        : { supportsReasoningEffort: false };
      return { modelId, name: `${model.name || model.id} (${model.provider})`, _meta };
    });
    this.modelOptions = availableModels.map(({ modelId, name }) => ({ value: modelId, name }));
    this.hasThinking = availableModels.some(model => model._meta.reasoningEfforts);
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
      models: { currentModelId: wireId(this.model), availableModels } };
  }

  config() {
    const options = [{ type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: wireId(this.model),
      options: this.modelOptions }];
    if (this.hasThinking) options.push({ type: 'select', id: 'thinking', category: 'thought_level', name: 'Thinking',
      currentValue: this.thinking, options: this.model.levels.map(value => ({ value, name: value })) });
    options.push({ type: 'select', id: 'mode', category: 'mode', name: 'Piⁿ Mode', currentValue: this.mode,
      options: modes.map(({ id: value, name, description }) => ({ value, name, description })) });
    return options;
  }

  configure({ configId, value }, initial = false) {
    if (this.closed || this.turn || !this.model) throw invalid('Cannot configure a busy or closed session');
    if (configId === 'model') {
      const model = this.models.get(value);
      if (!model) throw invalid('Unknown or disabled Piⁿ model');
      if (model !== this.model) this.select(model, model.preferred ?? this.thinking);
    } else if (configId === 'mode' && modes.some(mode => mode.id === value)) {
      if (this.mode !== value) {
        if (!this.options.probe) saveMode(this.cwd, this.id, value);
        this.mode = value;
        void this.release()?.catch(() => {});
        if (value === 'direct') this.directCommands = previewCommands(this.directCommands.filter(item => item.source));
        if (!initial) void this.publishCommands(value === 'compile' ? [] : this.directCommands).catch(() => {});
      }
    } else if (configId === 'thinking' && this.hasThinking && this.model.levels.includes(value)) this.thinking = value;
    else throw invalid('Unknown Piⁿ configuration option or value');
    return { configOptions: this.config() };
  }

  async onCommands(commands, localCommand) {
    await this.publishCommands(commands);
    if (localCommand && !commands.some(command => command.name === localCommand && command.source === 'extension')) {
      throw invalid(`/${localCommand} requires ${commandOwners.get(localCommand).name}. Enable it in Piⁿ Settings → Extensions.`);
    }
  }

  async reportUsage(usage) {
    // V1 reports session totals, V2 reports foreground tokens. The cost in
    // usage_update is cumulative in both protocols. Context is never summed.
    const { context } = usage;
    const session = usage.session ?? this.turn.history.recordUsage(usage.tokens, usage.cost);
    const tokens = this.options.v2 ? usage.tokens : session.tokens;
    const measured = context?.tokens != null && context.window;
    if (measured || this.options.v2) {
      await this.update({ sessionUpdate: 'usage_update', used: measured ? context.tokens : null,
        size: context?.window ?? null, cost: { currency: 'USD', amount: session.cost } });
    }
    return { totalTokens: tokens.total, inputTokens: tokens.input, outputTokens: tokens.output,
      cachedReadTokens: tokens.cacheRead, cachedWriteTokens: tokens.cacheWrite,
      ...(tokens.reasoning ? { thoughtTokens: tokens.reasoning } : {}) };
  }

  async authorizeCompile(command, signal) {
    this.settings();
    if (commandOwners.get(command)?.factory === 'timeout') throw invalid(`/${command} is only available in ACP Direct mode.`);
    const servers = this.options.mcpServers.map(server => server.name);
    return this.permission({ toolCallId: randomUUID(), kind: 'execute', name: 'compile',
      title: 'Run Piⁿ Compile: Planner and graph nodes may run commands and change files' +
        (servers.length ? '; Planner may use client MCP: ' + servers.join(', ') : ''),
      rawInput: { cwd: this.cwd, autoApprove: true, plannerMcp: servers } }, signal);
  }

  async onCompile(event, input, turn) {
    const { plannerEvent } = await import('./compile.mjs');
    await plannerEvent(this, input, turn, event);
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

  prepareDirect(input, command, skill) {
    // Pi separates extension commands from arguments at the first ASCII space.
    if (command) input.message = input.message.replace(/^\/(\S+)\s+/, '/$1 ');
    // Resolve against the live registry after binding package extensions.
    if (skill && this.skills.has(skill)) input.message = input.message.replace(/^\/?\$/, '/skill:');
  }

  async run(input, options) {
    const running = this.running = super.run(input, options);
    try { return await running; }
    catch (error) { throw requestError(error); }
    finally { if (this.running === running) this.running = undefined; }
  }

  async close() {
    // Worker exit can precede writing the final cancellation or tool outcome.
    // Keep the conversation owned until both sides have finished.
    await Promise.all([super.close(), this.running?.catch(() => {})]);
  }

  async finishTurn(turn) {
    clearTimeout(turn.waitNotice);
    try {
      if (turn.history && (turn.calls.size || turn.activePlan)) {
        const { finishPlannerTurn } = await import('./compile.mjs');
        await finishPlannerTurn(this, turn);
      }
    } finally {
      for (const update of turn.finishCalls()) await this.update(update).catch(() => {});
    }
  }
}
