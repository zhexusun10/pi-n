import { randomInt } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import type { AgentToolResult } from './pi-compat.ts';
import type { Handoff } from './steer-tools.ts';
import { JobLog, jobLogPath, scriptLogFooter } from './job-log.ts';
import { ToolLifecycle, type LaunchPolicy } from './tool-lifecycle.ts';
import { abortText, operationAborted, type JobProgress, type ScriptJob, type ScriptResult } from './job-events.ts';
import { bashFailure, decide, executionFacts, type ExecutionFacts, type ToolDecision } from './tool-outcome.ts';
import { ResultCharge, type ToolUsageSink } from './tool-usage.ts';

type Launch = { toolCallId: string; view?: (text: string) => string; script?: ScriptJob; handoff?: Handoff };
type Launched = (id: string, call: Launch & { progress: JobProgress }, started: number) => void;
// The formatter may choose a body, never an exit code or a verdict.
type Output = {
  text: string;
  scriptOutputStart?: number;
  truncated?: boolean;
  /** Add the final log location only after rechecking ownership. */
  withLocation?(location: string): string;
};
export type CompletedOutput = {
  text: string;
  scriptOutput?: [number, number];
  fullOutputPath?: string;
  truncated: boolean;
  decision: ToolDecision;
};
type Completed = (id: string, content: string, result: CompletedOutput) => void;

function resultText(result: AgentToolResult<unknown>) {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
}

interface ForegroundCall<T> extends Launch {
  command: string;
  signal?: AbortSignal;
  policy?: LaunchPolicy;
  capture?: JobLog;
  execute(signal: AbortSignal, closeWindow: () => void): Promise<T>;
  drain?(): Promise<void>;
  receipt(id: string, started: number, path?: string): T;
  result(value: T, execution: ExecutionFacts): Output;
  failure?(message: string): Output;
  /** Output produced before cancellation, without the executor's status or log footer. */
  partial?(): string | undefined;
}

interface Running {
  command: string;
  progress: JobProgress;
  binding?: Handoff['binding'];
  life: ToolLifecycle;
  detach(reason: LaunchPolicy, queued?: boolean): void;
  stop(source: 'job' | 'shutdown'): Promise<boolean>;
}

// One wait, one execution, and one terminal decision for explicit launches,
// ordinary foreground calls and calls promoted by a steer.
export class ForegroundJobs {
  private readonly jobs = new Map<string, Running>();
  private readonly issued = new Set<string>();
  private readonly launched: Launched;
  private readonly completed: Completed;
  private closed = false;
  private readonly appendUsage?: ToolUsageSink;
  private readonly draw: (min: number, limit: number) => number;

  constructor(launched: Launched, completed: Completed, appendUsage?: ToolUsageSink, draw: ForegroundJobs['draw'] = randomInt) {
    this.draw = draw;
    this.appendUsage = appendUsage;
    this.launched = launched;
    this.completed = completed;
  }

  // Both tools share /bg, even without the Bash plugin. An issued handle
  // must never identify a different job after a stop, reload or branch switch.
  remember(id: string) {
    if (/^[1-9]\d{5}$/.test(id)) this.issued.add(id);
  }

  private nextId() {
    const first = this.draw(100000, 1000000);
    let candidate = first;
    do {
      const id = String(candidate);
      if (!this.issued.has(id) && !this.jobs.has(id)) return id;
      candidate = candidate === 999999 ? 100000 : candidate + 1;
    } while (candidate !== first);
    throw new Error('No background job IDs available in this session');
  }

  steer(pending?: WeakSet<Handoff['binding']>) {
    for (const job of this.jobs.values()) {
      if (!pending || (job.binding && pending.has(job.binding))) job.detach('steer', !!pending);
    }
  }

  list() {
    return [...this.jobs].flatMap(([id, job]) => {
      if (!job.life.background) return [];
      const path = job.progress.outputPath?.();
      return [`${id}: ${JSON.stringify(job.command.slice(0, 200))}${path ? '\n' + path : ''}`];
    });
  }

  stop(id: string) {
    return this.jobs.get(id)?.stop('job');
  }

  async stopRpcLaunches() {
    await Promise.all([...this.jobs.values()].filter(job => job.binding).map(job => job.stop('shutdown')));
  }

  async shutdown() {
    this.closed = true;
    const ids = [...this.jobs].flatMap(([id, job]) => job.life.background ? [id] : []);
    await Promise.all([...this.jobs.values()].map(job => job.stop('shutdown')));
    return ids;
  }

