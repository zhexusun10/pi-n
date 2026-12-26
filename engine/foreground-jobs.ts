import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import type { AgentToolResult } from './pi-compat.ts';
import type { Handoff } from './steer-tools.ts';
import { JobLog, jobLogPath } from './job-log.ts';
import { ToolLifecycle, type LaunchPolicy } from './tool-lifecycle.ts';
import { truncatedMarker as marker, type JobProgress, type ScriptJob, type ScriptResult } from './job-events.ts';
import { bashFailure, decide, executionFacts, type ExecutionFacts, type ToolDecision } from './tool-outcome.ts';
import { ResultCharge, type ToolUsageSink } from './tool-usage.ts';

type Launch = { toolCallId: string; view?: (text: string) => string; script?: ScriptJob; handoff?: Handoff };
type Launched = (id: string, call: Launch & { progress: JobProgress }, started: number) => void;
// The formatter may choose a body, never an exit code or a verdict.
type Output = {
  text: string;
  scriptOutputStart?: number;
  /** Native body without presentation-only file links, before review. */
  reviewText?: string;
  truncated?: boolean;
  output?: string;
  label?: string;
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
  execute(signal: AbortSignal, log?: Awaited<ReturnType<JobLog['open']>>): Promise<T>;
  drain?(): Promise<void>;
  receipt(id: string, started: number, path?: string): T;
  result(value: T, execution: ExecutionFacts): Output;
  failure?(message: string): Output;
}

interface Running {
  command: string;
  progress: JobProgress;
  binding?: Handoff['binding'];
  life: ToolLifecycle;
  detach(reason: LaunchPolicy, queued?: boolean): void;
  stop(source: 'job' | 'shutdown'): Promise<boolean>;
}

// Leave room within the 20 KiB notification limit for the envelope.
const notificationBytes = 20000;
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const escapeXml = (text: string) => text.replace(/[&<>]/g, char => entities[char]);
function notificationTail(clean: string, header = '', clipped = false) {
  const prefix = escapeXml(header);
  const budget = notificationBytes - Buffer.byteLength(prefix);
  if (budget < 0) {
    const text = '[Job details truncated]';
    return { escaped: text, text, truncated: true };
  }
  // Escape only a tail large enough to fill the remaining budget. Never
  // truncate a status or log path to make room for command output.
  const end = clean.slice(-budget - 1);
  const escaped = escapeXml(end);
  let excess = Buffer.byteLength(escaped) - budget;
  if (excess <= 0) return {
    escaped: prefix + (clipped ? marker : '') + escaped,
    text: header + (clipped ? marker : '') + clean,
    truncated: clipped,
  };
  let offset = 0, rawOffset = 0;
  for (const char of end) {
    const encoded = entities[char] ?? char;
    offset += encoded.length;
    rawOffset += char.length;
    excess -= Buffer.byteLength(encoded);
    if (excess <= 0) break;
  }
  return { escaped: prefix + marker + escaped.slice(offset), text: header + marker + end.slice(rawOffset), truncated: true };
}

// One wait, one execution, and one terminal decision for explicit launches,
// ordinary foreground calls and calls promoted by a steer.
export class ForegroundJobs {
  private readonly jobs = new Map<string, Running>();
  private readonly launched: Launched;
  private readonly completed: Completed;
  private closed = false;
  private readonly appendUsage?: ToolUsageSink;

