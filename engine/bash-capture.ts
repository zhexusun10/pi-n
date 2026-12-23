// The timeout plugin supplies a streaming Bash executor, not a job registry.
// Capture bytes once under the same launch/stop owner as Code Mode.
import { createWriteStream, fstatSync, openSync, type WriteStream } from 'node:fs';
import { lstat, unlink, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { createBashToolDefinition, createLocalBashOperations, truncateTail } from './pi-compat.ts';
import { adoptSpill, followSpill, replaceLog, reserveLog, sameLog, type LogIdentity } from './job-log.ts';
import { bashFailure } from './tool-outcome.ts';

type PluginStart = import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs['start'];
export type BashArguments = Parameters<PluginStart>;
const budget = 20 * 1024;

// The job signal identifies one execution even for parallel calls with the
// same model ID. Tap raw bytes before Pi decodes and clips progress snapshots.
const captures = new WeakMap<AbortSignal, SteerLog>();

// Only Pi's native executor can nominate a spill. Never read or unlink a
// path from tool_result, a display string or a replacement tool.
export const capturingBash: typeof createBashToolDefinition = (cwd, options) => {
  const operations = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
  const tool = createBashToolDefinition(cwd, { ...options, operations: {
    exec(command, dir, run) {
      const capture = run.signal && captures.get(run.signal);
      if (!capture) return operations.exec(command, dir, run);
      return operations.exec(command, dir, { ...run, onData(data) {
        run.onData(data);
        capture.append(data, this);
      } });
    },
  } });
  return {
    ...tool,
    async execute(id, params, signal, update, ctx) {
      const capture = signal && captures.get(signal);
      if (!capture) return tool.execute(id, params, signal, update, ctx);
      type Result = Awaited<ReturnType<typeof tool.execute>>;
      let last: Result | undefined;
      // The plugin fills the gap between its 20 KiB limit and Pi's native
      // limit. Once promoted, that output already has a job-owned file.
      // The timeout branch of runForeground uses its last update instead.
      const claim = (result?: Result) => {
        if (!result || !capture.log || result.details?.fullOutputPath || result.details?.fullOutputError) return;
        const block = result.content[0];
        if (block?.type === 'text' && Buffer.byteLength(block.text) > budget) {
          result.details = { ...result.details, fullOutputPath: capture.log };
        }
      };
      try {
        const result = await tool.execute(id, params, signal, value => {
          capture.observe(value.details);
          last = value;
          update?.(value);
        }, ctx);
        capture.observe(result.details);
        claim(result);
        return result;
      } catch (error) {
        claim(last);
        throw error;
      }
    },
  };
};

function writeChunk(stream: WriteStream, data: Buffer, source?: unknown) {
  if (!stream.writable || stream.write(data) || !(source instanceof Readable)) return;
  source.pause();
  const resume = () => {
    stream.off('drain', resume);
    stream.off('close', resume);
    source.resume();
  };
  stream.once('drain', resume);
  stream.once('close', resume);
}

// Keep a bounded raw prefix until Pi spills. The native writer then owns
// all subsequent bytes; the job adopts that file, never a clipped preview.
export class SteerLog {
  readonly path: string;
  private readonly live: boolean;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private stream?: WriteStream;
  private reservation?: LogIdentity;
  private flushed?: Promise<boolean>;
  private linked?: Promise<boolean>;
  private native?: string;
  private failed = false;
  log?: string;

  constructor(path: string, live: boolean) {
    this.path = path;
    this.live = live;
  }

  track(signal: AbortSignal) {
    captures.set(signal, this);
  }

  observe(details?: { fullOutputPath?: string; fullOutputError?: string }) {
    if (details?.fullOutputError) this.failed = true;
    if (!details?.fullOutputPath || this.native) return;
    this.native = details.fullOutputPath;
    this.chunks = [];
    this.stream?.end();
    if (this.stream && this.log && this.reservation) {
      const source = this.native, reservation = this.reservation;
      this.linked = this.flushed!.then(async () => {
        if (!await sameLog(this.path, reservation)) return false;
        await followSpill(source, this.path);
        return true;
      }).catch(() => false);
    }
  }

  append(data: Buffer, source: unknown) {
    if (this.native || this.failed || !data.length) return;
    this.bytes += data.length;
    // Pi spills past 50 KiB. Its throttled update may not carry the path
    // until later. Do not grow a second buffer in the meantime.
    if (this.bytes > 64 * 1024) {
      this.chunks = [];
      return;
    }
    if (this.stream) writeChunk(this.stream, data, source);
    else this.chunks.push(data);
  }

  promote() {
    if (this.live && this.native) return this.log = this.native;
    if (!this.live) {
      this.reservation = reserveLog(this.path);
      return this.log = this.reservation ? this.path : undefined;
    }
    try {
      const fd = openSync(this.path, 'wx', 0o600);
      const stream = this.stream = createWriteStream(this.path, { fd });
      this.flushed = finished(stream).then(() => true, () => false);
      this.reservation = fstatSync(fd, { bigint: true });
      for (const chunk of this.chunks) stream.write(chunk);
      this.chunks = [];
      return this.log = this.path;
    } catch {
      return undefined;
    }
  }

  async discard() {
    if (this.stream && !this.stream.writableEnded) this.stream.end();
    await this.flushed;
    await this.linked;
    if (this.log && this.native && this.native !== this.log) await unlink(this.native).catch(() => {});
  }

  async close(replacement?: string) {
    if (this.stream && !this.stream.writableEnded) this.stream.end();
    const flushed = !this.flushed || await this.flushed;
    const linked = await this.linked;
    const { native, log } = this;
    if (!log || (!linked && this.reservation && !await sameLog(log, this.reservation))) {
      if (native && native !== log) await unlink(native).catch(() => {});
      return;
    }
    try {
      if (replacement !== undefined) {
        await replaceLog(log, replacement);
      } else if (native) {
        // Pi can report a pending stream as saved before its final flush.
        if (this.failed) throw new Error('Native log unavailable');
        if (linked) {
          // rename() is a no-op between names pointing at the same inode.
          const source = await lstat(native, { bigint: true });
          const owned = await sameLog(log, source);
          await unlink(native);
          if (!owned) return;
        } else await adoptSpill(native, log);
      } else if (!flushed || this.failed || this.bytes > 64 * 1024) {
        throw new Error('Incomplete log');
      } else if (!this.live) {
        await replaceLog(log, Buffer.concat(this.chunks));
      } else if ((await lstat(log)).size !== this.bytes) {
        throw new Error('Incomplete log');
      }
      return log;
    } catch {
      if (this.reservation && await sameLog(log, this.reservation)) await unlink(log).catch(() => {});
    } finally {
      this.chunks = [];
      if (native && native !== log && (replacement !== undefined || this.failed)) await unlink(native).catch(() => {});
    }
  }
}

export async function captureBash(log: { file: FileHandle; path: string }, run: BashArguments[2], signal: AbortSignal) {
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
      const value = result.structuredContent;
      if (value && typeof value === 'object' && 'exit_code' in value && typeof value.exit_code === 'number') {
        exitCode = value.exit_code;
      }
      if (!result.isError && exitCode === 0) status = 'completed';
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
    const length = Math.min(size, budget + 4);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const tail = truncateTail(buffer.toString('utf8', 0, bytesRead), { maxBytes: budget });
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