  async run<T extends AgentToolResult<unknown>>(call: ForegroundCall<T>): Promise<T> {
    const life = new ToolLifecycle(call.policy ?? 'steer');
    const explicit = life.policy === 'window';
    const kind = call.script ? 'codemode' : 'bash';
    const charge = new ResultCharge(kind, this.appendUsage);
    const progress: JobProgress = { charge };
    let executing = false;
    const aborted = () => new Error(executing ? abortText(kind, false, progress.partialOutput) : operationAborted);
    if (this.closed || call.signal?.aborted) throw aborted();

    const id = this.nextId();
    const started = performance.now();
    const publicPath = jobLogPath(kind);
    const logs = call.capture ?? new JobLog(kind);
    const controller = new AbortController();
    const response = Promise.withResolvers<T>();
    let timer: NodeJS.Timeout | undefined;
    // Steer-eligible foreground calls (Bash and scripts) share one launch window.
    let inSteerWindow = !explicit && !!call.handoff;
    let unscopedSteer = false;
    let finalize: ReturnType<Handoff['promote']> | undefined;
    const cancel = (source: 'caller' | 'job' | 'shutdown') => {
      const launching = life.running;
      if (!life.stop(source)) return false;
      controller.abort(source === 'caller' ? call.signal?.reason : undefined);
      if (explicit && launching) {
        charge.transfer();
        // An executing adapter can still flush its partial output on abort.
        if (!executing || !call.partial) response.reject(aborted());
      }
      return true;
    };
    const listener = call.signal && addAbortListener(call.signal, () => cancel('caller'));
    const job: Running = {
      command: call.command, life, progress, binding: call.handoff?.binding,
      detach: (reason, queued) => {
        if (reason === 'steer' && (!executing || inSteerWindow)) {
          // Only unscoped requests have no queue entry to recheck at 500 ms.
          if (!queued) unscopedSteer = true;
          return;
        }
        if (!life.detach(reason)) return;
        listener?.[Symbol.dispose]();
        finalize = call.handoff?.promote();
        logs.promote(publicPath);
        progress.outputPath = () => logs.currentPath();
        const receipt = call.receipt(id, started, progress.outputPath?.());
        charge.transfer();
        this.remember(id);
        this.launched(id, { ...call, progress }, started);
        response.resolve(receipt);
      },
      stop: async source => {
        const claimed = cancel(source);
        await done;
        return claimed;
      },
    };
    this.jobs.set(id, job);

    const run = async () => {
      let inline: T | undefined;
      let deliver: (() => void) | undefined;
      let failed: { error: unknown } | undefined;
      let committed: ToolDecision | undefined;
      try {
        if (controller.signal.aborted) throw aborted();
        // A steer can arrive before execution or during it. Share the explicit
        // launch window, measured once from startup, not from each message.
        if (explicit || inSteerWindow) {
          timer = setTimeout(() => {
            inSteerWindow = false;
            if (life.running && (explicit || unscopedSteer || call.handoff?.steered)) job.detach(life.policy);
          }, 500);
        }
        let value: T | undefined;
        try {
          executing = true;
          const execution = call.execute(controller.signal, () => clearTimeout(timer));
          if (unscopedSteer && !inSteerWindow) job.detach('steer');
          value = await execution;
        } catch (error) { failed = { error }; }
        const route = life.settle();
        // Only inline return transfers Pi's spill to the caller. An aborted
        // launch can still finish writing after its caller has been rejected.
        const scriptPreview = route !== 'inline' && call.script && value ? logs.takeScript(value, publicPath) : undefined;
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        charge.observe(value?.usage);
        await call.drain?.();
        charge.observe(value?.usage);
        if (route === 'discard') {
          // Only an interrupted execution can supply partial output. A stop
          // during cleanup or review must not resurrect the discarded result.
          const partial = call.partial?.();
          if (partial && finalize) {
            const raw = { content: [{ type: 'text' as const, text: partial }], isError: true,
              details: call.script ? { calls: [] } : {}, usage: value?.usage };
            const { result, decision } = await finalize(raw, controller.signal, { status: 'failed', exitCode: null });
            charge.observe(result.usage);
            if (decision.processing !== 'failed') {
              const reviewed = resultText(result);
              progress.partialOutput = reviewed;
              // Private captures leave an empty public receipt. Only publish
              // the reviewed text there, never the underlying raw stream.
              if (reviewed && (call.script || !call.handoff?.liveBashOutput)) {
                await logs.publish({ text: reviewed, changed: true });
              }
            }
          } else if (partial) progress.partialOutput = partial;
          inline = value;
        } else if (route === 'inline') {
          inline = value;
        } else if (life.beginReview()) {
          const message = failed && (failed.error instanceof Error ? failed.error.message : String(failed.error));
          // A thrown Bash call has no result metadata. Its producer still
          // owns the bounded tail: capture the limit before a filter replaces
          // the body or suppresses the log link.
          const failure = !call.script && !value ? call.failure!(message!) : undefined;
          const raw: AgentToolResult<unknown> = value ?? {
            content: [{ type: 'text', text: message ?? 'Tool failed' }],
            details: call.script ? { calls: [] } : { bashStatus: bashFailure(message ?? ''),
              ...(failure?.truncated && { truncation: { truncated: true } }) }, isError: true,
          };
          const execution = executionFacts(kind, raw, !!raw.isError);
          progress.execution = execution;
          // Snapshot the native presentation before filters can mutate it.
          // Never restore original bytes after a replacement or rejection.
          const bash = !call.script && (value ? call.result(value, execution) : failure);
          const preview = bash && bash.truncated
            ? [{ type: 'text' as const, text: bash.text }] : scriptPreview;
          const review = preview ? { ...raw, content: preview } : raw;
          const original = resultText(review);
          const { result, decision } = finalize ? await finalize(review, controller.signal, execution) : {
            result: review, decision: decide(execution, { result: review, failed: false }),
          };
          committed = decision;
          charge.observe(result.usage);
          if (call.script) call.script.result = result as ScriptResult;
          if (controller.signal.aborted) return;
          const text = resultText(result);
          const changed = decision.processing === 'failed' || text !== original;
          const display: Output = changed ? { text } : bash || call.result(result as T, execution);
          if (call.script && value) {
            display.scriptOutputStart = (result.details as { piNOutputStart?: number })?.piNOutputStart;
          }

          await logs.publish({ text, changed });
          deliver = () => this.deliver(id, logs, !!call.script, decision, display);
        }
      } catch (error) {
        failed = { error };
        if (life.running) life.settle();
        if (life.background) {
          const result = { content: [], details: {}, isError: true };
          // Presentation and log failures cannot overturn a committed review.
          const decision = committed ?? decide(progress.execution ?? executionFacts(kind, result, true), { result, failed: true });
          deliver = () => this.deliver(id, logs, !!call.script, decision,
            { text: 'Could not capture background tool output.' });
        }
      } finally {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        await logs.release(life, !!failed);
        const terminal = life.close();
        this.jobs.delete(id);
        charge.commit();
        if (terminal === 'deliver') deliver?.();
        else if (terminal === 'inline' || terminal === 'aborted') {
          if (terminal === 'aborted' && explicit) response.reject(aborted());
          else if (failed) response.reject(failed.error);
          else if (terminal === 'aborted' && inline && (!inline.isError || call.script)) {
            // An executor can ignore cancellation and return success. Retain
            // charges for the caller without resurrecting its output.
            response.resolve({ ...inline, isError: true, structuredContent: undefined,
              content: [{ type: 'text', text: aborted().message }], details: call.script ? { calls: [] } : {} });
          } else if (inline) response.resolve(inline);
          else response.reject(aborted());
        }
      }
    };
    const done = Promise.resolve().then(run).catch(error => {
      response.reject(error);
      console.warn('Could not deliver background tool result', error);
    });
    return response.promise;
  }

  // The producer owns the preview. Delivery only adds the verified log
  // location and the job envelope, never a second output limit.
  private deliver(id: string, logs: JobLog, script: boolean, decision: ToolDecision,
    { text, truncated = false, withLocation, scriptOutputStart = 0 }: Output) {
    const fullOutputPath = logs.publishedPath();
    const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f]/g, '');
    const location = fullOutputPath ? `Full output: ${fullOutputPath}` : 'Could not save the full output.';
    let display = clean(withLocation ? withLocation(location) : text);
    const bodyEnd = display.length;
    if (truncated && !withLocation) {
      display += script && fullOutputPath ? scriptLogFooter(fullOutputPath) : '\n\n' + location;
    }
    this.completed(id, `<background-result id="${id}">\n${display}\n</background-result>`, {
      // A reviewed replacement may omit the log link but cannot erase
      // the native cut. A failed review has no delivered tool body.
      text: display, fullOutputPath, decision,
      truncated: truncated || (decision.processing !== 'failed' && decision.execution.truncated === true),
      scriptOutput: script ? [scriptOutputStart, bodyEnd] : undefined,
    });
  }
}
