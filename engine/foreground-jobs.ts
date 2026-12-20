import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { open, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { join } from './bash-output-path.mjs';
import type { ScriptJob, ScriptResult } from './codemode-background.ts';
import type { AgentToolResult, TimeoutTool } from './pi-compat.ts';
import type { Finalize } from './steer-tools.ts';

type Execute = TimeoutTool['execute'];
type Result = Awaited<ReturnType<Execute>>;

type Launch = { toolCallId: string; view?: (text: string) => string; script?: ScriptJob; fullOutputPath?: string };
type Launched = (id: string, call: Launch, started: number) => void;
type Output = {
  text: string;
  status: 'completed' | 'failed' | 'timed_out';
  exitCode?: number;
  truncated?: boolean;
  output?: string;
};
type Completed = (id: string, content: string, result: {
  text: string;
  fullOutputPath?: string;
  truncated: boolean;
  exitCode: number | null;
  status: Output['status'];
}) => void;

interface ForegroundCall<T> extends Launch {
  command: string;
  signal?: AbortSignal;
  execute(signal: AbortSignal): Promise<T>;
  drain?(): Promise<void>;
  receipt(id: string, started: number): T;
  result(value: T): Output;
  failure?(message: string): Output;
}

interface Running {
  command: string;
  log?: string;
  background(): void;
  stop(): Promise<void>;
  signal: AbortSignal;
}

// Leave room within the plugin's 20 KiB notification limit for the envelope.
function notificationTail(clean: string) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  // Scripts can opt into a much larger output budget. Escape only the part
  // that could fit, plus one character to force truncation when necessary.
  const end = clean.slice(-20001);
  const escaped = end.replace(/[&<>]/g, char => entities[char]);
  let excess = Buffer.byteLength(escaped) - 20000;
  if (excess <= 0) return { escaped, text: clean, truncated: false };
  let offset = 0, rawOffset = 0;
  for (const char of end) {
    const encoded = entities[char] ?? char;
    offset += encoded.length;
    rawOffset += char.length;
    excess -= Buffer.byteLength(encoded);
    if (excess <= 0) break;
  }
  const marker = '[Output truncated; showing tail]\n';
  return { escaped: marker + escaped.slice(offset), text: marker + end.slice(rawOffset), truncated: true };
}

// Preserve the foreground tool's output capture, timeout and workspace operations.
// Only the owner of the wait and cancellation changes when a steer arrives.
export class ForegroundJobs {
  private readonly foreground = new Set<Running>();
  private readonly background = new Map<string, Running>();

  private readonly launched: Launched;
  private readonly completed: Completed;
  readonly promote?: (callId: string) => Finalize;
  private readonly preparing = new Set<string>();
  private closed = false;
  private readonly cancelledUsage?: (usage: NonNullable<ScriptResult['usage']>) => void;

  constructor(launched: Launched, completed: Completed, promote?: (callId: string) => Finalize,
    cancelledUsage?: (usage: NonNullable<ScriptResult['usage']>) => void) {
    this.cancelledUsage = cancelledUsage;
    this.launched = launched;
    this.completed = completed;
    this.promote = promote;
  }

  steer(pending?: ReadonlySet<string>) {
    // Remember just this snapshot, never future calls or another turn's IDs.
    if (pending) for (const id of pending) this.preparing.add(id);
    for (const job of this.foreground) job.background();
  }

  endTurn() {
    this.preparing.clear();
  }

  list() {
    return Array.from(this.background, ([id, job]) =>
      `${id}: ${JSON.stringify(job.command.slice(0, 200))}${job.log ? '\n' + job.log : ''}`);
  }

  stop(id: string) {
    const job = this.background.get(id);
    if (!job) return undefined;
    if (job.signal.aborted) return Promise.resolve(false);
    return job.stop().then(() => true);
  }

  async shutdown() {
    this.closed = true;
    const promoted = [...this.background.keys()];
    await Promise.all([...this.foreground, ...this.background.values()].map(job => job.stop()));
    return promoted;
  }

