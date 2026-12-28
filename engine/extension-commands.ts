// On-demand Pi RPC workers for extension commands outside a Pi^n Run.
// Each worker uses the ordinary extension discovery.
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { resolveAgentDir } from './agent-dir.mjs';
import { globalAgentDir } from './global-extensions.ts';
import { samePath } from './path-identity.mjs';
import { commandAction } from './command-actions.ts';
import { isSpeedAction } from './contracts/command-actions.ts';
import { childClosed, scheduleTermination } from './process-tree.mjs';
import sessionEnvironment from './session-environment.json' with { type: 'json' };

type Event = Record<string, any>;
type CommandScope = { role: 'planner' | 'direct' | 'node'; fastRunId?: string; timeoutRunId?: string; timeoutNodeSessionId?: string };
const commandRole = (request: Event): CommandScope['role'] =>
  request.nodeScope === true ? 'node' : request.mode === 'graph' ? 'planner' : 'direct';
// An idle command gets its project from cwd and its target from the request.
const outerBinding = new Set([
  ...sessionEnvironment.clearOnly, ...sessionEnvironment.task,
  'PI_N_ORIGINAL_ROOT', 'PI_N_WORKSPACE_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_SOURCE_CASE_INSENSITIVE',
]);
const validSessionId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
type Job = {
  repository: string;
  status: 'pending' | 'complete' | 'cancelled' | 'failed';
  events: Event[];
  dialogs: Map<string, Event>;
  worker?: Worker;
  timer?: ReturnType<typeof setTimeout>;
  error?: string;
};
const workerMain = fileURLToPath(new URL('./extension-command-worker.ts', import.meta.url));
const blocked = new Set(['quit', 'exit', 'new', 'tree', 'fork', 'clone', 'resume', 'import', 'sessions', 'login', 'logout', 'settings', 'model', 'thinking', 'name', 'scoped-models', 'compact']);
const available = (command: Event) => typeof command.name === 'string' && command.source === 'extension' && !blocked.has(command.name.toLowerCase().split('/')[0]);

