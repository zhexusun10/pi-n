// Run only at adoption and in source checks. Do not load TypeScript, crawl
// the Pi checkout, or execute extensions in a launching / prewarmed host.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { cliSources } from '../engine/pi-host-urls.ts';
import { references } from './architecture-metrics.mjs';

const base = 'pi/packages/coding-agent/src/';
const source = new URL('../' + base, import.meta.url);
const { main, services, settings, models, sessions, packages } = cliSources;

// Protect value imports of the factories, not unrelated exports from the
// same files (e.g. CredentialSynchronizationError must keep its identity).
const endpoints = new Map([
  [services, ['createAgentSessionServices', 'createAgentSessionFromServices']],
  [settings, ['SettingsManager']], [models, ['ModelRuntime']],
  [sessions, ['SessionManager']], [packages, ['DefaultPackageManager']],
]);
const factoryNames = new Set([...endpoints.values()].flat());
const sdk = new Set(['index.ts', 'core/sdk.ts', 'core/agent-session.ts']);

export function deriveCliLinks(read = name => readFileSync(new URL(name, source), 'utf8')) {
  // The host calls Pi's actual services implementation as a second root.
  // The CLI consumes its host adapter instead. SDK and built-in extension
  // code belong to native consumers even when imported by both graphs.
  const pending = new Set([main, services]);
  const parents = new Map();
  for (const name of pending) {
    const file = fileURLToPath(new URL(name, source));
    const parsed = ts.createSourceFile(file, read(name), ts.ScriptTarget.Latest);
    const refs = references(parsed, () => { throw new Error('Review computed Pi CLI import in ' + name); });
    for (const { specifier, target, typeOnly, names, dynamic, sideEffect } of refs) {
      if (typeOnly) continue;
      // The runtime hook links relative ESM sources only. Never let an
      // alias or a switch to an SDK barrel silently move a host factory.
      if (target.startsWith('@earendil-works/pi-coding-agent/')) {
        throw new Error(`Review Pi CLI package alias: ${name} -> ${specifier}`);
      }
      const child = target === '@earendil-works/pi-coding-agent' ? 'index.ts' :
        target.startsWith(base) ? target.slice(base.length) : undefined;
      // The virtual module table deliberately supplies the whole native
      // SDK namespace to extensions. Host imports must be auditable by name.
      if (!child || child.startsWith('extensions/') || child === 'core/extensions/virtual-modules.ts') continue;
      if (sdk.has(child)) {
        if (!sideEffect && (!names || names.some(symbol => factoryNames.has(symbol)))) {
          throw new Error(`Review Pi CLI factory through SDK: ${name} -> ${specifier}`);
        }
        continue;
      }
      if (!specifier.startsWith('.') || !specifier.endsWith('.ts')) {
        throw new Error(`Review unsupported Pi CLI source: ${name} -> ${specifier}`);
      }
      const endpoint = endpoints.get(child);
      if (!endpoint) pending.add(child);
      else if (sideEffect || (names && !names.some(symbol => endpoint.includes(symbol)))) continue;
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child).push({ name, dynamic });
    }
  }

  // Reverse reachability handles re-exports, diamonds and cycles. Keep the
  // precise parent/child pairs; sharing a parent is not permission to redirect.
  const linked = new Set(endpoints.keys());
  const links = new Map();
  for (const child of linked) {
    const edges = parents.get(child) ?? [];
    if (endpoints.has(child) && !edges.length) throw new Error('Review missing Pi CLI factory: ' + child);
    for (const { name, dynamic } of edges) {
      // The resolver is removed before execution. A lazy link would escape it.
      if (dynamic) throw new Error(`Review lazy Pi CLI binding: ${name} -> ${child}`);
      linked.add(name);
      if (!links.has(name)) links.set(name, new Set());
      links.get(name).add(child);
    }
  }
  return Object.fromEntries([...links.keys()].sort().map(name => [name, [...links.get(name)].sort()]));
}
