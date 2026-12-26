// Adapt Pi's command, progress and structured result to a session-owned wait.
import type { FileHandle } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { createBashToolDefinition, createLocalBashOperations, DEFAULT_MAX_BYTES, truncateTail, type AgentToolResult,
  type BashToolDetails, type BashToolInput, type BashToolOptions, type ExtensionToolContext } from './pi-compat.ts';
import { writeChunk, SteerLog } from './bash-capture.ts';
import type { ForegroundJobs } from './foreground-jobs.ts';
import { launchDetails, launchText, truncatedMarker } from './job-events.ts';
import { saveJobLog } from './job-log.ts';
import type { Handoff } from './steer-tools.ts';
import { bashFailure, bashTimeoutStatus, executionFacts, type ExecutionFacts } from './tool-outcome.ts';

type BashLaunch = { toolCallId: string; command: string; signal?: AbortSignal; view?: (text: string) => string; handoff?: Handoff };
type BashStream = (signal: AbortSignal, onData: (chunk: Buffer) => void) => Promise<AgentToolResult<unknown>>;
// A streamed job reads a tail, not the entire file. It has a truncation
// flag, not Pi's full TruncationResult (line counts, retained text, etc.).
export type BashDetails = (BashToolDetails | {
  fullOutputPath: string;
  bashStatus: ExecutionFacts['status'];
  exitCode: number | null;
  truncation: Partial<NonNullable<BashToolDetails['truncation']>> & { truncated: boolean };
}) & { jobId?: string };
type Result = AgentToolResult<BashToolDetails | undefined>;
type Update = (value: Result) => void;
type BashWait = BashLaunch & {
  update?: Update;
  execute(signal: AbortSignal, update: Update, capture: SteerLog): Promise<Result>;
};

function commandOutput(value: unknown) {
  if (value && typeof value === 'object' && 'output' in value && typeof value.output === 'string') return value.output;
}

