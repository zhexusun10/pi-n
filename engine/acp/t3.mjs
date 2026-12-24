// Explicit user action only. Never read T3's settings from discovery, ACP
// startup or the resources poll. Only a status and instance ID cross IPC.
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { entrypoint, readAcpSettings, t3Config } from './settings.mjs';
import { renameWithRetry } from '../atomic-file.mjs';
import { samePath } from '../path-identity.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function sameProvider(instance, target) {
  if (instance?.driver !== 'acpRegistry' || instance.config?.source !== 'local') return false;
  const { commandPath, commandArgs = [] } = instance.config;
  if (typeof commandPath !== 'string' || !Array.isArray(commandArgs)) return false;
  const args = commandArgs.at(-1) === '--trust-project' ? commandArgs.slice(0, -1) : commandArgs;
  // Respect a manually chosen ID, environment, permissions, color and disabled
  // state. Older desktop builds used the bundled Node and two arguments.
  if (!args.length) return !target.commandArgs.length && samePath(commandPath, target.commandPath);
  return args.length === 2 && typeof args[0] === 'string' && samePath(args[0], entrypoint)
    && args[1] === 'acp' && /^node(?:\.exe)?$/i.test(basename(commandPath));
}

function snapshot(path) {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) throw new Error('Unsafe settings file');
  return readFileSync(path);
}

// Insert into the validated object rather than serializing the user's file:
// even unknown fields, large numbers and secret references stay byte-for-byte intact.
function insert(text, settings, config) {
  const existing = settings.providerInstances;
  let start = text.indexOf('{') + 1;
  if (existing) {
    const keys = [...text.matchAll(/"providerInstances"\s*:\s*\{/g)];
    if (keys.length !== 1) return null;
    start = keys[0].index + keys[0][0].length;
  }
  const indent = existing ? '  ' : '';
  const fields = JSON.stringify(existing ? config.providerInstances : config, null, 2)
    .slice(1, -1).trimEnd().replaceAll('\n', `\n${indent}`);
  const separator = Object.keys(existing ?? settings).length ? ',' : `\n${indent}`;
  const result = text.slice(0, start) + fields + separator + text.slice(start);
  return JSON.parse(result).providerInstances?.['pi-n'] ? result : null;
}

export function addToT3() {
  try {
    if (!readAcpSettings().enabled) return { status: 'acp_off' };
    const home = process.env.T3CODE_HOME?.trim() || join(homedir(), '.t3');
    if (!isAbsolute(home)) return { status: 'invalid' };
    const data = join(home, 'userdata');
    for (const dir of [home, data]) {
      const info = stat(dir);
      if (!info) return { status: 'missing' };
      if (!info.isDirectory()) return { status: 'invalid' };
    }
    const path = join(data, 'settings.json');
    const original = snapshot(path);
    const text = original ? new TextDecoder('utf-8', { fatal: true }).decode(original) : '{}\n';
    const settings = JSON.parse(text);
    if (!object(settings) || (Object.hasOwn(settings, 'providerInstances') && !object(settings.providerInstances))) {
      return { status: 'invalid' };
    }
    const config = t3Config();
    const instances = settings.providerInstances ?? {};
    for (const [id, instance] of Object.entries(instances)) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(id) || !object(instance)) return { status: 'invalid' };
      if (sameProvider(instance, config.providerInstances['pi-n'].config)) {
        const disabled = instance.enabled === false || instance.config.enabled === false;
        return { status: disabled ? 'disabled' : 'exists', instanceId: id };
      }
    }
    if (Object.hasOwn(instances, 'pi-n')) return { status: 'conflict' };
    const updated = insert(text, settings, config);
    if (!updated) return { status: 'invalid' };

    // T3 watches the directory. Publish one complete file, never a partial
    // rewrite. Recheck for concurrent changes and never replace a new file.
    const temporary = join(data, `.pi-n-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, updated, { flag: 'wx', mode: 0o600, flush: true });
      if (original) {
        if (!snapshot(path)?.equals(original)) return { status: 'changed' };
        renameWithRetry(temporary, path);
      } else {
        linkSync(temporary, path);
      }
    } finally { rmSync(temporary, { force: true }); }
    return { status: 'added', instanceId: 'pi-n' };
  } catch (error) {
    if (error.code === 'EEXIST') return { status: 'changed' };
    return { status: error instanceof SyntaxError || error instanceof TypeError ? 'invalid' : 'failed' };
  }
}
