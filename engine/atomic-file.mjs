// Atomic file replacement shared by engine config and runtime state writers.
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const renamePause = new Int32Array(new SharedArrayBuffer(4));

/** Atomically replace a file, retrying transient sharing/access errors. */
export function renameWithRetry(from, to, { attempts = 6, delayMs = 20 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_RENAME.has(error?.code) || attempt === attempts - 1) throw error;
      Atomics.wait(renamePause, 0, 0, delayMs * (attempt + 1));
    }
  }
  throw lastError;
}

export function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    renameWithRetry(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
