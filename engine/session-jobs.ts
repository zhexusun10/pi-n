// Per-session RPC job ownership, detached deliveries and quiet stops.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, ExtensionAPI, ExtensionContext } from './pi-compat.ts';
import type { ScriptJob } from './codemode-background.ts';
import { appendScriptUsage } from './codemode-usage.ts';
import { ForegroundJobs } from './foreground-jobs.ts';
import { bindSteerTools } from './steer-tools.ts';
import { projectCalls } from './tool-call-identity.ts';
import { boundToolExecution, sessionsByManager, toolExecution } from './tool-execution.ts';

type PluginJobs = import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs;
type SessionJobRegistry = Readonly<Pick<SessionJobs, 'bind' | 'rpc' | 'foreground' | 'launchBash' | 'isCodemode' | 'list' | 'stop' | 'shutdown'>>;

export interface SessionJobBridge {
  readonly allowBackground: boolean;
  jobs?: SessionJobRegistry;
  reset(): void;
}

// A quiet stop belongs to the conversation, not to an RPC binding. Releasing
// the last job can retire that binding before the next context projection.
type StoppedJob = { toolCallId: string; toolName: string };
const stoppedBySession = new WeakMap<AgentSession, Map<string, StoppedJob>>();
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
  const session = manager && sessionsByManager.get(manager);
  return session && toolExecution(session) && jobsBySession.get(session);
}

// Only a live RPC owner's top-level call can hand its wait to a queued user steer.
export function claimForeground(jobs: SessionJobRegistry, manager: object | undefined,
  name: 'bash' | 'codemode', id: string) {
  const owner = jobOwner(manager);
  if (owner?.foreground === jobs.foreground) return owner.tools.claim(name, id);
}

export function steerForeground(session: AgentSession) {
  if (!toolExecution(session)) return;
  const owner = jobsBySession.get(session);
  owner?.tools.steer();
  owner?.foreground.steer();
}

export function stoppedBackgroundJobs(manager: ExtensionContext['sessionManager']): ReadonlyMap<string, StoppedJob> | undefined {
  const session = sessionsByManager.get(manager);
  return session && stoppedBySession.get(session);
}

function receiptId(message: AgentSession['agent']['state']['streamingMessage'] | undefined) {
  if (message?.role === 'toolResult' && message.toolName === 'codemode') {
    return (message.details as { jobId?: string } | undefined)?.jobId;
  }
}

type Call = { toolCallId: string; view?: (text: string) => string };

// Per-session delivery, metering and cancellation. Only the Bash plugin
// supplies a streaming command registry; scripts use Pi's native results.
type Job = Call & {
  executionId: string;
  rpc?: boolean;
  script?: ScriptJob;
  started: number;
  fullOutputPath?: string;
  promoted?: { text: string; truncated: boolean };
  exitCode: number | null;
  status: 'completed' | 'failed' | 'timed_out' | 'cancelled';
};

export function stopStartupJobs(session: AgentSession) {
  return jobsBySession.get(session)?.stopRpcJobs();
}

// Pi owns launch receipts and agent notifications. Emit just one final
// display result per background call, before releasing the RPC lease.
export class SessionJobs {
  private readonly write: (frame: string) => void;
  private readonly bash?: PluginJobs;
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
  private releaseExecution?: () => void;

  readonly foreground: ForegroundJobs;
  get rpc() {
    return this.session ? !!toolExecution(this.session) : this.rpcMode;
  }

  constructor(pi: ExtensionAPI, write: (frame: string) => void,
    BashJobs?: typeof import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs) {
    this.write = write;
    // ExtensionAPI.sendMessage is fire-and-forget. The RPC owner needs the
    // promise for this specific delivery, not errors from other extensions.
    const deliver: ExtensionAPI['sendMessage'] = (message, options) => {
      const { jobId } = message.details as { jobId: string };
      const script = this.pending.get(jobId)?.script;
      const frame = this.finish(jobId, String(message.content));
      // Direct forks rebuild the transcript from Pi's saved branch. Keep
      // the mapped display result alongside the model's bounded notification.
      const details = { ...message.details as object, ...(frame ? { piNJobResult: frame } : {}) };
      const images = script?.result?.content.filter(block => block.type === 'image');
      const delivery = script ? {
        ...message, customType: 'codemode-background-result',
        content: images?.length ? [{ type: 'text' as const, text: String(message.content) }, ...images] : message.content,
        details: { ...details, script: script.result?.details },
      } : frame ? { ...message, details } : message;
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
    };
    if (BashJobs) this.bash = new BashJobs({ sendMessage: deliver });
    this.api = pi;
    this.foreground = new ForegroundJobs((id, { toolCallId, view, script, fullOutputPath, handoff }, started) => {
      const executionId = handoff?.binding.id ?? script?.binding?.id ?? this.executionId(toolCallId);
      this.register(id, { toolCallId, executionId, started, view, script, fullOutputPath, status: 'failed', exitCode: null });
    }, (jobId, content, result) => {
      const job = this.pending.get(jobId);
      if (job) {
        job.status = result.status;
        job.exitCode = result.exitCode;
        job.promoted = result;
      }
      deliver({ customType: 'bash-background-result', display: false, content, details: { jobId, fullOutputPath: result.fullOutputPath } },
        { triggerTurn: true, deliverAs: 'steer' });
    }, usage => this.recordUsage(usage));
  }