  // A script produces one filtered result, not a stream of Bash output.
  // Its 500 ms inline window ends in exactly one result or one receipt.
  async startScript(script: ScriptJob, signal: AbortSignal | undefined,
    execute: (signal: AbortSignal) => Promise<ScriptResult>,
    receipt: (id: string, log: string) => ScriptResult): Promise<ScriptResult> {
    if (this.closed || signal?.aborted) throw new Error('Script aborted');
    const id = randomBytes(8).toString('hex');
    const path = join(tmpdir(), `pi-bash-${id}.log`);
    const controller = new AbortController();
    const response = Promise.withResolvers<ScriptResult>();
    const started = performance.now();
    let launched = false;
    const cancel = () => {
      controller.abort();
      if (!launched) response.reject(new Error('Script aborted'));
    };
    const listener = signal && addAbortListener(signal, cancel);
    const job: Running = {
      command: `codemode ${script.toolCallId}`, log: path, signal: controller.signal,
      // Explicit scripts already have their own handoff timer.
      background() {},
      stop: async () => { cancel(); await done; },
    };
    this.foreground.add(job);
    const done = Promise.resolve().then(async () => {
      let file: Awaited<ReturnType<typeof open>> | undefined;
      let timer: NodeJS.Timeout | undefined;
      let display: Output;
      try {
        // Track the launch before opening its log so shutdown also waits for
        // in-flight file creation, even when no script was started.
        if (controller.signal.aborted) return;
        file = await open(path, 'wx', 0o600);
        if (controller.signal.aborted) return;
        timer = setTimeout(() => {
          if (controller.signal.aborted) return;
          listener?.[Symbol.dispose]();
          launched = true;
          this.foreground.delete(job);
          this.background.set(id, job);
          this.launched(id, { toolCallId: script.toolCallId, script, fullOutputPath: path }, started);
          response.resolve(receipt(id, path));
        }, 500);
        const result = await execute(controller.signal);
        if (controller.signal.aborted) {
          // No receipt or completion will carry pre-launch model usage.
          if (!launched && result.usage) this.cancelledUsage?.(result.usage);
          return;
        }
        if (!launched) return response.resolve(result);
        const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
        await file.writeFile(text);
        display = { text, status: result.isError ? 'failed' : 'completed', truncated: !!result.details?.fullOutputPath };
      } catch (error) {
        if (!launched) return response.reject(error);
        display = { text: 'Could not capture background script output.', status: 'failed' };
      } finally {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        if (file) {
          await file.close().catch(() => {});
          if (!launched) await unlink(path).catch(() => {});
        }
        this.foreground.delete(job);
        if (controller.signal.aborted) this.background.delete(id);
      }
      // Delivery failures belong to the RPC owner. Never turn one into a
      // second notification or release the lease before closing the log.
      await this.finish(id, controller.signal, true, display, path);
    }).catch(error => console.warn('Could not deliver background script result', error));
    // A fast script has no public log. Finish its cleanup before returning;
    // cancellation still rejects promptly while shutdown drains the job.
    return response.promise.finally(() => {
      if (!launched && !controller.signal.aborted) return done;
    });
  }

  async run<T extends AgentToolResult<unknown>>(call: ForegroundCall<T>): Promise<T> {
    const { signal } = call;
    if (signal?.aborted) return call.execute(signal);
    const controller = new AbortController();
    const abort = signal && addAbortListener(signal, () => controller.abort(signal.reason));
    const receipt = Promise.withResolvers<T>();
    const started = performance.now();
    let id: string | undefined;
    let finalize: Finalize | undefined;
    const job: Running = {
      command: call.command,
      signal: controller.signal,
      background: () => {
        if (controller.signal.aborted || id) return;
        abort?.[Symbol.dispose]();
        id = randomBytes(8).toString('hex');
        this.foreground.delete(job);
        this.background.set(id, job);
        finalize = this.promote?.(call.toolCallId);
        this.launched(id, call, started);
        receipt.resolve(call.receipt(id, started));
      },
      stop: async () => {
        controller.abort();
        await done.catch(() => {});
      },
    };
    this.foreground.add(job);
    // Commit the delivery path in the same callback that observes the result.
    // A later finally() leaves a microtask in which steer can claim a finished job.
    const settle = async (value: AgentToolResult<unknown>, output: () => Output, errorText?: string) => {
      abort?.[Symbol.dispose]();
      this.foreground.delete(job);
      if (!id) return;
      // Only a detached script holds an RPC lease through child cleanup. A
      // finished foreground script must not be claimable during that wait.
      if (call.drain) await call.drain();
      if (controller.signal.aborted) {
        this.background.delete(id);
        return;
      }
      let display = output();
      if (finalize) {
        try {
          const filtered = await finalize(value, controller.signal);
          if (call.script) call.script.result = filtered as ScriptJob['result'];
          const text = filtered.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
          // Compare text as well as array identity: middleware can edit blocks
          // in place. Never spill the original structured output after filtering.
          if (filtered.content !== value.content || text !== (errorText ?? display.text)) {
            display = { ...display, text, output: text };
          }
          if (!!filtered.isError !== !!value.isError) display.status = filtered.isError ? 'failed' : 'completed';
        } catch {
          // Keep the charge like an explicit launch, but never publish the
          // unfiltered text, images or metadata on a pipeline failure.
          if (call.script) call.script.result = { content: [], details: { calls: [] }, isError: true, usage: value.usage };
          display = { text: 'Could not process the background tool result.', status: 'failed' };
        }
      }
      return this.finish(id, controller.signal, !!call.script, display);
    };
    const done = Promise.resolve().then(() => call.execute(controller.signal)).then(async result => {
      await settle(result, () => call.result(result));
      return result;
    }, async error => {
      const message = error instanceof Error ? error.message : String(error);
      await settle({ content: [{ type: 'text', text: message }], details: {}, isError: true }, () =>
        call.failure?.(message) ?? { text: `failed: ${message}`, status: 'failed' }, message);
      throw error;
    });
    if (this.preparing.delete(call.toolCallId)) job.background();
    return Promise.race([done, receipt.promise]);
  }

