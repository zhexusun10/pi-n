import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, rmdirSync, statSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { alive, currentProcessStart } from './process-liveness.mjs';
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

// Exclusive state has a different lifetime from idle worker capacity. Never
// expose park/eviction for a writer or use an external identifier as a path.
export async function claimWriter(directory, id, busy) {
  const key = createHash('sha256').update(id).digest('hex');
  const lease = await claimSlot(1, directory, 'writer-' + key + '-', busy);
  return { release: () => lease.release() };
}

export function claimWorker(limit, directory) {
  return claimSlot(limit, directory, 'slot-', () => new Error(
    'Piⁿ worker limit reached. Wait for a turn to finish or raise the limit in Settings → Integrations.'));
}

async function claimSlot(limit, directory, prefix, busy) {
  // Publish PID and start time in the same rename. Reading the previous
  // PID's timestamp under a new name could falsely evict the new owner.
  const owner = `${process.pid}-${currentProcessStart()}-${randomUUID()}`;
  const candidates = [];
  for (let index = 0; index < limit; index++) {
    const dir = join(directory, prefix + index);
    const marker = join(dir, owner);
    try {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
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
      const match = /^(\d+)-(\d+)-[a-f0-9-]{36}(?:\.idle\.(\d+))?$/.exec(entry);
      if (!match) continue;
      const idle = Number(match[3] ?? 0);
      if (idle || !await alive(Number(match[1]), Number(match[2]))) candidates.push({ index, dir, entry, idle });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
  for (const { index, dir, entry } of candidates.sort((a, b) => a.idle - b.idle)) {
    const marker = join(dir, owner);
    if (move(join(dir, entry), marker)) return new Lease(index, dir, marker);
  }
  throw busy();
}

class Lease {
  constructor(index, dir, marker) {
    this.index = index;
    this.dir = dir;
    this.busy = this.marker = marker;
  }
  park(evicted) {
    if (this.marker !== this.busy) return; // e.g. the next turn was declined before acquisition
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