// One Pi configuration for direct commands, nested script calls and
// explicit jobs. Only the byte destination varies. Pi still applies the
// prefix, spawn hook, session environment, deadline and process cleanup.
export function bashExecution(cwd: string, options: BashToolOptions, maxBytes: number) {
  const operations = options.operations ?? createLocalBashOperations({ shellPath: options.shellPath });
  const native = createBashToolDefinition(cwd, { ...options, operations });
  type OnData = Parameters<typeof operations.exec>[2]['onData'];
  function withOutput(route: (onData: OnData) => OnData) {
    return createBashToolDefinition(cwd, { ...options, operations: {
      exec: (command, dir, run) => operations.exec(command, dir, { ...run, onData: route(run.onData) }),
    } });
  }

  // The foreground policy can clip a complete Pi result before Pi's own
  // spill limit. Supply its log as metadata, never by intercepting plugin
  // filesystem imports. Adopt existing native or job logs instead of copying.
  async function provideLog(result: Result, output: string, capture?: SteerLog) {
    const details = result.details;
    if (details?.fullOutputPath || details?.fullOutputError || details?.truncation?.truncated ||
        Buffer.byteLength(output) <= maxBytes) return;
    const log = capture?.log;
    const file = log ? { fullOutputPath: log } : await saveJobLog('bash', output);
    // A steer may have arrived during the write. Pin before result review.
    if (!log) capture?.observe(file);
    result.details = { ...details, ...file };
  }

  return {
    native,
    stream(id: string, params: BashToolInput, ctx: ExtensionToolContext): BashStream {
      // A job file already owns the bytes. Do not accumulate them again.
      return (signal, onData) => withOutput(() => onData).execute(id, params, signal, undefined, ctx);
    },
    async foreground(id: string, params: BashToolInput, signal: AbortSignal | undefined, update: Update,
      ctx: ExtensionToolContext, capture?: SteerLog) {
      const tool = capture ? withOutput(onData => function (this: unknown, data) {
        onData(data);
        capture.append(data, this);
      }) : native;
      let last: Result | undefined;
      try {
        const result = await tool.execute(id, params, signal, value => {
          capture?.observe(value.details);
          last = value;
          update(value);
        }, ctx);
        capture?.observe(result.details);
        const output = commandOutput(result.structuredContent);
        if (output !== undefined) await provideLog(result, output, capture);
        return result;
      } catch (error) {
        // Pi throws on deadlines/abort. The foreground policy uses the last
        // native snapshot to format that rejection, not the rendered message.
        capture?.observe();
        const block = last?.content[0];
        if (last && block?.type === 'text' && error instanceof Error && (signal?.aborted || bashTimeoutStatus(error.message))) {
          await provideLog(last, block.text, capture);
        }
        throw error;
      }
    },
  };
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

export async function startBash(jobs: ForegroundJobs,
  { execute, maxBytes, ...call }: BashLaunch & { execute: BashStream; maxBytes: number }) {
  type Capture = Awaited<ReturnType<typeof captureBash>>;
  let capture: Capture | undefined;
  const result = await jobs.run<Capture['result'] | ReturnType<typeof bashReceipt>>({
    ...call, policy: 'window',
    async execute(jobSignal, log) {
      capture = await captureBash(log!, execute, jobSignal, maxBytes);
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
    result.content[0].text = `${capture.label}\n\n${truncatedMarker}${capture.body}\nFull output: ${result.details.fullOutputPath}`;
  }
  return result;
}

export function runBash(jobs: ForegroundJobs, { execute, update, ...call }: BashWait) {
  // Pi throws on timeout. Its last progress snapshot still has the raw
  // output and the truncation flag, including a line-limited short tail.
  let last: Result | undefined;
  const capture = new SteerLog(DEFAULT_MAX_BYTES, !call.handoff || !!call.handoff.liveBashOutput);
  return jobs.run<AgentToolResult<BashDetails | undefined>>({
    ...call, capture,
    execute(jobSignal) {
      return execute(jobSignal, value => {
        last = value;
        update?.(value);
      }, capture);
    },
    receipt(id, started, path) {
      update = undefined;
      return bashReceipt(id, started, path, true);
    },
    result(result, { exitCode }) {
      // Review the structured tail, not a rendered location notice. A
      // command can print the same text, and the public job path can change.
      const output = commandOutput(result.structuredContent);
      const truncated = result.details?.truncation?.truncated;
      const reviewText = truncated && output !== undefined
        ? output + (exitCode ? `\n\nCommand exited with code ${exitCode}` : '') : undefined;
      const text = reviewText ?? result.content.map(block => block.type === 'text' ? block.text : '').join('\n');
      return { text, output, truncated, reviewText };
    },
    failure(message) {
      const block = last?.content[0];
      const output = block?.type === 'text' ? block.text : undefined;
      const truncated = last?.details?.truncation?.truncated;
      const timeout = truncated && bashTimeoutStatus(message);
      const reviewText = timeout && output !== undefined ? output + '\n\n' + timeout : undefined;
      return { text: `failed: ${reviewText ?? message}`, output, truncated, reviewText };
    },
  });
}

async function captureBash(log: { file: FileHandle; path: string }, run: BashStream, signal: AbortSignal, maxBytes: number) {
  const { file, path } = log;
  const started = performance.now();
  const stream = file.createWriteStream({ autoClose: false });
  const writer = new AbortController();
  const flushed = finished(stream).catch(error => writer.abort(error));
  let exitCode: number | undefined;
  let status: 'completed' | 'failed' | 'timed_out' = 'failed';
  let label: string;
  try {
    try {
      const result = await run(AbortSignal.any([signal, writer.signal]), function (this: unknown, data) {
        writeChunk(stream, data, this);
      });
      const facts = executionFacts('bash', result, !!result.isError);
      exitCode = facts.exitCode ?? undefined;
      if (exitCode !== undefined) status = facts.status;
      label = status + (exitCode === undefined ? '' : ` (exit code ${exitCode})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      status = bashFailure(message);
      label = 'failed: ' + message;
    }
    stream.end();
    await flushed;
    writer.signal.throwIfAborted();
    const { size } = await file.stat();
    const length = Math.min(size, maxBytes + 4);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const tail = truncateTail(buffer.toString('utf8', 0, bytesRead), { maxBytes });
    const output = stripVTControlCharacters(tail.content).replace(/[\x00-\x08\x0b-\x1f]/g, '');
    const truncated = tail.truncated || size > length;
    // Keep transport metadata separate so XML escaping can truncate only
    // the body. Both parts still go through the result filter together.
    const body = output || '(no output)';
    const result = {
      content: [{ type: 'text' as const, text: label + '\n\n' + body }],
      details: { fullOutputPath: path, exitCode: exitCode ?? null, bashStatus: status, truncation: { truncated } },
      isError: status !== 'completed',
      structuredContent: exitCode === undefined ? undefined : {
        output, truncated, full_output_path: path, exit_code: exitCode,
        wall_time_seconds: (performance.now() - started) / 1000,
      },
    };
    return { result, label, body };
  } finally {
    stream.destroy();
  }
}
