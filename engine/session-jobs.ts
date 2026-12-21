// Per-session RPC job ownership, detached deliveries and quiet stops.
import { sessionFor } from './session-owner.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeRawStdout, type AgentSession, type ExtensionAPI, type ExtensionContext } from './pi-compat.ts';
import { appendToolUsage } from './tool-usage.ts';
import { ForegroundJobs } from './foreground-jobs.ts';
import type { BashArguments } from './bash-capture.ts';
import type { Handoff } from './steer-tools.ts';
import { bindSteerTools } from './steer-tools.ts';
import { jobResult, type Job, type JobEnd, type JobIdentity } from './job-events.ts';
import { boundToolExecution, toolExecution } from './tool-execution.ts';

type SessionJobRegistry = Readonly<Pick<SessionJobs, 'bind' | 'rpc' | 'foreground' | 'launchBash' | 'isCodemode' | 'list' | 'stop' | 'shutdown'>>;

export interface SessionJobBridge {
  readonly allowBackground: boolean;
  jobs?: SessionJobRegistry;
  reset(): void;
}

type Command = Parameters<ExtensionAPI['registerCommand']>[1];

export function startScriptJobs(pi: ExtensionAPI, bridge: SessionJobBridge, ctx: ExtensionContext) {
  // A host can bind the same session again without shutting it down. Retain
  // live stop handles and the original admission hook.
  if (bridge.jobs) return bridge.jobs.bind(ctx);
  const jobs = new SessionJobs(pi, writeRawStdout);
  bridge.jobs = jobs;
  jobs.bind(ctx);
  pi.on('session_shutdown', () => jobs.shutdown());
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
        const list = jobs?.list();
        if (bash && current !== undefined) {
          const status = `Background jobs: ${current ? 'on' : 'off'} (this session), ${bash.next() ? 'on' : 'off'} (new sessions)`;
          return ctx.ui.notify(`${status}\n${list ?? 'No running background bash jobs.'}`, 'info');
        }
        return ctx.ui.notify(!list || list.startsWith('No running') ? 'No running background jobs.' : list, 'info');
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

// A quiet stop belongs to the conversation, not to an RPC binding. Releasing
// the last job can retire that binding before the next context projection.
const stoppedBySession = new WeakMap<AgentSession, Map<string, JobIdentity>>();
const jobsBySession = new WeakMap<AgentSession, {
  foreground: ForegroundJobs;
  tools: ReturnType<typeof bindSteerTools>;
  stopRpcJobs(): Promise<void>;
  detach(disposing?: boolean): void;
}>();

// A failed bind or direct SDK dispose need not emit session_shutdown.
export function detachSessionJobs(session: AgentSession, disposing?: boolean) {
  jobsBySession.get(session)?.detach(disposing);
}

function jobOwner(manager: object | undefined) {
  const session = manager && sessionFor(manager);
  return session && toolExecution(session) && jobsBySession.get(session);
}

// Only a live RPC owner's top-level call can hand its wait to a queued user steer.
export function claimForeground(jobs: SessionJobRegistry, manager: object | undefined,
  name: 'bash' | 'codemode', id: string) {
  const owner = jobOwner(manager);
  if (owner?.foreground === jobs.foreground) return owner.tools.claim(name, id);
}

export function steerForeground(session: AgentSession, message: object | undefined) {
  if (!toolExecution(session)) return;
  const owner = jobsBySession.get(session);
  if (!owner) return;
  const pending = owner.tools.steer(message);
  if (pending) owner.foreground.steer(pending);
}

export function stoppedBackgroundJobs(manager: ExtensionContext['sessionManager']): ReadonlyMap<string, JobIdentity> | undefined {
  const session = sessionFor(manager);
  return session && stoppedBySession.get(session);
}

type Call = { toolCallId: string; view?: (text: string) => string; handoff?: Handoff };
export function stopStartupJobs(session: AgentSession) {
  return jobsBySession.get(session)?.stopRpcJobs();
}

// Pi owns launch receipts and agent notifications. Emit just one final
// display result per background call, before releasing the RPC lease.
export class SessionJobs {
  private readonly write: (frame: string) => void;
  private readonly validTimeout?: (seconds: number) => boolean;
  private readonly api: ExtensionAPI;
  private unsubscribe?: () => void;
  private settled?: PromiseWithResolvers<void>;
  private session?: AgentSession;
  private readonly pending = new Map<string, Job>();
  private readonly launches = new AsyncLocalStorage<Call>();
  private deliveries = 0;
  private disposed = false;
  private rpcMode = false;
  private rpcJobs = 0;
  private storageFailed = false;
  private releaseExecution?: () => void;

  readonly foreground: ForegroundJobs;
  get rpc() {
    return this.session ? !!toolExecution(this.session) : this.rpcMode;
  }

  constructor(pi: ExtensionAPI, write: (frame: string) => void, validTimeout?: (seconds: number) => boolean) {
    this.write = write;
    this.validTimeout = validTimeout;
    this.api = pi;
    this.foreground = new ForegroundJobs((id, { toolCallId, view, script, fullOutputPath, handoff, progress }, started) => {
      const binding = handoff?.binding ?? script?.binding ?? toolExecution(this.session)?.ids.binding(toolCallId)
        ?? { raw: toolCallId, id: toolCallId };
      this.register(id, { binding, started, view, script, fullOutputPath, progress });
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
      const session = frame && this.session;
      if (!session || session.isStreaming) {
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
      void this.wake(session, delivery, options).then(
        () => this.delivered(session, false),
        () => this.delivered(session, true),
      );
    }, (usage, kind) => { if (!this.disposed) appendToolUsage(this.api, usage, kind); });
  }

  bind(ctx: ExtensionContext) {
    this.rpcMode = ctx.mode === 'rpc';
    // The previous RPC owner detaches itself once its last loop/job drains.
    // A new print/JSON turn must neither adopt nor cancel the old jobs.
    if (!this.rpcMode) return;
    const session = sessionFor(ctx.sessionManager);
    if (session === this.session) return;
    this.detach();
    if (!session) return;

    // Jobs own only promotion and receipts, not dispatch or result policy.
    const execution = boundToolExecution(session);
    if (!execution?.accepting) throw new Error('Background jobs need a bound RPC session.');
    detachSessionJobs(session);
    this.session = session;
    const tools = bindSteerTools(session, execution);
    jobsBySession.set(session, {
      foreground: this.foreground, tools,
      stopRpcJobs: async () => {
        // A failed initial bind is retryable. shutdown() would permanently
        // close both registries and cancel unrelated native-mode jobs.
        const stops = [...this.pending].flatMap(([id, job]) => job.rpc ? [this.stop(id)] : []);
        await Promise.all([this.foreground.stopRpcLaunches(), ...stops]);
      },
      detach: disposing => {
        if (!disposing) return this.detach();
        // Direct SDK disposal is synchronous. Abort now and snapshot stops
        // while the extension API is still live. The normal RPC shutdown
        // path awaits child cleanup (and any final usage) before doing this.
        void this.shutdown().catch(error => console.warn('Could not stop session jobs', error));
        for (const [id, job] of this.pending) {
          job.progress.charge.commit();
          this.finish(id, { kind: 'stopped' });
        }
        this.disposed = true;
      },
    });
    // Pi stops streaming before agent_settled handlers finish. Wait for the
    // public event before sending idle results, including simultaneous jobs.
    this.unsubscribe = session.subscribe(event => {
      if (event.type === 'agent_start') this.settled ??= Promise.withResolvers<void>();
      if (event.type === 'turn_start') tools.startTurn();
      if (event.type === 'tool_execution_start' && !event.parentToolCallId) tools.beginDispatch();
      if (event.type === 'agent_settled') {
        this.settled?.resolve();
        this.settled = undefined;
      }
    });
  }

  private register(id: string, job: Job) {
    this.pending.set(id, job);
    const owner = this.session && toolExecution(this.session);
    if (!owner) return;
    job.rpc = true;
    this.rpcJobs++;
    this.releaseExecution ??= owner.retain();
    this.publish(false, job.binding.id, job.script ? 'codemode' : 'bash', id);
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
    const type = end.kind === 'stopped' ? 'pi-n:background-stop' : 'pi-n:background-result';
    try { this.api.appendEntry(type, { jobId: id, piNJobResult: frame }); }
    catch (error) {
      // Do not release the last RPC lease before writing the result or
      // scheduling the wake. Report storage independently at publication.
      this.storageFailed = true;
      console.warn('Could not record background result', error);
    }
    this.write(`${JSON.stringify(wire)}\n`);
    if (end.kind === 'stopped' && this.session) {
      let stopped = stoppedBySession.get(this.session);
      if (!stopped) stoppedBySession.set(this.session, stopped = new Map());
      stopped.set(id, { toolCallId: binding.raw, toolName: frame.toolName });
    }
    return frame;
  }

  private async wake(session: AgentSession, ...args: Parameters<AgentSession['sendCustomMessage']>) {
    // Manual compaction is not streaming. During agent_settled Pi would
    // acknowledge a deferred message before running its preflight. Wait for
    // the public boundary so failures stay attached to the correct promise.
    if (session.isCompacting) await session.waitForIdle();
    if (!session.isStreaming && this.settled) await this.settled.promise;
    if (this.session === session) await session.sendCustomMessage(...args);
  }

  private delivered(session: AgentSession, failed: boolean) {
    if (this.session !== session) return;
    this.deliveries--;
    this.publish(failed);
  }

  private publish(failed = false, toolCallId?: string, toolName?: 'codemode' | 'bash', jobId?: string) {
    if (!this.session) return;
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

  private detach() {
    if (!this.session) return;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.settled?.resolve();
    this.settled = undefined;
    const owner = jobsBySession.get(this.session);
    if (owner?.foreground === this.foreground) {
      owner.tools.dispose();
      jobsBySession.delete(this.session);
    }
    this.session = undefined;
  }

  async shutdown() {
    const release = this.session && (this.rpcJobs > 0 || this.deliveries > 0);
    this.detach();
    await this.foreground.shutdown();
    this.launches.disable();
    // The execution owner suppresses delivery on shutdown. Close display calls
    // after child cleanup and before releasing the RPC lease.
    for (const id of this.pending.keys()) this.finish(id, { kind: 'stopped' });
    if (release) this.write(JSON.stringify({ type: 'pi_n_bash_jobs', pending: 0, waking: false,
      storageFailed: this.storageFailed || undefined }) + '\n');
    this.releaseJobs();
  }

  // The plugin omits the tool call ID when it calls start. Carry a launch
  // only through this registry's own invocation of the plugin.
  launchBash<T>(manager: object | undefined, call: Call, execute: () => T): T {
    if (this.rpc) {
      if (jobOwner(manager)?.foreground !== this.foreground) throw new Error('Background Bash requires the owning RPC session.');
      if (!call.handoff) throw new Error('Background Bash requires a pending model call.');
    }
    return this.launches.run(call, execute);
  }

  async start(...args: BashArguments) {
    if (!this.validTimeout) throw new Error('Background Bash is disabled for this session.');
    if (args[0].timeout !== undefined && !this.validTimeout(args[0].timeout)) throw new Error('Invalid timeout');
    const call = this.launches.getStore();
    if (!call) throw new Error('Background Bash requires its original tool call.');
    return this.foreground.startBash(call, args);
  }

  list() {
    const jobs = this.foreground.list();
    return jobs.length ? jobs.join('\n') : this.validTimeout ? 'No running background bash jobs.' : 'No running background jobs.';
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
