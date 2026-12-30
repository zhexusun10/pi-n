import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { writeJson } from '../atomic-file.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgentDir } from '../agent-dir.mjs';

export const defaultPort = 8790;
// Wire budget includes JSON escaping, SSE framing and status events, not just answer text.
export const maxResponseBytes = 4 * 1024 * 1024;

// Access is a separate switch so disabling A2A never edits the operator's
// agent definitions (even if a2a.json is missing or invalid).
const accessFile = directory => join(directory, 'a2a-access.json');

export function a2aEnabled(directory = resolveAgentDir()) {
  try { return JSON.parse(readFileSync(accessFile(directory), 'utf8'))?.enabled === true; }
  catch { return false; }
}

export function saveA2aAccess(enabled, directory = resolveAgentDir()) {
  if (typeof enabled !== 'boolean') throw new Error('Invalid A2A access setting');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(accessFile(directory), { enabled });
}

export function requireA2aAccess(directory = resolveAgentDir()) {
  if (!a2aEnabled(directory)) throw new Error('A2A is disabled. Enable it in Settings → Integrations or run a2a --enable.');
}

export async function configuredAgents(directory) {
  let config;
  try {
    config = JSON.parse((await readFile(join(directory, 'a2a.json'), 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot read Piⁿ a2a.json');
  }
  const agents = config?.agents;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents) ||
      Object.keys(agents).some(name => !/^[a-zA-Z0-9_-]{1,64}$/.test(name))) {
    throw new Error('Invalid agents in Piⁿ a2a.json');
  }
  const timeouts = ['connectTimeoutMs', 'idleTimeoutMs', 'taskTimeoutMs'];
  for (const config of Object.values(agents)) {
    if (typeof config?.url !== 'string' || Object.keys(config).some(key => !['url', 'tokenEnv', ...timeouts].includes(key)) ||
        timeouts.some(key => config[key] !== undefined &&
          (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > 2147483647)) ||
        (config.tokenEnv !== undefined && (typeof config.tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(config.tokenEnv)))) {
      throw new Error('Expected url, optional tokenEnv and positive millisecond timeouts in Piⁿ a2a.json');
    }
    endpoint(config.url);
  }
  return agents;
}

export async function hasA2aAgents(directory) {
  if (!a2aEnabled(directory)) return false;
  // A malformed optional config should not prevent a Pi session from starting.
  try { return Object.keys(await configuredAgents(directory)).length > 0; }
  catch { return false; }
}

export function endpoint(value, allowQuery = false) {
  const url = URL.parse(value);
  // Empty '?' and '#' still swallow appended REST paths, even though
  // URL.search and URL.hash both report an empty string.
  if (!url || url.username || url.password || url.href.includes('#') || (!allowQuery && url.href.includes('?')) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Expected an HTTPS or loopback A2A URL without credentials, query or fragment');
  }
  return url;
}

// Local integration details. Never resolve bearer variables, contact an
// agent, or accept file paths, shell commands or credentials from the webview.
export async function a2aSettingsView() {
  const directory = resolveAgentDir();
  const windows = process.platform === 'win32';
  const quote = path => "'" + path.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const entry = fileURLToPath(new URL('../entrypoint.mjs', import.meta.url));
  let agents;
  try { agents = Object.keys(await configuredAgents(directory)); }
  catch { agents = null; }
  return {
    enabled: a2aEnabled(directory), configFile: join(directory, 'a2a.json'), agents,
    cardUrl: `http://127.0.0.1:${defaultPort}/.well-known/agent-card.json`,
    serve: `${windows ? '& ' : ''}${quote(process.execPath)} ${quote(entry)} a2a serve --cwd .`,
  };
}
