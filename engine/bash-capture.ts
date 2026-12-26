// Keep a steerable command's live bytes and native spill under a single log identity.
import { createWriteStream, fstatSync, openSync, type WriteStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { adoptSpill, followSpill, replaceLog, reserveLog, trackLog, type TrackedLog } from './job-log.ts';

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
export class SteerLog {
  private readonly maxBytes: number;
  private readonly live: boolean;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private stream?: WriteStream;
  private reservation?: TrackedLog;
  private flushed?: Promise<boolean>;
  private linked?: Promise<TrackedLog | undefined>;
  private native?: TrackedLog;
  private failed = false;

  get log() { return this.reservation?.path; }
  currentPath() { return this.reservation?.currentPath(); }

  constructor(maxBytes: number, live: boolean) {
    this.maxBytes = maxBytes;
    this.live = live;
  }

  observe(details?: { fullOutputPath?: string; fullOutputError?: string }) {
    if (details?.fullOutputError) this.failed = true;
    if (this.native) {
      // Retry only an as-yet unopened stream, never a lost identity.
      this.native.pin();
      return;
    }
    if (!details?.fullOutputPath) return;
    this.native = trackLog(details.fullOutputPath);
    this.chunks = [];
    this.stream?.end();
    if (this.flushed && this.reservation) {
      const source = this.native, reservation = this.reservation;
      this.linked = this.flushed.then(() => followSpill(source, reservation))
        .then(linked => this.reservation = linked).catch(() => undefined);
    }
  }

  append(data: Buffer, source: unknown) {
    if (this.native || this.failed || !data.length) return;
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

  promote(path: string) {
    if (!this.live || this.native) {
      // Never advertise a path Pi hasn't opened yet. Reserve the job
      // name instead and adopt the stream after the executor closes it.
      this.reservation = this.live && this.native?.pin() ? this.native : reserveLog(path);
      return this.currentPath();
    }
    try {
      const fd = openSync(path, 'wx', 0o600);
      const stream = this.stream = createWriteStream(path, { fd });
      this.flushed = finished(stream).then(() => true, () => false);
      this.reservation = trackLog(path, fstatSync(fd, { bigint: true }));
      for (const chunk of this.chunks) stream.write(chunk);
      this.chunks = [];
      return this.log;
    } catch {
      return undefined;
    }
  }

  async discard() {
    if (this.stream && !this.stream.writableEnded) this.stream.end();
    await this.flushed;
    await this.linked;
    if (!this.live) await this.reservation?.remove();
    if (this.log && this.native && this.native.path !== this.log) await this.native.remove();
  }

  async close(replacement?: string) {
    if (this.stream && !this.stream.writableEnded) this.stream.end();
    const flushed = !this.flushed || await this.flushed;
    const linked = await this.linked;
    const { native } = this;
    const log = linked ?? this.reservation;
    let fallback: string | undefined;
    try {
      if (!log) return;
      if (replacement !== undefined) {
        await replaceLog(log, replacement);
      } else if (native) {
        // Pi can report a pending stream as saved before its final flush.
        if (this.failed) throw new Error('Native log unavailable');
        // Hard links already point at the original inode. Never rename
        // or unlink a replacement at either end of the handoff.
        if (linked || native === log) {
          if (!await log.owns()) return;
        } else await adoptSpill(native, log);
      } else if (!flushed || this.failed || this.bytes > this.maxBytes) {
        throw new Error('Incomplete log');
      } else if (!this.live) {
        await replaceLog(log, Buffer.concat(this.chunks));
      } else if (!await log.owns() || (await lstat(log.path)).size !== this.bytes) {
        throw new Error('Incomplete log');
      }
      return log.path;
    } catch {
      // A transient handoff failure (e.g. a Windows lock on the public name)
      // must not delete the only complete copy: fall back to a still-complete
      // original. Only when no replacement was requested — a replacement (e.g.
      // review-filtered text) must never expose the unfiltered original on
      // failure. A genuinely failed or incomplete log is dropped.
      if (replacement === undefined && !this.failed) {
        if (native && await native.owns()) fallback = native.path;
        else if (log && flushed && await log.owns()) {
          const stats = await lstat(log.path).catch(() => undefined);
          // Only a complete flushed log is valid evidence; a truncated spill
          // or a short/aborted stream must stay dropped.
          if (stats && stats.size > 0 && stats.size === this.bytes) fallback = log.path;
        }
      }
      if (fallback === undefined) await log?.remove();
      return fallback;
    } finally {
      this.chunks = [];
      // Reclaim the native spill once the public log was published, unless the
      // spill itself became the fallback evidence (then it is the only copy).
      if (native && native.path !== log?.path && native.path !== fallback) await native.remove();
    }
  }
}
