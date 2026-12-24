import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { lstat, open, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ScriptJob, ScriptResult } from './codemode-background.ts';
import type { AgentToolResult } from './pi-compat.ts';
import type { TimeoutTool } from './bash-timeout.ts';
import type { Handoff } from './steer-tools.ts';
import { captureBash, SteerLog, type BashArguments } from './bash-capture.ts';
import { adoptSpill, jobLogPath, replaceLog, reserveLog, scriptSpill, trackLog, type TrackedLog } from './job-log.ts';
import { ToolLifecycle, type LaunchPolicy } from './tool-lifecycle.ts';
import { launchDetails, launchText, type JobProgress } from './job-events.ts';
import { bashFailure, decide, executionFacts, type ToolDecision } from './tool-outcome.ts';
import { ResultCharge, type ToolUsageSink } from './tool-usage.ts';

type Execute = TimeoutTool['execute'];
type Result = Awaited<ReturnType<Execute>>;

type Launch = { toolCallId: string; view?: (text: string) => string; script?: ScriptJob; handoff?: Handoff };
type Launched = (id: string, call: Launch & { progress: JobProgress }, started: number) => void;
// The formatter may choose a body, never an exit code or a verdict.
type Output = {
  text: string;
  truncated?: boolean;
  output?: string;
  label?: string;
};
export type CompletedOutput = {
  text: string;
  fullOutputPath?: string;
  truncated: boolean;
  decision: ToolDecision;
};
type Completed = (id: string, content: string, result: CompletedOutput) => void;

function resultText(result: AgentToolResult<unknown>) {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
}

function withoutBashFooter(text: string) {
  const footer = text.lastIndexOf('\n\n[Output truncated; showing tail. ');
  if (footer < 0) return text;
  const end = text.indexOf('\n\n', footer + 2);
  return text.slice(0, footer) + (end < 0 ? '' : text.slice(end));
}

function bashReceipt(id: string, started: number, path: string | undefined, steered: boolean) {
  const output = launchText('bash', id, path, steered);
  return {
    content: [{ type: 'text' as const, text: output }],
    details: { ...launchDetails(id), fullOutputPath: path },
    structuredContent: { job_id: id, output, exit_code: null, truncated: false,
      ...(path ? { full_output_path: path } : {}), wall_time_seconds: (performance.now() - started) / 1000 },
  };
}