  constructor(launched: Launched, completed: Completed, appendUsage?: ToolUsageSink) {
    this.appendUsage = appendUsage;
    this.launched = launched;
    this.completed = completed;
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
    const aborted = () => new Error(call.script ? 'Script aborted' : 'Command aborted');
    if (this.closed || call.signal?.aborted) throw aborted();

    const id = randomBytes(8).toString('hex');
    const started = performance.now();
    const publicPath = jobLogPath(kind, id);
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
        response.reject(aborted());
      }
      return true;
    };
    const listener = call.signal && addAbortListener(call.signal, () => cancel('caller'));
    const job: Running = {
      command: call.command, life, progress, binding: call.handoff?.binding,
      detach: (reason, queued) => {
        if (reason === 'steer' && inSteerWindow) {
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
        // Scripts have no live stream. Reserve their log only if the wait
        // actually transfers, not for an inline result in the launch window.
        const stream = explicit && !call.script ? await logs.open(publicPath) : undefined;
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
          value = await call.execute(controller.signal, stream);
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
        if (route !== 'deliver') {
          inline = value;
        } else if (life.beginReview()) {
          const message = failed && (failed.error instanceof Error ? failed.error.message : String(failed.error));
          const raw: AgentToolResult<unknown> = value ?? {
            content: [{ type: 'text', text: message ?? 'Tool failed' }],
            details: call.script ? { calls: [] } : { bashStatus: bashFailure(message ?? '') }, isError: true,
          };
          const execution = executionFacts(kind, raw, !!raw.isError);
          progress.execution = execution;
          // Snapshot the native presentation before filters can mutate it.
          // Never restore original bytes after a replacement or rejection.
          const bash = !call.script && (value ? call.result(value, execution) : call.failure!(message!));
          const preview = bash && bash.reviewText !== undefined
            ? [{ type: 'text' as const, text: bash.reviewText }] : scriptPreview;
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

          const log = await logs.publish({ text, changed, failed: !!failed });
          deliver = await this.prepareDelivery(id, controller.signal, logs, !!call.script, decision, display, log);
        }
      } catch (error) {
        failed = { error };
        if (life.running) life.settle();
        if (life.background) {
          const result = { content: [], details: {}, isError: true };
          // Presentation and log failures cannot overturn a committed review.
          const decision = committed ?? decide(progress.execution ?? executionFacts(kind, result, true), { result, failed: true });
          deliver = await this.prepareDelivery(id, controller.signal, logs, !!call.script, decision,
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
          if (failed) response.reject(failed.error);
          else if (terminal === 'aborted' && inline && !inline.isError) {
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

  private async prepareDelivery(id: string, signal: AbortSignal, logs: JobLog, script: boolean, decision: ToolDecision,
    { text, truncated = false, output = text, label, scriptOutputStart = 0 }: Output, primary?: string) {
    const { verdict: status, execution: { exitCode } } = decision;
    // Output stays data inside the same envelope used for explicit jobs.
    // Keep the tail (including failure status and any full-output path).
    const code = exitCode === null ? '' : ` exit_code="${exitCode}"`;
    const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f]/g, '');
    const body = clean(label ? output : text);
    const detail = label ? clean(label) + '\n\n' : '';
    const oversized = (header: string) => detail.length > notificationBytes ||
      Buffer.byteLength(escapeXml(header + detail)) > notificationBytes;
    // Save a complete copy before clipping an oversized notification. The
    // final log identity is deliberately resolved after all asynchronous I/O.
    if (!primary && !truncated && (oversized('') || notificationTail(body, detail).truncated)) {
      await logs.saveOverflow(output);
    }
    if (signal.aborted) return;
    return () => {
      const fullOutputPath = logs.publishedPath();
      const log = primary && fullOutputPath;
      let header = log && !script ? `Full output: ${log}\n` : '';
      let display = body;
      if (detail) {
        // Preserve the status and path even for an oversized exception.
        if (oversized(header)) {
          header += status + '\n\n';
          display = detail + display;
        } else header += detail;
      }
      const bodyEnd = display.length;
      if (!log || script) {
        display += fullOutputPath ? `\n\nFull output: ${fullOutputPath}` : '\n\nCould not save the full output.';
      }
      const tail = notificationTail(display, header, !script && !!log && truncated);
      const prefix = script && (log || tail.truncated) ? `${status}\n\n` : '';
      // XML escaping can clip the model notification even when the entire
      // foreground preview still fits in the UI.
      const preview = !script && !label && !truncated && Buffer.byteLength(display) <= notificationBytes - Buffer.byteLength(header)
        ? display + (log ? `\n\nFull output: ${log}` : '') : prefix + tail.text;
      // The notification may keep only a suffix of the reviewed output.
      // Project its original boundaries into the preview, excluding our notices.
      let scriptOutput: CompletedOutput['scriptOutput'];
      if (script) {
        const shift = preview.length - display.length;
        const start = Math.max(prefix.length + (tail.truncated ? marker.length : 0), shift + scriptOutputStart);
        scriptOutput = [start, Math.max(start, shift + bodyEnd)];
      }
      this.completed(id, `<background-result id="${id}" status="${status}"${code}>\n${prefix}${tail.escaped}\n</background-result>`, {
        text: preview, fullOutputPath, scriptOutput,
        decision, truncated: truncated || tail.truncated,
      });
    };
  }
}
