import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { currentProcessStart } from '../headless/process-liveness.mjs';
import { readAcpSettings, runtimeDir, writeJson } from './settings.mjs';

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
      if (session.rpc || session.compiler) { sample.workers++; sample.rss += session.workerRss || 0; }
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
