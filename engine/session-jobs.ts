// Per-session RPC job ownership, detached deliveries and quiet stops.
import { usesRpc } from './session-transport.ts';
import { bindRpcJobs } from './session-owner.ts';
import type { AgentSession, ExtensionAPI, ExtensionContext } from './pi-compat.ts';
import { appendToolUsage } from './tool-usage.ts';
import { ForegroundJobs } from './foreground-jobs.ts';
import { bindSteerTools, type SteerExecution } from './steer-tools.ts';
import { SESSION } from './contracts/execution.generated.ts';
import { jobResult, launchId, type Job, type JobEnd, type StoppedJob } from './job-events.ts';

type SessionJobRegistry = Readonly<Pick<SessionJobs, 'bind' | 'rpc' | 'admit' | 'foreground' | 'isCodemode' | 'list' | 'stop' | 'shutdown'>>;

export interface SessionJobBridge {
  readonly allowBackground: boolean;
  jobs?: SessionJobRegistry;
  setCodeMode?: (active: boolean) => void;
  reset(): void;
}

type Command = Parameters<ExtensionAPI['registerCommand']>[1];

// Both adapters use the same lifetime. Rebinding the UI must retain the
// original admission hook and all stop handles until this runner shuts down.
export function mountSessionJobs(pi: ExtensionAPI, bridge: SessionJobBridge, write: (frame: string) => void) {
  if (bridge.jobs) return bridge.jobs;
  const jobs = new SessionJobs(pi, write);
  bridge.jobs = jobs;
  pi.on('session_tree', (_, ctx) => jobs.rememberJobs(ctx));
  pi.on('session_shutdown', async () => {
    try { await jobs.shutdown(); }
    finally { if (bridge.jobs === jobs) bridge.reset(); }
  });
  return jobs;
}

