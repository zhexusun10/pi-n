// Metadata only. Never resolve via cwd, execute package code, or read the
// candidate runtime's loader while verifying a cached copy.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const engine = dirname(fileURLToPath(import.meta.url));
export const manifestPath = join(engine, 'contracts/bundled-extensions.json');
const original = readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(original);
const packageName = /^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/;
const unique = (values, pattern) => Array.isArray(values) && new Set(values).size === values.length &&
  values.every(value => typeof value === 'string' && pattern.test(value));

if (manifest.schema !== 1 || manifest.extensions?.trim?.id !== 'npm:pi-trim' ||
    !manifest.extensions.trim.required || !manifest.extensions.trim.defaultEnabled ||
    !unique(manifest.privatePackages, packageName) || !unique(manifest.publicPackages, packageName) ||
    !unique([...manifest.privatePackages, ...manifest.publicPackages], packageName)) {
  throw new Error('Invalid bundled Pi extension manifest');
}

const names = new Set([...manifest.privatePackages, ...manifest.publicPackages]);
const ids = new Set();
const commands = new Set(['compact', 'reload', 'mcp']);
const paths = new Set();
function declaration(key, item) {
  const { name, id, entry, roles, defaultEnabled, required = false, factory } = item;
  const npm = id === 'npm:' + name;
  const directory = npm ? join(engine, '..', 'node_modules', name) : engine;
  if (typeof name !== 'string' || typeof id !== 'string' || typeof entry !== 'string' ||
      !packageName.test(name) || names.has(name) || ids.has(id) || (!npm && !/^pi-n:[a-z0-9-]+$/.test(id)) ||
      !/^(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s$/.test(entry) || paths.has(join(directory, entry).toLowerCase()) ||
      typeof defaultEnabled !== 'boolean' || required !== (key === 'trim') ||
      factory !== (key === 'search' || key === 'timeout' ? key : undefined) ||
      !roles?.length || !unique(roles, required ? /^\*$/ : /^(direct|node|planner|merger)$/) ||
      !unique(item.commands, /^[\w-]+$/) || item.commands.some(command => commands.has(command)) ||
      Object.keys(item.actions ?? {}).some(command => !item.commands.includes(command))) {
    throw new Error('Invalid or duplicate bundled Pi extension: ' + key);
  }
  names.add(name);
  ids.add(id);
  paths.add(join(directory, entry).toLowerCase());
  for (const command of item.commands) commands.add(command);
  return Object.freeze({ ...item, required, npm, directory, path: join(directory, entry),
    commands: Object.freeze(item.commands), roles: Object.freeze(roles) });
}

export const bundled = Object.freeze(Object.fromEntries(Object.entries(manifest.extensions)
  .map(([key, item]) => [key, declaration(key, item)])));
export const declarations = Object.freeze(Object.values(bundled));
export const privatePackages = Object.freeze(manifest.privatePackages);
export const publicPackages = Object.freeze(manifest.publicPackages);

// Only code identity belongs to the runtime. Agent preferences are sampled
// separately on each bind, never baked into the shared Graph cache.
export function extensionRevision() {
  if (readFileSync(manifestPath, 'utf8') !== original) throw new Error('Pi extension manifest changed; restart Piⁿ');
  const hash = createHash('sha256').update(original);
  for (const file of [join(engine, 'pi-lock.json'), join(engine, '..', 'package.json'),
    ...declarations.filter(item => item.npm).map(item => join(item.directory, 'package.json'))]) {
    hash.update('\0').update(readFileSync(file));
  }
  return hash.digest('hex');
}
