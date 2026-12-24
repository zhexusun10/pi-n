// Shared by the workbench's existing Provider/Auth host and the standalone
// launcher. No ACP SDK, Pi session, T3 installation or daemon is needed here.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgentDir } from '../agent-dir.mjs';
import { renameWithRetry } from '../path-identity.mjs';
import { alive } from './process-liveness.mjs';

export { alive };

const defaults = { enabled: false, trustProject: false, idleMinutes: 5, maxWorkers: 3 };
const settingsFile = () => join(resolveAgentDir(), 'acp.json');
export const runtimeDir = () => join(resolveAgentDir(), 'acp-runtime');

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(defaults, key)) ||
      typeof value.enabled !== 'boolean' || typeof value.trustProject !== 'boolean' ||
      ![0, 1, 5, 10, 15, 30].includes(value.idleMinutes) ||
      !Number.isInteger(value.maxWorkers) || value.maxWorkers < 1 || value.maxWorkers > 8) {
    throw new Error('Invalid ACP settings');
  }
  return value;
}

export function readAcpSettings() {
  try {
    const value = JSON.parse(readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, ''));
    return validate({ ...defaults, ...value });
  } catch (error) {
    if (error.code === 'ENOENT') return { ...defaults };
    throw error;
  }
}

export function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    renameWithRetry(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export function saveAcpSettings(change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error('Invalid ACP settings change');
  const settings = validate({ ...readAcpSettings(), ...change });
  mkdirSync(resolveAgentDir(), { recursive: true, mode: 0o700 });
  writeJson(settingsFile(), settings);
  return settings;
}

export const entrypoint = fileURLToPath(new URL('../entrypoint.mjs', import.meta.url));
const launcher = fileURLToPath(new URL(process.platform === 'win32' ? '../../pi-n-acp.exe' : '../../pi-n-acp', import.meta.url));

export function t3Config(trusted = false) {
  // Release and desktop packages ship a single native executable. A checkout
  // still works with the current absolute Node path, even without any build.
  const standalone = lstatSync(launcher, { throwIfNoEntry: false })?.isFile();
  const commandArgs = standalone ? [] : [entrypoint, 'acp'];
  if (trusted) commandArgs.push('--trust-project');
  const config = { source: 'local', commandPath: standalone ? launcher : process.execPath, commandArgs };
  // T3 colors the instance badge, not the local ACP driver's generic icon.
  return { providerInstances: { 'pi-n': {
    driver: 'acpRegistry', displayName: 'Piⁿ', accentColor: '#2B66E5', enabled: true, config,
  } } };
}

export async function acpSettingsView(settings = readAcpSettings()) {
  const stats = { connections: 0, workers: 0, busy: 0, rss: 0 };
  const dir = runtimeDir();
  let entries = [];
  try { entries = readdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of entries) {
    if (!/^[1-9]\d*\.json$/.test(name)) continue;
    const file = join(dir, name);
    try {
      const sample = JSON.parse(readFileSync(file, 'utf8'));
      if (!await alive(Number.parseInt(name, 10), Number.isFinite(sample?.start) ? sample.start : undefined)) {
        rmSync(file, { force: true });
        continue;
      }
      if (![sample.workers, sample.busy, sample.rss].every(Number.isSafeInteger)) continue;
      stats.connections++;
      stats.workers += sample.workers;
      stats.busy += sample.busy;
      stats.rss += sample.rss;
    } catch { /* The connection can disappear while listing it. */ }
  }
  return { settings, stats, config: t3Config() };
}