  bind(ctx: ExtensionContext) {
    this.rpcMode = ctx.mode === 'rpc';
    // The previous RPC owner detaches itself once its last loop/job drains.
    // A new print/JSON turn must neither adopt nor cancel the old jobs.
    if (!this.rpcMode) return;
    const session = sessionsByManager.get(ctx.sessionManager);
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
        for (const id of this.pending.keys()) this.finish(id);
        this.disposed = true;
      },
    });
    // Pi stops streaming before agent_settled handlers finish. Wait for the
    // public event before sending idle results, including simultaneous jobs.
    this.unsubscribe = session.subscribe(event => {
      if (event.type === 'agent_start') this.settled ??= Promise.withResolvers<void>();
      if (event.type === 'agent_settled') {
        this.settled?.resolve();
        this.settled = undefined;
      }
      if (event.type !== 'message_start') return;
      const id = receiptId(event.message);
      const meter = id && this.pending.get(id)?.script?.meter;
      if (meter) meter.received = true;
    });
  }

  private register(id: string, job: Job) {
    this.pending.set(id, job);
    const owner = this.session && toolExecution(this.session);
    if (!owner) return;
    job.rpc = true;
    this.rpcJobs++;
    this.releaseExecution ??= owner.retain();
    if (job.script && this.session) {
      job.script.meter = {
        received: false,
        streaming: () => receiptId(this.session?.agent.state.streamingMessage) === id,
        record: usage => this.recordUsage(usage),
      };
    }
    this.publish(false, job.executionId, job.script ? 'codemode' : undefined, id);
  }

  private recordUsage(usage: Parameters<ExtensionAPI['appendUsage']>[0]['usage']) {
    if (!this.disposed) appendScriptUsage(this.api, usage);
  }

  isCodemode(id: string) {
    return !!this.pending.get(id)?.script;
  }

  private finish(id: string, notification?: string) {
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    // A script can complete model calls before being stopped. Record that
    // usage once even when the user cancelled the result notification.
    if (job.script) {
      delete job.script.meter;
      if (job.script.result?.usage) this.recordUsage(job.script.result.usage);
    }
    if (!job.rpc) return;
    this.rpcJobs--;
    // The pinned extension already supplies a bounded, XML-escaped tail.
    // Use it for display only. Command output never determines the exit code.
    const body = job.promoted ? undefined : notification?.match(/^<background-result [^>]+>\nCommand: [^\n]*\nFull output: [^\n]*\n([\s\S]*)\n<\/background-result>$/)?.[1];
    const truncated = job.promoted?.truncated ?? (!!notification && (!body || body === '[Job details truncated]' ||
      body.split('\n\n', 2)[1]?.startsWith('[Output truncated; showing tail]\n') === true));
    if (!notification) job.status = 'cancelled';
    else if (body?.startsWith('Could not capture command output:')) job.status = 'failed';
    let text = job.promoted?.text ?? body?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      ?? (notification ? '[Job details truncated]' : 'Command cancelled');
    if (job.fullOutputPath && !job.promoted) text += `\n\nFull output: ${job.fullOutputPath}`;
    // Never expose an unmapped workspace path or lose the original wake
    // if display formatting fails.
    if (job.view) {
      try { text = job.view(text); }
      catch { text = '[Background Bash output unavailable]'; }
    }
    const frame = {
      type: 'pi_n_bash_result', jobId: id, toolCallId: job.toolCallId, toolName: job.script ? 'codemode' : undefined,
      durationMs: Math.round(performance.now() - job.started),
      isError: job.status !== 'completed',
      result: {
        content: [{ type: 'text', text }],
        details: job.script ? {
          backgroundStatus: job.status === 'cancelled' ? 'stopped' : job.status,
          truncation: { truncated: truncated || !!job.script.result?.details?.fullOutputPath },
        } : { bashStatus: job.status, exitCode: job.exitCode, truncation: { truncated } },
      },
    };
    // The custom message already stores script.calls. Add the rows only
    // to live RPC frames and stops, which have no corresponding message.
    const calls = job.script?.result?.details?.calls ?? [];
    // A stop has no tool_result delivery. Preserve the rows needed by
    // replay and forks without copying argument previews or error text.
    const display = job.script ? { ...frame, result: { ...frame.result,
      details: { ...frame.result.details, calls: notification ? calls :
        calls.map(({ id, name, status, durationMs }) => ({ id, name, status, durationMs })) },
    } } : frame;
    // Keep the provider ID on Pi's saved branch. Only the live log uses
    // the execution ID that was captured before the job detached.
    const binding = { raw: job.toolCallId, id: job.executionId };
    const wire = { ...display, toolCallId: job.executionId,
      result: job.script && binding.raw !== binding.id
        ? { ...display.result, details: projectCalls(display.result.details, binding) }
        : display.result,
    };
    this.write(`${JSON.stringify(wire)}\n`);
    if (!notification) {
      if (this.session) {
        let stopped = stoppedBySession.get(this.session);
        if (!stopped) stoppedBySession.set(this.session, stopped = new Map());
        stopped.set(id, { toolCallId: job.toolCallId, toolName: frame.toolName ?? 'bash' });
      }
      try { this.api.appendEntry('pi-n:background-stop', { jobId: id, piNJobResult: display }); }
      catch (error) { console.warn('Could not record stopped background job', error); }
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

  private executionId(id: string) {
    return this.session && toolExecution(this.session)?.ids.binding(id).id || id;
  }

  private publish(failed = false, toolCallId?: string, toolName?: 'codemode', jobId?: string) {
    if (!this.session) return;
    const state = { type: 'pi_n_bash_jobs', jobId, toolCallId, toolName, pending: this.rpcJobs, waking: this.deliveries > 0, failed };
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
    await Promise.all([this.bash?.shutdown(), this.foreground.shutdown()]);
    this.launches.disable();
    // Both registries suppress delivery on shutdown. Close display calls
    // after child cleanup and before releasing the RPC lease.
    for (const id of this.pending.keys()) this.finish(id);
    if (release) this.write('{"type":"pi_n_bash_jobs","pending":0,"waking":false}\n');
    this.releaseJobs();
  }

  // The plugin omits the tool call ID when it calls start. Carry a launch
  // only through this registry's own invocation of the plugin.
  launchBash<T>(manager: object | undefined, call: Call, execute: () => T): T {
    if (this.rpc && jobOwner(manager)?.foreground !== this.foreground) {
      throw new Error('Background Bash requires the owning RPC session.');
    }
    return this.launches.run(call, execute);
  }

  async start(...args: Parameters<PluginJobs['start']>) {
    // If the SDK binding changes, fail before spawning an untracked job.
    if (this.rpc && !this.session) throw new Error('Background jobs need a live RPC session.');
    if (!this.bash) throw new Error('Background Bash is disabled for this session.');
    const [input, signal, run] = args;
    const call = this.launches.getStore();
    if (!call) throw new Error('Background Bash requires its original tool call.');
    const { toolCallId, view } = call;
    const job: Job = { toolCallId, executionId: this.executionId(toolCallId), view,
      started: performance.now(), status: 'failed', exitCode: null };
    const tracked: typeof run = async (jobSignal, onData) => {
      try {
        const value = await run(jobSignal, onData);
        const data = value.structuredContent;
        if (data && typeof data === 'object' && 'exit_code' in data && typeof data.exit_code === 'number') {
          job.exitCode = data.exit_code;
        }
        if (!value.isError && job.exitCode === 0) job.status = 'completed';
        return value;
      } catch (error) {
        if (error instanceof Error && /^Command timed out after /.test(error.message)) job.status = 'timed_out';
        throw error;
      }
    };
    const result = await this.bash.start(input, signal, tracked);
    // Only a launch receipt promises a later notification. Fast commands
    // finish inline, and /bg stop can cancel a job before it gets a receipt.
    if (result.details.jobId) {
      job.fullOutputPath = result.details.fullOutputPath;
      if (this.rpc && job.toolCallId) Object.assign(result.details, { bashStatus: 'background' });
      this.register(result.details.jobId, job);
    } else if (this.rpc) {
      // Planner may replace structuredContent during path mapping. Preserve
      // an explicit false even when output contains a literal "Full output:".
      const data = result.structuredContent;
      Object.assign(result.details, {
        bashStatus: result.isError && job.status === 'completed' ? 'failed' : job.status,
        ...(data && typeof data === 'object' && 'truncated' in data && typeof data.truncated === 'boolean'
          ? { truncation: { truncated: data.truncated } } : {}),
      });
    }
    return result;
  }

  list() {
    const explicit = this.bash?.list() ?? 'No running background jobs.';
    const promoted = this.foreground.list();
    if (!promoted.length) return explicit;
    return [...(explicit.startsWith('No running') ? [] : [explicit]), ...promoted].join('\n');
  }

  // Stop (including shutdown/reload) and completion are mutually
  // exclusive. Only the winning stop releases a job, after its pipes close.
  async stop(id: string) {
    const stopped = await (this.foreground.stop(id) ?? this.bash?.stop(id) ?? false);
    if (stopped && this.pending.has(id)) {
      const rpc = this.pending.get(id)?.rpc;
      this.finish(id);
      if (rpc) this.publish();
    }
    return stopped;
  }
}