interface ForegroundCall<T> extends Launch {
  command: string;
  signal?: AbortSignal;
  policy?: LaunchPolicy;
  execute(signal: AbortSignal, log?: { file: FileHandle; path: string }, capture?: SteerLog): Promise<T>;
  drain?(): Promise<void>;
  receipt(id: string, started: number, path?: string): T;
  result(value: T): Output;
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

// Leave room within the plugin's 20 KiB notification limit for the envelope.
const notificationBytes = 20000;
const marker = '[Output truncated; showing tail]\n';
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
    const guarded = !call.script && !!call.handoff && !call.handoff.liveBashOutput;
    const publicPath = jobLogPath(kind, id);
    const path = explicit && guarded ? jobLogPath(kind) : publicPath;
    const controller = new AbortController();
    let capture = explicit || call.script ? undefined : new SteerLog(path, !guarded);
    let reservation: TrackedLog | undefined;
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
        if (capture) {
          const log = capture;
          log.promote();
          progress.outputPath = () => log.currentPath();
        } else {
          reservation ??= reserveLog(publicPath);
          progress.outputPath = reservation?.currentPath;
        }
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
      let file: FileHandle | undefined;
      // Guarded Bash and truncated scripts both hand off a private file.
      // Only the script preview carries a footer that must be removed.
      let spill: (TrackedLog & { footer?: string }) | undefined;
      let inline: T | undefined;
      let deliver: (() => void) | undefined;
      let reviewing = false;
      let failed: { error: unknown } | undefined;
      let committed: ToolDecision | undefined;
      try {
        if (controller.signal.aborted) throw aborted();
        // Scripts have no live stream. Reserve their log only if the wait
        // actually transfers, not for an inline result in the launch window.
        if (explicit && !call.script) {
          file = await open(path, 'wx+', 0o600);
          // captureBash destroys its stream before review, so take the
          // identity while the handle still belongs to this job.
          const output = trackLog(path, await file.stat({ bigint: true }));
          if (guarded) spill = output;
          else reservation = output;
          if (controller.signal.aborted) throw aborted();
        }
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
          value = await call.execute(controller.signal, file && { file, path }, capture);
        } catch (error) { failed = { error }; }
        const route = life.settle();
        // After handoff the caller owns only a receipt. Reclaim Pi's raw
        // spill even if shutdown wins during child cleanup or result review.
        if (life.transferred && call.script && value) {
          spill = scriptSpill(value.details, resultText(value), publicPath);
        }
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        charge.observe(value?.usage);
        await call.drain?.();
        charge.observe(value?.usage);
        if (route !== 'deliver') {
          inline = value;
        } else if (!controller.signal.aborted) {
          reviewing = true;
          const message = failed && (failed.error instanceof Error ? failed.error.message : String(failed.error));
          const raw: AgentToolResult<unknown> = value ?? {
            content: [{ type: 'text', text: message ?? 'Tool failed' }],
            details: call.script ? { calls: [] } : { bashStatus: bashFailure(message ?? '') }, isError: true,
          };
          const execution = executionFacts(kind, raw, !!raw.isError);
          progress.execution = execution;
          // Snapshot the native presentation before filters can mutate it.
          // Never restore original bytes after a replacement or rejection.
          const bash = !call.script && (value ? call.result(value) : call.failure!(message!));
          // A foreground path is temporary. Remove its footer before review:
          // Planner maps paths to relative names, which is not a body edit.
          if (bash && !explicit && bash.truncated) {
            raw.content = raw.content.map(block => block.type === 'text'
              ? { ...block, text: withoutBashFooter(block.text) } : block);
            bash.text = withoutBashFooter(bash.text);
          }
          if (spill?.footer) {
            const { footer } = spill;
            raw.content = raw.content.map(block => block.type === 'text'
              ? { ...block, text: block.text.replace(footer, '') } : block);
          }
          const original = resultText(raw);
          const { result, decision } = finalize ? await finalize(raw, controller.signal, execution) : {
            result: raw, decision: decide(execution, { result: raw, failed: false }),
          };
          committed = decision;
          charge.observe(result.usage);
          if (call.script) call.script.result = result as ScriptResult;
          if (controller.signal.aborted) return;
          const text = resultText(result);
          const changed = decision.processing === 'failed' || text !== original;
          const display: Output = changed ? { text } : bash || call.result(result as T);

          let log = reservation?.path;
          try {
            if (file) {
              await file.close();
              file = undefined;
            }
            if (capture) {
              log = await capture.close(changed ? text : undefined);
              capture = undefined;
            } else if (reservation) {
              if (changed || (call.script && !spill)) {
                await replaceLog(reservation, text);
              } else if (failed) {
                // captureBash returns command failures; only capture itself threw.
                await reservation.remove();
                log = undefined;
              } else if (spill) {
                await adoptSpill(spill, reservation);
                spill = undefined;
              } else if (!await reservation.owns()) log = undefined;
            }
          } catch {
            // A failed handoff (e.g. a Windows lock on the public name) must
            // not delete the only complete copy. Prefer the native spill, then
            // a reservation that still owns its content; release an empty
            // placeholder otherwise. Never fall back to the unfiltered original
            // when a replacement (review-filtered text) was requested.
            if (!changed && spill && await spill.owns()) {
              await reservation?.remove();
              log = spill.path;
              spill = undefined;
            } else if (!changed && reservation && await reservation.owns()
                && (await lstat(reservation.path).catch(() => undefined))?.size) {
              log = reservation.path;
            } else {
              await reservation?.remove();
              log = undefined;
            }
          }

          deliver = await this.prepareDelivery(id, controller.signal, !!call.script, decision, display, log);
        }
      } catch (error) {
        failed = { error };
        if (life.running) life.settle();
        if (life.background) {
          const result = { content: [], details: {}, isError: true };
          // Presentation and log failures cannot overturn a committed review.
          const decision = committed ?? decide(progress.execution ?? executionFacts(kind, result, true), { result, failed: true });
          deliver = await this.prepareDelivery(id, controller.signal, !!call.script, decision,
            { text: 'Could not capture background tool output.' });
        }
      } finally {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        if (capture) await capture.discard();
        if (file) {
          await file.close().catch(() => {});
          if (!life.transferred && (controller.signal.aborted || failed)) {
            await (spill ?? reservation)?.remove();
          }
        }
        if (spill && life.transferred) await spill.remove();
        // A quiet stop while the job is still running keeps the empty log the
        // launch receipt points to. Cancellation during result review releases
        // the temporary placeholder instead of retaining a second file.
        if (life.transferred && controller.signal.aborted && reviewing && (call.script || guarded)) await reservation?.remove();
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

  private async prepareDelivery(id: string, signal: AbortSignal, script: boolean, decision: ToolDecision,
    { text, truncated = false, output = text, label }: Output, log?: string) {
    const { verdict: status, execution: { exitCode } } = decision;
    // Output stays data inside the same envelope used for explicit jobs.
    // Keep the tail (including failure status and any full-output path).
    const code = exitCode === null ? '' : ` exit_code="${exitCode}"`;
    const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f]/g, '');
    let header = log && !script ? `Full output: ${log}\n` : '';
    let display = clean(label ? output : text);
    if (label) {
      const detail = clean(label) + '\n\n';
      // A custom executor can throw an arbitrarily large message. Reserve
      // just the status and path in that case; trim the exception with stdout.
      if (detail.length > notificationBytes || Buffer.byteLength(escapeXml(header + detail)) > notificationBytes) {
        header += status + '\n\n';
        display = detail + display;
      } else header += detail;
    }
    if (log && script) display += `\n\nFull output: ${log}`;
    let tail = notificationTail(display, header, !script && !!log && truncated);
    let fullOutputPath = log;
    if (tail.truncated && !truncated && !log) {
      // The script's native budget or XML escaping can exceed the notification
      // limit. Save the original before publishing completion if Pi hasn't.
      const path = jobLogPath(script ? 'codemode' : 'bash');
      try {
        await writeFile(path, output, { flag: 'wx', mode: 0o600 });
        fullOutputPath = path;
      } catch { /* Report only the final log outcome below. */ }
    }
    if (!log) {
      display += fullOutputPath ? `\n\nFull output: ${fullOutputPath}` : '\n\nCould not save the full output.';
      tail = notificationTail(display, header);
    }
    // Keep the job stoppable until its log is ready, including during shutdown.
    if (signal.aborted && fullOutputPath && !log) await unlink(fullOutputPath).catch(() => {});
    if (signal.aborted) return;
    const prefix = script && (log || tail.truncated) ? `${status}\n\n` : '';
    // XML escaping can clip the model notification even when the entire
    // foreground preview still fits in the UI.
    const preview = !script && !label && !truncated && Buffer.byteLength(display) <= notificationBytes - Buffer.byteLength(header)
      ? display + (log ? `\n\nFull output: ${log}` : '') : prefix + tail.text;
    return () => this.completed(id, `<background-result id="${id}" status="${status}"${code}>\n${prefix}${tail.escaped}\n</background-result>`, {
      text: preview, fullOutputPath,
      decision, truncated: truncated || tail.truncated,
    });
  }

  async startBash(call: Launch, [input, signal, execute]: BashArguments) {
    type Capture = Awaited<ReturnType<typeof captureBash>>;
    let capture: Capture | undefined;
    const result = await this.run<Capture['result'] | ReturnType<typeof bashReceipt>>({
      ...call, command: input.command, signal, policy: 'window',
      async execute(jobSignal, log) {
        capture = await captureBash(log!, execute, jobSignal);
        return capture.result;
      },
      receipt: (id, started, path) => bashReceipt(id, started, path, false),
      result(value) {
        const { details } = value;
        if ('jobId' in details || !capture) throw new Error('A receipt cannot settle a job');
        return { truncated: details.truncation.truncated, text: value.content[0].text, label: capture.label, output: capture.body };
      },
      failure: message => ({ text: message }),
    });
    // Inline results bypass the delivery envelope. Decorate them only here.
    if (capture && result === capture.result && capture.result.details.truncation.truncated) {
      result.content[0].text = `${capture.label}\n\n${marker}${capture.body}\nFull output: ${result.details.fullOutputPath}`;
    }
    return result;
  }

  runBash(execute: Execute, ...[toolCallId, params, signal, update, ctx, view, handoff]:
    [...Parameters<Execute>, view?: (text: string) => string, handoff?: Handoff]) {
    // Pi throws on timeout. Its last progress snapshot still has the raw
    // output and the truncation flag, including a line-limited short tail.
    let last: Result | undefined;
    return this.run<Result>({
      toolCallId, command: params.command, signal, view, handoff,
      execute(jobSignal, _log, capture) {
        capture?.track(jobSignal);
        return execute(toolCallId, params, jobSignal, value => {
          last = value;
          update?.(value);
        }, ctx);
      },
      receipt(id, started, path) {
        update = undefined;
        return bashReceipt(id, started, path, true);
      },
      result(result) {
        const value = result.structuredContent;
        return {
          text: result.content.map(block => block.type === 'text' ? block.text : '').join('\n'),
          truncated: result.details?.truncation?.truncated,
          output: value && typeof value === 'object' && 'output' in value && typeof value.output === 'string' ? value.output : undefined,
        };
      },
      failure(message) {
        const block = last?.content[0];
        return {
          text: `failed: ${message}`,
          truncated: last?.details?.truncation?.truncated, output: block?.type === 'text' ? block.text : undefined,
        };
      },
    });
  }
}
