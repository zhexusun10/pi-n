// The timeout plugin supplies a streaming Bash executor, not a job registry.
// Capture bytes once under the same launch/stop owner as Code Mode.
import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { truncateTail } from './pi-compat.ts';
import { bashFailure } from './tool-outcome.ts';

type PluginStart = import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs['start'];
export type BashArguments = Parameters<PluginStart>;
const budget = 20 * 1024;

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
        if (!stream.writable || stream.write(data) || !(this instanceof Readable)) return;
        this.pause();
        stream.once('drain', () => this.resume());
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