export function backgroundCommand(bridge: SessionJobBridge, bash?: {
  current(): boolean | undefined;
  next(): boolean;
  set(value: boolean, ctx: Parameters<Command['handler']>[1]): void;
}): Command {
  // Code Mode always waits for child Bash calls. /bg can still manage jobs
  // launched before the switch, but must not change Bash defaults here.
  const toggles = () => bash?.current() !== undefined;
  return {
    description: bash ? 'List or stop background jobs. Outside Code Mode, /bg on|off sets the Bash default.'
      : 'List background jobs or stop a job with /bg stop <id>',
    getArgumentCompletions(prefix) {
      const items = (toggles() ? ['on', 'off', 'stop'] : ['stop'])
        .filter(item => item.startsWith(prefix.trim().toLowerCase()))
        .map(value => ({ value, label: value }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const jobs = bridge.jobs;
      const input = args.trim().toLowerCase();
      const current = bash?.current();
      if (!input) {
        const list = jobs?.foreground.list().join('\n');
        if (bash && current !== undefined) {
          const status = `Background jobs: ${current ? 'on' : 'off'} (this session), ${bash.next() ? 'on' : 'off'} (new sessions)`;
          return ctx.ui.notify(`${status}\n${list || 'No running background bash jobs.'}`, 'info');
        }
        return ctx.ui.notify(list || 'No running background jobs.', 'info');
      }
      if (bash && current !== undefined && (input === 'on' || input === 'off')) return bash.set(input === 'on', ctx);
      const id = /^stop\s+(\S+)$/.exec(input)?.[1];
      if (!id) return ctx.ui.notify(toggles() ? 'Usage: /bg [on|off|stop <id>]' : 'Usage: /bg [stop <id>]', 'warning');
      const name = jobs?.isCodemode(id) ? 'codemode' : 'bash';
      if (await jobs?.stop(id)) ctx.ui.notify(`Stopped background ${name} job ${id}.`, 'info');
      else ctx.ui.notify(`No running background ${toggles() ? 'bash ' : ''}job ${id}.`, 'warning');
    },
  };
}

type Registry = ExtensionContext['modelRegistry'];
type JobExecution = SteerExecution & { readonly accepting: boolean; applies(): boolean; retain(): () => void };

// The scheduler issues receipts; Pi delivers agent notifications. Emit just one final
// display result per background call, before releasing the RPC lease.
export class SessionJobs {
  private readonly write: (frame: string) => void;
  private readonly api: ExtensionAPI;
  private settled?: PromiseWithResolvers<void>;
  // The bridge is a real JS object, not just its TypeScript Pick. Keep
  // delivery authority private and never expose the session as a property.
  #binding?: {
    readonly isStreaming: boolean;
    wake(...args: Parameters<AgentSession['sendCustomMessage']>): Promise<void>;
    registry: Registry;
    applies(): boolean;
    retain(): () => void;
    tools: ReturnType<typeof bindSteerTools>;
    stopped: Map<string, StoppedJob>;
    unsubscribe(): void;
  };
  private readonly pending = new Map<string, Job>();
  private deliveries = 0;
  private disposed = false;
  private rpcMode = false;
  private rpcJobs = 0;
  private storageFailed = false;
  private releaseExecution?: () => void;

  readonly foreground: ForegroundJobs;
  get rpc() {
    return this.#binding?.applies() ?? this.rpcMode;
  }

  constructor(pi: ExtensionAPI, write: (frame: string) => void) {
    this.write = write;
    this.api = pi;
    this.foreground = new ForegroundJobs((id, { toolCallId, view, script, handoff, progress }, started) => {
      // Only a prepared RPC dispatch has an alias. Never look it up again
      // when a steer (possibly from outside the loop) transfers the wait.
      const binding = handoff?.binding ?? { raw: toolCallId, id: toolCallId };
      const job: Job = { binding, started, view, script, progress };
      this.pending.set(id, job);
      // A native launch cannot acquire an RPC lease on a later rebind.
      const owner = handoff && this.#binding;
      if (!owner?.applies()) return;
      job.rpc = true;
      this.rpcJobs++;
      this.releaseExecution ??= owner.retain();
      this.publish(false, binding.id, script ? 'codemode' : 'bash', id);
    }, (jobId, content, result) => {
      const job = this.pending.get(jobId);
      if (!job) return;
      const frame = this.finish(jobId, { kind: 'result', output: result });
      const images = job.script?.result?.content.filter(block => block.type === 'image');
      const delivery = {
        customType: job.script ? 'codemode-background-result' : 'bash-background-result',
        display: false,
        content: images?.length ? [{ type: 'text' as const, text: content }, ...images] : content,
        details: { jobId, toolCallId: job.binding.raw, fullOutputPath: result.fullOutputPath },
      };
      const options = { triggerTurn: true, deliverAs: 'steer' as const };
      const owner = frame && this.#binding;
      if (!owner || owner.isStreaming) {
        // Streaming results enter Pi's steering queue synchronously.
        try {
          pi.sendMessage<unknown>(delivery, options);
        } catch (error) {
          if (frame) this.publish(true);
          throw error;
        }
        if (frame) this.publish();
        return;
      }
      this.deliveries++;
      this.publish();
      const delivered = (failed: boolean) => {
        if (this.#binding !== owner) return;
        this.deliveries--;
        this.publish(failed);
      };
      void owner.wake(delivery, options).then(() => delivered(false), () => delivered(true));
    }, (usage, kind) => { if (!this.disposed) appendToolUsage(this.api, usage, kind); });
  }

  // A quiet stop belongs to the conversation, not to an RPC binding. The
  // host keeps it across runner changes without indexing jobs by manager.
  static forSession(session: AgentSession, bound: () => JobExecution | undefined) {
    const stopped = new Map<string, StoppedJob>();
    let current: SessionJobs | undefined;
    return {
      get stopped(): ReadonlyMap<string, StoppedJob> { return stopped; },
      bind(jobs: SessionJobs) {
        if (current === jobs) return;
        if (jobs.#binding) throw new Error('Background jobs already belong to a runner.');
        const execution = bound();
        if (!execution?.accepting) throw new Error('Background jobs need a bound RPC session.');
        current?.detach();
        const tools = bindSteerTools(session.agent, execution, session.extensionRunner);
        // Pi stops streaming before agent_settled handlers finish. Wait for
        // the public event before sending idle results, even simultaneous ones.
        const unsubscribe = session.subscribe(event => {
          if (event.type === 'agent_start') jobs.settled ??= Promise.withResolvers<void>();
          if (event.type === 'turn_start') tools.startTurn();
          if (event.type === 'tool_execution_start' && !event.parentToolCallId) tools.beginDispatch();
          if (event.type === 'agent_settled') {
            jobs.settled?.resolve();
            jobs.settled = undefined;
          }
        });
        current = jobs;
        jobs.#binding = {
          tools, stopped, registry: session.extensionRunner.getModelRegistry(),
          applies: execution.applies, retain: execution.retain,
          get isStreaming() { return session.isStreaming; },
          async wake(...args) {
            // Compaction isn't streaming. During settlement Pi acknowledges
            // deferred input before preflight; wait for its public boundary.
            if (session.isCompacting) await session.waitForIdle();
            if (!session.isStreaming && jobs.settled) await jobs.settled.promise;
            if (jobs.#binding === this) await session.sendCustomMessage(...args);
          },
          unsubscribe() {
            if (current === jobs) current = undefined;
            unsubscribe();
          },
        };
      },
      steered(message?: object) {
        if (!current?.rpc) return;
        const pending = current.#binding?.tools.steer(message);
        if (pending) current.foreground.steer(pending);
      },
      stopStartupJobs: () => current?.stopRpcJobs(),
      release: (disposing?: boolean) => current?.detach(disposing),
    };
  }

  rememberJobs(ctx: ExtensionContext) {
    // Read durable IDs, not the model projection: compaction can hide a
    // receipt, and a nested Bash launch may only have a terminal record.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === 'message' && entry.message.role === 'toolResult') {
        const id = launchId(entry.message);
        if (id) this.foreground.remember(id);
      } else if (entry.type === 'custom' && (entry.customType === SESSION.stop || entry.customType === SESSION.terminal)) {
        const id = (entry.data as { jobId?: unknown } | undefined)?.jobId;
        if (typeof id === 'string') this.foreground.remember(id);
      }
    }
  }

  bind(ctx: ExtensionContext) {
    this.rememberJobs(ctx);
    this.rpcMode = usesRpc(ctx);
    // The previous RPC owner detaches itself once its last loop/job drains.
    // A new print/JSON turn must neither adopt nor cancel the old jobs.
    if (this.rpcMode && !this.#binding) bindRpcJobs(ctx, this);
  }

  // RPC waits require a prepared root or child dispatch, never just a call ID.
  admit(ctx: ExtensionContext, name: 'bash' | 'codemode', id: string, explicit: boolean) {
    const rpc = this.rpc;
    const owner = rpc && this.#binding?.registry === ctx?.modelRegistry ? this.#binding : undefined;
    const handoff = owner?.tools.claim(name, id, explicit);
    if (handoff || (explicit && !rpc && !usesRpc(ctx))) {
      return { kind: 'job' as const, foreground: this.foreground, handoff };
    }
    return { kind: 'inline' as const, foreign: !owner && (rpc || usesRpc(ctx)) };
  }

  private async stopRpcJobs() {
    // A failed initial bind is retryable. shutdown() would permanently
    // close both registries and cancel unrelated native-mode jobs.
    const stops = [...this.pending].flatMap(([id, job]) => job.rpc ? [this.stop(id)] : []);
    await Promise.all([this.foreground.stopRpcLaunches(), ...stops]);
  }

  isCodemode(id: string) {
    return !!this.pending.get(id)?.script;
  }

  // A job produces exactly one structured terminal fact. The live stream
  // and the branch store differ only in their ID namespace; neither has
  // to parse the model notification or infer a status from output.
  private finish(id: string, end: JobEnd) {
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    const { binding } = job;
    if (!job.rpc) return;
    this.rpcJobs--;
    const { frame, wire } = jobResult(id, job, end);
    // Pi may defer or discard a queued notification on interruption. Its
    // non-model custom entry is the sole durable result, even before a wake.
    const type = end.kind === 'stopped' ? SESSION.stop : SESSION.terminal;
    try { this.api.appendEntry(type, { jobId: id, piNJobResult: frame }); }
    catch (error) {
      // Do not release the last RPC lease before writing the result or
      // scheduling the wake. Report storage independently at publication.
      this.storageFailed = true;
      console.warn('Could not record background result', error);
    }
    this.write(`${JSON.stringify(wire)}\n`);
    if (end.kind === 'stopped') this.#binding?.stopped.set(id, {
      toolCallId: binding.raw, toolName: frame.toolName, text: frame.result.content[0].text,
    });
    return frame;
  }

  private publish(failed = false, toolCallId?: string, toolName?: 'codemode' | 'bash', jobId?: string) {
    if (!this.#binding) return;
    const state = { type: 'pi_n_bash_jobs', jobId, toolCallId, toolName, pending: this.rpcJobs,
      waking: this.deliveries > 0, failed, storageFailed: this.storageFailed || undefined };
    this.storageFailed = false;
    this.write(`${JSON.stringify(state)}\n`);
    if (!this.rpcJobs && !this.deliveries) this.releaseJobs();
  }

  private releaseJobs() {
    const release = this.releaseExecution;
    this.releaseExecution = undefined;
    release?.();
  }

  private detach(disposing = false) {
    if (!this.#binding) return;
    if (disposing) {
      // Direct SDK disposal is synchronous. Abort now and snapshot stops
      // while the extension API is still live. Awaited shutdown instead
      // drains child cleanup (and any final usage) before doing this.
      void this.shutdown().catch(error => console.warn('Could not stop session jobs', error));
      for (const [id, job] of this.pending) {
        job.progress.charge.commit();
        this.finish(id, { kind: 'stopped' });
      }
      this.disposed = true;
      return;
    }
    this.#binding.unsubscribe();
    this.#binding.tools.dispose();
    this.#binding = undefined;
    this.settled?.resolve();
    this.settled = undefined;
  }

  async shutdown() {
    const release = this.#binding && (this.rpcJobs > 0 || this.deliveries > 0);
    this.detach();
    await this.foreground.shutdown();
    // The execution owner suppresses delivery on shutdown. Close display calls
    // after child cleanup and before releasing the RPC lease.
    for (const id of this.pending.keys()) this.finish(id, { kind: 'stopped' });
    if (release) this.write(JSON.stringify({ type: 'pi_n_bash_jobs', pending: 0, waking: false,
      storageFailed: this.storageFailed || undefined }) + '\n');
    this.releaseJobs();
  }

  list() {
    return this.foreground.list().join('\n') || 'No running background jobs.';
  }

  // Stop (including shutdown/reload) and completion are mutually
  // exclusive. Only the winning stop releases a job, after its pipes close.
  async stop(id: string) {
    const stopped = await (this.foreground.stop(id) ?? false);
    if (stopped && this.pending.has(id)) {
      const rpc = this.pending.get(id)?.rpc;
      this.finish(id, { kind: 'stopped' });
      if (rpc) this.publish();
    }
    return stopped;
  }
}