  private async finish(id: string, signal: AbortSignal, script: boolean,
    { text, status, exitCode, truncated = false, output = text }: Output, log?: string) {
    // Output stays data inside the same envelope used for explicit jobs.
    // Keep the tail (including failure status and any full-output path).
    const code = exitCode === undefined ? '' : ` exit_code="${exitCode}"`;
    let display = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f]/g, '');
    if (log) display += `\n\nFull output: ${log}`;
    let tail = notificationTail(display);
    let fullOutputPath = log;
    if (tail.truncated && !truncated && !log) {
      // The script's native budget or XML escaping can exceed the notification
      // limit. Save the original before publishing completion if Pi hasn't.
      const path = join(tmpdir(), `pi-bash-${randomBytes(8).toString('hex')}.log`);
      try {
        await writeFile(path, output, { flag: 'wx', mode: 0o600 });
        fullOutputPath = path;
        display += `\n\nFull output: ${path}`;
      } catch {
        display += '\n\nCould not save the full output.';
      }
      tail = notificationTail(display);
    }
    // Keep the job stoppable until its log is ready, including during shutdown.
    if (signal.aborted && fullOutputPath && !log) await unlink(fullOutputPath).catch(() => {});
    this.background.delete(id);
    if (signal.aborted) return;
    const prefix = script && (log || tail.truncated) ? `${status}\n\n` : '';
    this.completed(id, `<background-result id="${id}"${code}>\n${prefix}${tail.escaped}\n</background-result>`, {
      text: script ? prefix + tail.text : display, fullOutputPath,
      exitCode: exitCode ?? null, status, truncated: truncated || tail.truncated,
    });
  }

  runBash(execute: Execute, ...[toolCallId, params, signal, update, ctx, view]: [...Parameters<Execute>, view?: (text: string) => string]) {
    // Pi throws on timeout. Its last progress snapshot still has the raw
    // output and the truncation flag, including a line-limited short tail.
    let last: Result | undefined;
    return this.run<Result>({
      toolCallId, command: params.command, signal, view,
      execute: jobSignal => execute(toolCallId, params, jobSignal, value => {
        last = value;
        update?.(value);
      }, ctx),
      receipt(id, started) {
        update = undefined;
        const output = `Started background bash job ${id}. You will be resumed automatically with the output when the command exits.\nThe command moved to the background because a new user instruction arrived.`;
        const details = { jobId: id, bashStatus: 'background' };
        return {
          content: [{ type: 'text', text: output }],
          details,
          structuredContent: { job_id: id, output, exit_code: null, truncated: false, wall_time_seconds: (performance.now() - started) / 1000 },
        };
      },
      result(result) {
        const value = result.structuredContent;
        const code = value && typeof value === 'object' && 'exit_code' in value ? value.exit_code : undefined;
        return {
          text: result.content.map(block => block.type === 'text' ? block.text : '').join('\n'),
          status: result.isError || (typeof code === 'number' && code !== 0) ? 'failed' : 'completed',
          exitCode: typeof code === 'number' ? code : undefined, truncated: result.details?.truncation?.truncated,
          output: value && typeof value === 'object' && 'output' in value && typeof value.output === 'string' ? value.output : undefined,
        };
      },
      failure(message) {
        const block = last?.content[0];
        return {
          text: `failed: ${message}`,
          status: /(?:^|\n)(?:Default timeout: )?Command timed out after [^\n]+$/.test(message) ? 'timed_out' : 'failed',
          truncated: last?.details?.truncation?.truncated, output: block?.type === 'text' ? block.text : undefined,
        };
      },
    });
  }
}
