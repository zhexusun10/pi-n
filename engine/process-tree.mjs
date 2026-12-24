import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// Windows `child.kill()` is TerminateProcess on a single PID, and libuv's job
// object allows SILENT_BREAKAWAY_OK, so grandchildren (background shells, MCP
// helpers) survive and keep inherited pipe write ends open. That stalls Node's
// `close` event forever. `taskkill /T /F` walks the parent/child tree (even
// breakaway descendants) and reaps it. Use the absolute System32 path so a
// business PATH cannot shadow it, with a timeout and no console window.
export function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    try {
      execFileSync(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
        { stdio: 'ignore', timeout: 5000, windowsHide: true });
    } catch {}
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

// Signal EOF to a child stdio stream without discarding bytes already queued
// for a reader (for example a readline iterator still processing earlier
// events). Calling destroy() here could drop the final lines.
function endChildStreams(child) {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream || stream.destroyed || stream.readableEnded) continue;
    try {
      if (typeof stream.push === 'function') stream.push(null);
      else stream.destroy();
    } catch {
      try { stream.destroy(); } catch {}
    }
  }
}

// A reliable "the child is gone" promise. `close` waits for every stdio stream
// to end, which a surviving Windows descendant can block indefinitely; treat
// `exit` as death and give inherited pipes only a brief drain grace before
// ending the readable side gracefully. No timer runs while the child is alive,
// so long-running workers are never cut short.
export function childClosed(child, drainMs = 300) {
  return new Promise(resolve => {
    let done = false;
    let drainTimer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(drainTimer);
      endChildStreams(child);
      resolve(child.exitCode);
    };
    const onExit = () => {
      drainTimer = setTimeout(finish, drainMs);
      drainTimer.unref?.();
    };
    if (child.exitCode !== null || child.signalCode !== null) onExit();
    else child.once('exit', onExit);
    child.once('close', finish);
    child.once('error', finish);
  });
}

// Bound a shutdown: end stdin, reap the tree after `graceMs`, and force pipes
// closed after `hardMs`. The hard deadline also resolves the returned promise
// outright, so even an unkillable child that never emits `exit`/`close` cannot
// hang the caller.
export function scheduleTermination(child, closed, { graceMs = 4000, hardMs = 9000 } = {}) {
  try { child.stdin?.end(); } catch {}
  const kill = setTimeout(() => killProcessTree(child.pid), graceMs);
  let hardResolve;
  const hardSettled = new Promise(resolve => { hardResolve = resolve; });
  const hard = setTimeout(() => {
    killProcessTree(child.pid);
    endChildStreams(child);
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
    hardResolve();
  }, hardMs);
  kill.unref?.();
  hard.unref?.();
  return Promise.race([Promise.resolve(closed), hardSettled]).finally(() => {
    clearTimeout(kill);
    clearTimeout(hard);
  });
}
