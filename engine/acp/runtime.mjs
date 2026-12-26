import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { alive, currentProcessStart } from './process-liveness.mjs';
import { readAcpSettings, runtimeDir, writeJson } from './settings.mjs';
import { renameWithRetry } from '../atomic-file.mjs';

// T3 can launch a separate stdio adapter for each thread. A process-local
// counter alone would not bound the number of Pi workers. mkdir claims an
// empty slot; rename is the race between waking and replacing an idle owner.
// Never signal a foreign PID, or take a live, busy worker's slot.
function move(from, to) {
  try { renameWithRetry(from, to); return true; }
  catch (error) {
    // A missing source or a transient Windows lock only means this candidate
    // is unavailable; try the next slot instead of failing the whole claim.
    if (['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return false;
    throw error;
  }
}

function markerStart(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return Number.isFinite(value?.start) ? value.start : undefined;
  } catch {
    return undefined;
  }
}

function writeLeaseIdentity(marker) {
  writeFileSync(marker, JSON.stringify({ start: currentProcessStart() }));
}

export async function claimWorker(limit, directory = runtimeDir()) {
  const owner = `${process.pid}-${randomUUID()}`;
  const candidates = [];
  for (let index = 0; index < limit; index++) {
    const dir = join(directory, `slot-${index}`);
    const marker = join(dir, owner);
    try {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(marker, JSON.stringify({ start: currentProcessStart() }), { flag: 'wx', mode: 0o600 });
      return new Lease(index, dir, marker);
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    try {
      const [entry] = readdirSync(dir);
      // An adapter killed between mkdir and creating its marker.
      if (!entry) {
        if (Date.now() - statSync(dir).mtimeMs > 10000) {
          try { rmdirSync(dir); index--; } catch { /* Raced or briefly locked; skip. */ }
        }
        continue;
      }
      const match = /^(\d+)-[a-f0-9-]+(?:\.idle\.(\d+))?$/.exec(entry);
      if (!match) continue;
      const idle = Number(match[2]);
      const start = markerStart(join(dir, entry));
      if (idle || !await alive(Number(match[1]), start)) candidates.push({ index, dir, entry, idle: idle || 0 });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
  for (const { index, dir, entry } of candidates.sort((a, b) => a.idle - b.idle)) {
    const marker = join(dir, owner);
    if (move(join(dir, entry), marker)) {
      writeLeaseIdentity(marker);
      return new Lease(index, dir, marker);
    }
  }
  throw RequestError.internalError(undefined, 'Piⁿ ACP worker limit reached. Wait for a turn to finish or raise the limit in Settings → Integrations.');
}

class Lease {
  constructor(index, dir, marker) {
    this.index = index;
    this.dir = dir;
    this.busy = this.marker = marker;
  }
  park(evicted) {
    const idle = `${this.busy}.idle.${Date.now()}`;
    // Reclaim promptly on another thread's takeover, even in a different
    // adapter process. The regular status tick covers missed events.
    try {
      this.watcher = watch(this.dir, { persistent: false }, () => {
        if (this.marker === idle && !existsSync(idle)) evicted();
      });
      this.watcher.on('error', () => this.watcher?.close());
    } catch { /* Some filesystems have no watch support. */ }
    if (move(this.busy, idle)) this.marker = idle;
  }
  wake(limit) {
    this.watcher?.close();
    if (this.index >= limit || !move(this.marker, this.busy)) return false;
    this.marker = this.busy;
    return true;
  }
  held(limit) { return this.index < limit && existsSync(this.marker); }
  release() {
    this.watcher?.close();
    // Best-effort cleanup: antivirus or an open handle can briefly lock the
    // marker or directory on Windows. Never throw into Session.release()'s
    // finally — an unhandled rejection there would exit the whole ACP process.
    try { rmSync(this.marker, { maxRetries: 10, retryDelay: 200 }); } catch {}
    try { rmdirSync(this.dir); } catch {}
  }
}

export function enabledSettings() {
  const settings = readAcpSettings();
  if (!settings.enabled) throw RequestError.invalidRequest(undefined, 'Piⁿ ACP is disabled in Settings → Integrations');
  return settings;
}

// Publish aggregate numbers only, never prompts, cwd, server addresses or keys.
// There is no resident service when no external client is connected.
export function trackConnection(sessions, stop) {
  const dir = runtimeDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${process.pid}.json`);
  let previous;
  const tick = () => {
    let settings;
    try { settings = enabledSettings(); } catch { settings = null; }
    const sample = { workers: 0, busy: 0, rss: process.memoryUsage.rss(), start: currentProcessStart() };
    for (const session of sessions.values()) {
      if (session.turn) sample.busy++;
      else session.releaseIfIdle(settings);
      if (session.rpc || session.compileTask) { sample.workers++; sample.rss += session.workerRss || 0; }
    }
    if (!settings && !sample.busy) return stop();
    if (previous?.workers !== sample.workers || previous.busy !== sample.busy || Math.abs(previous.rss - sample.rss) >= 1048576) {
      try { writeJson(path, sample); previous = sample; } catch { /* Stats are optional. */ }
    }
  };
  tick();
  const interval = setInterval(tick, 5000);
  interval.unref();
  return () => { clearInterval(interval); try { rmSync(path, { force: true, maxRetries: 5, retryDelay: 100 }); } catch {} };
}