class Worker {
  child: ChildProcessWithoutNullStreams;
  readonly done: Promise<void>;
  private closing = false;
  private closingTask?: Promise<void>;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private closed = false;
  constructor(repository: string, model: string, event: (value: Event) => void, scope: CommandScope) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (outerBinding.has(key.toUpperCase())) delete env[key];
    this.child = spawn(process.execPath, [workerMain, model], {
      cwd: repository || (process.env.PI_CODING_AGENT_DIR ? resolveAgentDir() : globalAgentDir()), windowsHide: true,
      env: { ...env, PI_N_MODE: scope.role === 'planner' ? 'planner' : 'node',
        PI_N_EXECUTION_KIND: 'source', PI_N_COMMAND_PROJECT: repository ? '1' : '0',
        PI_N_PLANNER_MCP_ROOT: scope.role === 'planner' && repository ? repository : undefined,
        PI_N_AGENT_KIND: scope.role === 'node' ? 'node' : '', PI_N_COMMAND_RUN_ID: scope.fastRunId ?? '',
        PI_N_TIMEOUT_RUN_ID: scope.timeoutRunId, PI_N_TIMEOUT_NODE_SESSION_ID: scope.timeoutNodeSessionId },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Extension failures can echo UI input; diagnostics never enter durable logs.
    this.child.stderr.resume();
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (line.length > 4 * 1024 * 1024) { this.close(); return; }
      let value: Event;
      try { value = JSON.parse(line); } catch { return; }
      if (value.type === 'response') {
        const pending = this.pending.get(value.id);
        this.pending.delete(value.id);
        if (value.success) pending?.resolve(value.data);
        else pending?.reject(new Error('Extension command failed'));
      } else if (value.type === 'extension_ui_request') event(value);
      else if (value.type === 'extension_error') event({ type: 'extension_ui_request', id: randomUUID(), method: 'notify', message: 'An extension operation failed. Check its configuration and supported execution modes.' });
    });
    const ended = () => {
      if (this.closed) return;
      this.closed = true;
      lines.close();
      for (const pending of this.pending.values()) pending.reject(new Error('Extension command worker stopped'));
      this.pending.clear();
    };
    this.done = childClosed(this.child).then(ended);
    this.child.stdin.on('error', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('Extension command worker disconnected'));
      this.pending.clear();
      this.close();
    });
  }
  request(body: Event): Promise<any> {
    if (this.closed || this.closing) return Promise.reject(new Error('Extension command worker stopped'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...body, id })}\n`, error => {
        if (error) { this.pending.delete(id); reject(new Error('Extension command worker disconnected')); }
      });
    });
  }
  respond(response: Event) {
    if (this.closed || this.closing) return;
    try { this.child.stdin.write(`${JSON.stringify(response)}\n`, () => {}); } catch {}
  }
  close() {
    if (this.closed || this.closing) return this.closingTask ?? this.done;
    this.closing = true;
    // Reap the whole tree so a descendant holding stdout cannot stall `close`
    // and leave the command pending forever. Return the bounded promise so the
    // hard deadline also releases callers even if the child never exits.
    this.closingTask = scheduleTermination(this.child, this.done, { graceMs: 2_000, hardMs: 7_000 })
      .then(() => {}, () => {});
    return this.closingTask;
  }
}

export class ExtensionCommands {
  readonly instance = randomUUID();
  private jobs = new Map<string, Job>();
  private catalogs = new Set<Worker>();
  private closed = false;

  private leaseMs: number;
  constructor(leaseMs = 30_000) { this.leaseMs = leaseMs; }

  private touch(id: string, job: Job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { this.cancel(job); this.jobs.delete(id); }, this.leaseMs);
    job.timer.unref();
  }
  private cancel(job: Job) {
    if (job.status === 'pending') job.status = 'cancelled';
    for (const id of job.dialogs.keys()) job.worker?.respond({ type: 'extension_ui_response', id, cancelled: true });
    job.dialogs.clear();
    job.worker?.close();
  }
  private async execute(text: string, model: string, job: Job, scope: CommandScope,
    admission?: ReturnType<typeof Promise.withResolvers<void>>) {
    try {
      const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (!match) throw new Error('Unknown extension command');
      const worker = new Worker(job.repository, model, event => {
        if (job.status !== 'pending') return;
        if (['select', 'confirm', 'input', 'editor'].includes(event.method) && typeof event.id === 'string' && event.id) {
          job.dialogs.set(event.id, event);
        }
        job.events.push(event);
        if (job.events.length > 256) this.cancel(job);
      }, scope);
      job.worker = worker;
      const catalog = await worker.request({ type: 'get_commands' });
      if (job.status !== 'pending') return;
      const registered = Array.isArray(catalog?.commands) && catalog.commands.find((item: Event) =>
        available(item) && item.name === match[1]);
      const action = registered && commandAction(registered);
      if (scope.fastRunId && !isSpeedAction(action)) throw new Error('Invalid Fast session');
      if (scope.timeoutRunId && action !== 'timeout') throw new Error('Invalid timeout session');
      if (!registered) throw new Error('Unknown extension command');
      admission?.resolve();
      await worker.request({ type: 'prompt', message: `/${match[1]}${match[2] ? ` ${match[2]}` : ''}` });
      // Notify is fire-and-forget in Pi's RPC protocol. Wait for the worker
      // to close so the final UI event is delivered before completion is
      // observable to the backend/UI poller.
      await worker.close();
      if (job.status === 'pending') job.status = 'complete';
    } catch (error) {
      admission?.reject(error);
      if (job.status === 'pending') {
        job.status = 'failed';
        job.error = 'Extension command failed or is unavailable in this project. Commands that need a conversation must run in an active session.';
      }
    } finally {
      admission?.reject(new Error('Extension command cancelled'));
      const worker = job.worker;
      job.worker = undefined;
      worker?.close();
    }
  }

  async dispatch(request: Event) {
    if (this.closed) throw new Error('Extension command host stopped');
    if (!request || typeof request !== 'object') throw new Error('Invalid extension command request');
    const repository = typeof request.repository === 'string' && request.repository ? resolve(request.repository) : '';
    const model = typeof request.model === 'string' ? request.model.trim() : '';
    if (model && !/^[^/\0\r\n]+\/[^\0\r\n]+$/.test(model)) throw new Error('Expected provider/model');
    if (request.operation === 'catalog') {
      if (this.catalogs.size >= 4) throw new Error('Too many extension catalog requests');
      const worker = new Worker(repository, model, () => {}, { role: commandRole(request) });
      this.catalogs.add(worker);
      const timeout = setTimeout(() => worker.close(), 25_000);
      timeout.unref();
      try {
        const catalog = await worker.request({ type: 'get_commands' });
        const commands = Array.isArray(catalog?.commands) ? catalog.commands.filter(available).map((item: Event) => ({
          name: item.name, description: item.description, source: item.source, action: commandAction(item),
        })) : [];
        return { instance: this.instance, commands };
      } finally { clearTimeout(timeout); this.catalogs.delete(worker); worker.close(); }
    }
    if (request.instance !== this.instance) throw new Error('Extension command host changed; reopen the menu');
    const id = request.commandId;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid command identity');
    if (request.operation === 'execute') {
      if (this.jobs.has(id)) throw new Error('Extension command already started');
      if ([...this.jobs.values()].filter(job => job.status === 'pending').length >= 4) throw new Error('Too many pending extension commands');
      if (typeof request.text !== 'string' || request.text.length > 8192) throw new Error('Invalid extension command');
      const { fastRunId, timeoutRunId, timeoutNodeSessionId } = request;
      const role = commandRole(request);
      if (fastRunId !== undefined && (!validSessionId(fastRunId) || timeoutRunId !== undefined))
        throw new Error('Invalid Fast session');
      if (timeoutRunId !== undefined || timeoutNodeSessionId !== undefined) {
        if (!validSessionId(timeoutRunId) ||
            (request.nodeScope !== undefined && typeof request.nodeScope !== 'boolean') ||
            (role === 'node' ? !validSessionId(timeoutNodeSessionId) : timeoutNodeSessionId !== undefined)) {
          throw new Error('Invalid timeout session');
        }
      }
      const job: Job = { repository, status: 'pending', events: [], dialogs: new Map() };
      this.jobs.set(id, job);
      this.touch(id, job);
      // Only the worker's current, Pi-resolved registration can authorize
      // a bundled preference change. Never infer it from the slash spelling.
      const admission = fastRunId || timeoutRunId ? Promise.withResolvers<void>() : undefined;
      void this.execute(request.text, model, job, { role, fastRunId, timeoutRunId, timeoutNodeSessionId }, admission);
      if (admission) {
        try { await admission.promise; }
        catch (error) { clearTimeout(job.timer); this.jobs.delete(id); throw error; }
      }
      return { status: job.status };
    }
    const job = this.jobs.get(id);
    const sameRepository = job && (job.repository === repository || (job.repository && repository && samePath(job.repository, repository)));
    if (!sameRepository) throw new Error('Command expired or project changed; start it again');
    this.touch(id, job);
    if (request.operation === 'cancel') { this.cancel(job); return { status: job.status }; }
    if (request.operation === 'poll') return { status: job.status, events: job.events.splice(0), error: job.error };
    if (request.operation === 'respond') {
      const response = request.response;
      const prompt = response && typeof response === 'object' && typeof response.id === 'string'
        ? job.dialogs.get(response.id)
        : undefined;
      if (job.status !== 'pending' || !prompt) throw new Error('Extension dialog is no longer active');
      const safe: Event = { type: 'extension_ui_response', id: prompt.id };
      if (response.cancelled) safe.cancelled = true;
      else if (prompt.method === 'confirm') {
        if (typeof response.confirmed !== 'boolean') throw new Error('Invalid confirmation');
        safe.confirmed = response.confirmed;
      } else {
        if (typeof response.value !== 'string' || response.value.length > 65536) throw new Error('Invalid dialog response');
        if (prompt.method === 'select' && !prompt.options?.includes(response.value)) throw new Error('Invalid selection');
        safe.value = response.value;
      }
      job.dialogs.delete(prompt.id);
      job.worker?.respond(safe);
      return { accepted: true };
    }
    throw new Error('Unknown extension command operation');
  }
  async close() {
    this.closed = true;
    const workers = [...this.catalogs, ...[...this.jobs.values()].flatMap(job => job.worker ? [job.worker] : [])];
    for (const job of this.jobs.values()) { clearTimeout(job.timer); this.cancel(job); }
    for (const worker of this.catalogs) worker.close();
    this.jobs.clear();
    await Promise.all(workers.map(worker => worker.close()));
  }
}
