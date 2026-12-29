import { existsSync } from 'node:fs';
import { discover, sameModel, workerSelection } from './catalog.mjs';
import { PiRpc } from './pi-rpc.mjs';
import { directResult } from './result.mjs';

// Pi's session stats include inherited history and all earlier prompts.
// Keep that snapshot for ACP session displays; never charge it to a new job.
function directUsage(before, after) {
  const current = after.tokens;
  const previous = before?.tokens;
  const context = { tokens: after.contextUsage?.tokens, window: after.contextUsage?.contextWindow };
  const session = { tokens: current, cost: after.cost };
  if (!previous || current.total < previous.total) return { ...session, context, session };
  const tokens = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) {
    tokens[key] = Math.max(0, current[key] - previous[key]);
  }
  return { tokens, cost: Math.max(0, after.cost - before.cost), context, session };
}

// Both adapters check the original message parts before flattening attachments.
export function compileControl(text) {
  const command = text.trim();
  return command === '/retry-publication' ? command : undefined;
}

// The transports own consent, UI, display history and presentation. This
// session owns the worker and its lease, model selection and turn settlement.
export class ExecutionSession {
  constructor(options) {
    this.options = options;
    this.id = options.id;
    this.cwd = options.cwd;
    this.mode = options.mode;
  }

  async setup(transcript) {
    const trusted = this.options.trusted || this.settings().trustProject;
    const data = await discover(this.cwd, trusted);
    const saved = transcript?.model;
    const model = saved && data.models.find(item => sameModel(item, { provider: saved.provider, id: saved.modelId }));
    this.select(model || data.initial, transcript?.thinkingLevel ?? data.initial.preferred ?? data.thinking);
    return data;
  }

  select(model, level) {
    this.model = model;
    this.thinking = model.levels.includes(level) ? level : model.fallback[level] ?? model.levels[0];
  }

  event(event) {
    if (event.type === 'extension_ui_request') {
      if (event.method === 'setStatus' && event.statusKey === 'pi-n:acp:policy') this.policyReady = event.statusText === 'ready';
      if (event.method === 'setStatus' && event.statusKey === 'pi-n:acp:rss') this.workerRss = Number(event.statusText);
      if (['confirm', 'select', 'input', 'editor'].includes(event.method)) void this.dialog(event, this.rpc);
    }
    if (this.turn) this.onDirect(event, this.turn);
  }

  async acquire(turn, localCommand) {
    await this.closing;
    const settings = this.settings();
    const trusted = this.options.trusted || settings.trustProject;
    const selection = workerSelection();
    if (this.lease && (this.rpc?.error || this.compiler?.error || this.compiler?.closing ||
        this.trusted !== trusted || this.workerSelection !== selection ||
        !this.lease.wake(settings.maxWorkers))) await this.release();
    const signal = turn.cancellation.signal;
    signal.throwIfAborted();
    const starting = !this.lease;
    if (starting) {
      if (this.mode === 'direct' && this.options.file && !existsSync(this.options.file)) {
        throw new Error('Missing Direct session');
      }
      this.lease = await this.claimCapacity(settings);
      this.trusted = trusted;
      this.workerSelection = selection;
      this.policyReady = false;
      signal.throwIfAborted();
      if (this.mode === 'compile') {
        const { Compiler } = await import('./compile.mjs');
        const compiler = await Compiler.open(this.options);
        if (signal.aborted) { await compiler.close(); signal.throwIfAborted(); }
        this.compiler = compiler;
        return;
      }
      const rpc = this.rpc = new PiRpc({ ...this.options, trusted },
        event => { if (this.rpc === rpc) this.event(event); },
        error => { if (this.rpc === rpc) this.turn?.settled.reject(error); });
    }
    if (this.compiler) return;
    if (starting || localCommand) {
      const { commands } = await this.rpc.request('get_commands');
      await this.onCommands?.(commands, localCommand);
    }
    const state = await this.rpc.request('get_state');
    // Pi can keep running after a broken extension. Fail closed without the approval hook.
    if (!this.policyReady || state.sessionId !== this.id) throw new Error('Piⁿ Direct worker identity or policy mismatch');
    this.sessionFile = state.sessionFile;
    const changed = !sameModel(state.model, this.model);
    if (changed) {
      await this.rpc.request('set_model', { provider: this.model.provider, modelId: this.model.id });
    }
    if (changed || state.thinkingLevel !== this.thinking) {
      await this.rpc.request('set_thinking_level', { level: this.thinking });
    }
    return this.rpc;
  }

