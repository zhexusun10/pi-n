// Cross-platform process creation-time probes used to detect reused PIDs.
// Kept separate from ACP settings so runtime workers and the settings view
// share the async cache without blocking the event loop.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function initialProcessStart() {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync('/proc/self/stat', 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).trimStart().split(/\s+/);
      const ticks = Number(fields[19]);
      const boot = Number(/^btime\s+(\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
      if (Number.isFinite(ticks) && Number.isFinite(boot)) return boot * 1000 + Math.round(ticks * 10);
    } catch {}
  }
  return Math.round(Date.now() - process.uptime() * 1000);
}

const SELF_START = initialProcessStart();
const START_TOLERANCE_MS = 2000;
const startCache = new Map();

/** Approximate creation time of the current process in epoch milliseconds. */
export function currentProcessStart() {
  return SELF_START;
}

function runExec(file, args, options) {
  return new Promise(resolve => {
    execFile(file, args, options, (error, stdout) => resolve(error ? undefined : stdout));
  });
}

function windowsPowerShell(env = process.env) {
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Creation time of a live process in epoch milliseconds, when obtainable. */
export async function processStartMs(pid) {
  if (pid === process.pid) return SELF_START;
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return undefined;
      const fields = stat.slice(close + 2).trimStart().split(/\s+/);
      const ticks = Number(fields[19]);
      const boot = Number(/^btime\s+(\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
      if (!Number.isFinite(ticks) || !Number.isFinite(boot)) return undefined;
      return boot * 1000 + Math.round(ticks * 10);
    }
    if (process.platform === 'win32') {
      const output = await runExec(windowsPowerShell(), [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p=Get-Process -Id ${pid} -ErrorAction Stop; [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`,
      ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const value = Number(output?.trim());
      return Number.isFinite(value) ? value : undefined;
    }
    if (process.platform === 'darwin') {
      const output = await runExec('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' },
      });
      const value = Date.parse(output?.trim() ?? '');
      return Number.isFinite(value) ? value : undefined;
    }
  } catch {}
  return undefined;
}

function cachedProcessStart(pid) {
  const now = Date.now();
  const cached = startCache.get(pid);
  if (cached && now - cached.at < 5000) return cached.promise;
  const promise = processStartMs(pid);
  startCache.set(pid, { at: now, promise });
  return promise;
}

/** Whether the recorded owner (PID and optional creation time) is still alive. */
export async function alive(pid, start) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
  if (pid === process.pid) return !Number.isFinite(start) || Math.abs(SELF_START - start) <= START_TOLERANCE_MS;
  if (!Number.isFinite(start)) return true;
  const actual = await cachedProcessStart(pid);
  if (actual === undefined) {
    // If introspection failed, avoid stealing a live worker; but a PID that
    // exited during the probe is definitely stale.
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
    return true;
  }
  return Math.abs(actual - start) <= START_TOLERANCE_MS;
}
