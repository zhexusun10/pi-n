// Keep a steerable command's live bytes and native spill under a single log identity.
import { createWriteStream, fstatSync, openSync, type WriteStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { followSpill, JobLog, trackLog, type LogSource, type TrackedLog } from './job-log.ts';

export function writeChunk(stream: WriteStream, data: Buffer, source?: unknown) {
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
export class SteerLog extends JobLog {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private stream?: WriteStream;
  private flushed?: Promise<boolean>;
  private linked?: Promise<TrackedLog | undefined>;
  private failed = false;

  constructor(maxBytes: number, live: boolean) {
    super('bash', live);
    this.maxBytes = maxBytes;
  }

  observe(details?: { fullOutputPath?: string; fullOutputError?: string }) {
    if (details?.fullOutputError) this.failed = true;
    if (this.spill) {
      // Retry only an as-yet unopened stream, never a lost identity.
      this.spill.pin();
      return;
    }
    if (!details?.fullOutputPath) return;
    this.spill = trackLog(details.fullOutputPath);
    this.chunks = [];
    this.stream?.end();
    if (this.flushed && this.receipt) {
      const source = this.spill, reservation = this.receipt;
      this.linked = this.flushed.then(() => followSpill(source, reservation))
        .then(linked => this.receipt = linked).catch(() => undefined);
    }
  }

  append(data: Buffer, source: unknown) {
    if (this.spill || this.failed || !data.length) return;
    this.bytes += data.length;
    // Past the executor's spill limit a throttled update may not carry
    // the file yet. Do not grow a second buffer while waiting.
    if (this.bytes > this.maxBytes) {
      this.chunks = [];
      return;
    }
    if (this.stream) writeChunk(this.stream, data, source);
    else this.chunks.push(data);
  }

  override promote(path: string) {
    if (!this.live || this.spill) {
      // Never advertise a path Pi hasn't opened yet. Reserve the job
      // name instead and adopt the stream after the executor closes it.
      if (this.live && this.spill?.pin()) this.receipt = this.spill;
      return super.promote(path);
    }
    try {
      const fd = openSync(path, 'wx', 0o600);
      const stream = this.stream = createWriteStream(path, { fd });
      this.flushed = finished(stream).then(() => true, () => false);
      this.receipt = trackLog(path, fstatSync(fd, { bigint: true }));
      for (const chunk of this.chunks) stream.write(chunk);
      this.chunks = [];
      return this.log;
    } catch {
      return undefined;
    }
  }

  protected override async flush(): Promise<LogSource> {
    if (this.stream && !this.stream.writableEnded) this.stream.end();
    const flushed = !this.flushed || await this.flushed;
    const linked = await this.linked;
    if (this.failed) return 'invalid';
    if (this.spill) {
      // A hard link already exposes the complete native file at the receipt.
      return linked || this.spill === this.receipt ? 'receipt' : 'spill';
    }
    if (!flushed || this.bytes > this.maxBytes) return 'invalid';
    if (!this.live) return Buffer.concat(this.chunks);
    if (!this.receipt || (await lstat(this.receipt.path)).size !== this.bytes) return 'invalid';
    return 'receipt';
  }
}