  async run({ command, skill, control, ...input }, { signal, userMessageId } = {}) {
    if (this.turn || this.closed || !this.model) throw new Error('Session is not ready');
    const turn = this.turn = this.newTurn();
    turn.userMessageId = userMessageId;
    turn.settled.promise.catch(() => {});
    const cancel = () => this.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (signal?.aborted) return { stopReason: 'cancelled' };
      if (this.mode === 'compile') {
        if (!await this.authorizeCompile(command, turn.cancellation.signal)) return { stopReason: 'cancelled' };
        await this.acquire(turn);
        return await this.compiler.run(this, { ...input, control }, turn);
      }
      const rpc = await this.acquire(turn, command);
      turn.cancellation.signal.throwIfAborted();
      const before = this.options.file && await rpc.request('get_session_stats');
      turn.cancellation.signal.throwIfAborted();
      this.prepareDirect?.(input, command, skill);
      // RPC acknowledges preflight, NOT completion. Wait through tools, retries and /goal.
      const receipt = rpc.request('prompt', input).then(({ disposition }) => {
        if (disposition === 'handled') turn.settled.resolve(false);
        else if (turn.cancellation.signal.aborted) rpc.send({ type: 'abort' });
        return disposition;
      });
      const [disposition, aborted] = await Promise.all([receipt, turn.settled.promise]);
      const stopReason = directResult(turn, disposition, aborted);
      if (stopReason === 'cancelled') return { stopReason };
      const usage = await this.reportUsage(directUsage(before, await rpc.request('get_session_stats')));
      return turn.cancellation.signal.aborted ? { stopReason: 'cancelled' } : { stopReason, usage };
    } catch (error) {
      if (turn.cancellation.signal.aborted) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      try { await this.finishTurn?.(turn); }
      finally { await this.idle(); }
    }
  }

  async idle() {
    if (this.sessionFile && existsSync(this.sessionFile)) this.options.file = this.sessionFile;
    // A failed or cancelled turn can leave detached work behind. EOF stops
    // those jobs; never park the worker or let a wake enter the next turn.
    const backgroundActive = this.turn.backgroundActive;
    this.turn = undefined;
    this.idleSince = Date.now();
    let settings;
    try { settings = this.settings(); } catch { /* Disabled mid-turn. */ }
    const reusable = this.rpc ? !this.rpc.error && this.policyReady :
      this.compiler && !this.compiler.closing && !this.compiler.error;
    if (reusable && !backgroundActive && settings?.idleMinutes && !this.closed) {
      const lease = this.lease;
      lease.park(() => { if (this.lease === lease && !this.turn) void this.release()?.catch(() => {}); });
    } else await this.release();
  }

  cancel() {
    if (!this.turn || this.turn.cancellation.signal.aborted) return;
    this.turn.cancellation.abort();
    this.rpc?.send({ type: 'abort' });
    this.turn.maybeSettle();
  }

  releaseIfIdle(settings) {
    if (!this.turn && this.lease && (!settings || !this.lease.held(settings.maxWorkers) ||
        this.trusted !== (this.options.trusted || settings.trustProject) ||
        Date.now() - this.idleSince >= settings.idleMinutes * 60000)) void this.release()?.catch(() => {});
  }

  release() {
    const { rpc, compiler, lease } = this;
    if (!lease) return this.closing;
    this.lease = this.rpc = this.compiler = undefined;
    this.workerRss = 0;
    return this.closing = (rpc?.close() ?? compiler?.close() ?? Promise.resolve()).finally(() => lease.release());
  }

  close() {
    this.closed = true;
    this.cancel();
    // RPC unsubscribe on EOF can suppress the final agent_settled frame.
    this.turn?.settled.resolve(true);
    return this.release();
  }
}
