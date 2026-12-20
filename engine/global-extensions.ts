// Discover resources without loading extension code or changing the user's Pi config.
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isCaseInsensitive, pathKey, toHostInput } from './path-identity.mjs';
import { fileURLToPath } from 'node:url';
import { scriptJobCommand } from './codemode-background.ts';
import { discoveryExtensions, type CodeMode } from './codemode-discovery.ts';
import { bundledGoalRail } from './goal.ts';
import {
  parsePiArgs, DefaultPackageManager, SettingsManager, createBashTimeoutBridge,
  composerCommandsExtension, loadBundledSimpleTimeout, loadBundledWebSearch, timeoutStartupContext,
  type BashTimeoutBridge, type ExtensionAPI, type ExtensionContext, type InlineExtension, type SessionStartEvent,
} from './pi-compat.ts';
import { fastId, readExtensionPreferences } from './extension-preferences.mjs';
import { hasConfiguredDedicatedSearchApiInDir, publicConsentInDir } from './search-credentials.mjs';
import workspacePolicy, { createWorkspacePolicy } from './prompt-extension.ts';

// Native ESM reuses the already loaded Pi SDK. Passing this mandatory adapter
// through jiti would load its relative SDK dependency graph a second time.
// Import only code here: the factory captures task paths/role after binding.
export const workspacePolicyName = 'pi-n-workspace-policy';
export const simpleTimeoutName = 'pi-simple-timeout';

export const mcpAutoCodemodeId = 'pi-n:mcp-auto-codemode';
const builtins = ['llama.cpp', 'codemode', 'tool-search', 'mcp'];
export const trimId = 'npm:pi-trim';
export const bundledTrim = fileURLToPath(new URL('../node_modules/pi-trim/extensions/index.ts', import.meta.url));
export const continuityId = 'npm:pi-continuity';
export const bundledContinuity = fileURLToPath(new URL('../node_modules/pi-continuity/extensions/index.ts', import.meta.url));
export const goalRailId = 'npm:pi-goal-rail';
export { bundledGoalRail };
export const simpleTimeoutId = 'npm:pi-simple-timeout';
export const bundledSimpleTimeout = fileURLToPath(new URL('../node_modules/pi-simple-timeout/extensions/index.ts', import.meta.url));
export const webSearchId = 'npm:pi-better-web-search';
export const bundledWebSearch = fileURLToPath(new URL('../node_modules/pi-better-web-search/extensions/index.ts', import.meta.url));
export const webSearchExtension: InlineExtension = {
  name: 'pi-better-web-search', factory: async pi => { await (await loadBundledWebSearch())(pi); },
};
export { fastId };
export const bundledFast = fileURLToPath(new URL('./fast.ts', import.meta.url));
// Only trim is mandatory. Fast is opt-in even when a global copy was enabled.
const bundledExtensions = [
  { id: trimId, name: 'pi-trim', path: bundledTrim, required: true, defaultEnabled: true },
  { id: continuityId, name: 'pi-continuity', path: bundledContinuity, required: false, defaultEnabled: true },
  { id: goalRailId, name: 'pi-goal-rail', path: bundledGoalRail, required: false, defaultEnabled: true },
  { id: simpleTimeoutId, name: 'pi-simple-timeout', path: bundledSimpleTimeout, required: false, defaultEnabled: true },
  { id: webSearchId, name: 'pi-better-web-search', path: bundledWebSearch, required: false, defaultEnabled: true },
  { id: fastId, name: 'pi-n-fast', path: bundledFast, required: false, defaultEnabled: false },
];
const bundledDefault = (id: string) => bundledExtensions.find(extension => extension.id === id)?.defaultEnabled ?? true;
export const globalAgentDir = () => {
  const path = toHostInput(process.env.PI_N_GLOBAL_PI_AGENT_DIR || join(homedir(), '.pi', 'agent'));
  return resolve(path === '~' || /^~[\\/]/.test(path) ? homedir() + path.slice(1) : path);
};
const keyCase = (value: string, path: string) =>
  isCaseInsensitive(dirname(path)) ? value.toLowerCase() : value;
type PackageNameCache = Map<string, string | undefined>;
function readPackageJsonName(packageRoot: string, cache?: PackageNameCache): string | undefined {
  if (cache?.has(packageRoot)) return cache.get(packageRoot);
  let name: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))?.name;
    if (typeof parsed === 'string' && parsed) name = parsed;
  } catch {}
  cache?.set(packageRoot, name);
  return name;
}
// A discovery pass revisits the same paths for local precedence, bundled
// exclusions and overrides. Never retain filesystem identities across reloads.
function discoveryIndex() {
  const pkgCache: PackageNameCache = new Map();
  const paths = new Map<string, string>();
  const identity = (path: string) => {
    if (path.startsWith('builtin:')) return path;
    const cached = paths.get(path);
    if (cached !== undefined) return cached;
    const id = pathKey(path);
    paths.set(path, id);
    return id;
  };
  let bundledPaths: Set<string> | undefined;
  function isBundled(resource: { path: string; metadata: { source: string; scope: string; baseDir?: string; packageRoot?: string } }) {
    if (resource.path.startsWith('builtin:')) return false;
    const { scope, baseDir, source, packageRoot } = resource.metadata;
    if (bundledExtensions.some(extension => source === extension.id || source.startsWith(`${extension.id}@`))) return true;
    // The standalone user extension also registers /fast. Leave its settings intact for Pi.
    if (scope === 'user' && baseDir && keyCase(basename(resource.path), resource.path) === 'openai-fast.ts' &&
      identity(resource.path) === identity(join(baseDir, 'extensions', 'openai-fast.ts'))) return true;
    bundledPaths ??= new Set(bundledExtensions.map(extension => identity(extension.path)));
    if (bundledPaths.has(identity(resource.path))) return true;
    if (!packageRoot) return false;
    const name = readPackageJsonName(packageRoot, pkgCache);
    return name === '@hk-vk/pi-openai-fast' || bundledExtensions.some(extension => extension.name === name);
  }
  return { pkgCache, identity, isBundled };
}
// Scoped packages must keep their full identity (including the directory name
// fallback) or @a/tools and @b/tools would shadow each other's skills.
function packageName(packageRoot: string | undefined, cache?: PackageNameCache): string | undefined {
  if (!packageRoot) return undefined;
  const name = readPackageJsonName(packageRoot, cache);
  if (name) return name;
  const parent = basename(dirname(packageRoot));
  const base = basename(packageRoot);
  return parent.startsWith('@') ? `${parent}/${base}` : base;
}
function extensionName(resource: { path: string; metadata: { source: string; packageRoot?: string } }, cache?: PackageNameCache) {
  return packageName(resource.metadata.packageRoot, cache) ?? basename(resource.path);
}
export function extensionPackageName(resource: { path: string; metadata: { source: string; packageRoot?: string } }, cache?: PackageNameCache): string | undefined {
  return packageName(resource.metadata.packageRoot, cache);
}
export function resourceKey(resource: { path: string; metadata: { source: string; packageRoot?: string; baseDir?: string } }, cache?: PackageNameCache): string {
  if (resource.path.startsWith('builtin:')) return resource.path;
  if (resource.metadata.packageRoot) {
    const name = extensionName(resource, cache);
    const subpath = relative(resource.metadata.packageRoot, resource.path).replace(/\\/g, '/');
    const key = `pkg:${name}:${subpath}`;
    return keyCase(key, resource.path);
  }
  if (resource.metadata.baseDir) {
    const subpath = relative(resource.metadata.baseDir, resource.path).replace(/\\/g, '/');
    const key = `file:${subpath}`;
    return keyCase(key, resource.path);
  }
  const key = `file:${basename(resource.path)}`;
  return keyCase(key, resource.path);
}
export function skillKey(resource: { path: string; metadata?: { packageRoot?: string; baseDir?: string } }, cache?: PackageNameCache): string {
  if (resource.metadata?.packageRoot) {
    const pkg = packageName(resource.metadata.packageRoot, cache) ?? basename(resource.metadata.packageRoot);
    const rel = relative(resource.metadata.packageRoot, resource.path).replace(/\\/g, '/');
    const key = `pkg:${pkg}:${rel}`;
    return keyCase(key, resource.path);
  }
  if (resource.metadata?.baseDir) {
    const rel = relative(resource.metadata.baseDir, resource.path).replace(/\\/g, '/');
    const key = `file:${rel}`;
    return keyCase(key, resource.path);
  }
  const cleanPath = resource.path.replace(/[/\\]SKILL\.md$/i, '').replace(/[/\\]index\.[jt]s$/i, '');
  const key = `file:${basename(cleanPath)}`;
  return keyCase(key, resource.path);
}
export type { CodeMode };
function isCodeMode(value: unknown): value is CodeMode {
  return value === 'off' || value === 'auto' || value === 'on' || value === 'only';
}
interface ExtensionState {
  codeMode?: CodeMode;
  overrides: Record<string, boolean>;
  fastScope?: 'session' | 'global';
  webSearch?: { keenablePublic?: boolean };
}
function readExtensionState(directory: string): ExtensionState {
  const parsed = readExtensionPreferences(directory);
  const value = parsed?.overrides;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(v => typeof v !== 'boolean')) {
    throw new Error('Invalid Pi^n extensions.json');
  }
  if (Object.hasOwn(value, trimId)) throw new Error('Unsupported pi-trim override; pi-trim is required');
  let webSearch: { keenablePublic?: boolean } | undefined;
  if (parsed.webSearch !== undefined) {
    if (!parsed.webSearch || typeof parsed.webSearch !== 'object' || Array.isArray(parsed.webSearch)) {
      throw new Error('Invalid Pi^n extensions.json');
    }
    if (parsed.webSearch.keenablePublic !== undefined && typeof parsed.webSearch.keenablePublic !== 'boolean') {
      throw new Error('Invalid Pi^n extensions.json');
    }
    if (parsed.webSearch.keenablePublic !== undefined) webSearch = { keenablePublic: parsed.webSearch.keenablePublic };
  }
  const fastScope = parsed.fastScope;
  if (fastScope !== undefined && fastScope !== 'session' && fastScope !== 'global') {
    throw new Error('Invalid Pi^n Fast scope');
  }
  if (parsed.codeMode !== undefined && !isCodeMode(parsed.codeMode)) throw new Error('Invalid Pi^n Code Mode');
  return { overrides: value, fastScope, webSearch, codeMode: parsed.codeMode };
}
function resolveCodeMode(state: ExtensionState): CodeMode {
  return state.codeMode ?? (getOverride(state.overrides, mcpAutoCodemodeId) === false ? 'off' : 'auto');
}
function writeExtensionState(directory: string, persisted: ExtensionState) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, 'extensions.json');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}

export function setPublicSearchConsent(directory: string, keenablePublic: boolean) {
  writeExtensionState(directory, { ...readExtensionState(directory), webSearch: { keenablePublic } });
}

async function resolveGlobal() {
  const agentDir = globalAgentDir();
  const path = join(agentDir, 'settings.json');
  const settingsManager = SettingsManager.inMemory(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {}, { projectTrusted: false });
  const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager, builtinExtensions: builtins });
  // Settings must not install missing packages on the UI or agent startup path.
  return manager.resolve(async () => 'skip');
}
export interface PiExtension {
  id: string;
  name: string;
  source: string;
  path: string;
  enabled: boolean;
  bundled: boolean;
  required: boolean;
  fastScope?: ExtensionState['fastScope'];
}
function getOverride(state: Record<string, boolean>, id: string): boolean | undefined {
  return Object.hasOwn(state, id) ? state[id] : undefined;
}
export async function extensionCatalog(directory: string) {
  const persisted = readExtensionState(directory);
  const state = persisted.overrides;
  const resources = await resolveGlobal();
  const { identity, isBundled, pkgCache } = discoveryIndex();
  const extensions: PiExtension[] = bundledExtensions.map(({ defaultEnabled, ...extension }) => ({ ...extension, source: extension.id,
    ...(extension.id === fastId ? { fastScope: persisted.fastScope ?? 'session' } : {}),
    enabled: extension.required || (getOverride(state, extension.id) ?? defaultEnabled), bundled: true }));
  const seen = new Set(extensions.map(extension => extension.id));
  for (const resource of resources.extensions) {
    if (resource.path.startsWith('builtin:') || isBundled(resource)) continue;
    const id = identity(resource.path);
    if (seen.has(id)) continue;
    seen.add(id);
    extensions.push({ id, name: extensionName(resource, pkgCache), source: resource.metadata.source,
      path: resource.path, enabled: getOverride(state, id) === true, bundled: false, required: false });
  }
  const globalDirectory = globalAgentDir();
  const codeMode = resolveCodeMode(persisted);
  const webSearchEnabled = getOverride(state, webSearchId) ?? bundledDefault(webSearchId);
  return {
    globalDirectory,
    codeMode,
    mcpAutoCodemode: codeMode !== 'off',
    extensions,
    webSearch: {
      keenablePublic: webSearchEnabled && publicConsentInDir(directory, persisted.webSearch?.keenablePublic),
      hasDedicatedApi: hasConfiguredDedicatedSearchApiInDir(directory, globalDirectory),
    },
  };
}
export async function setExtensionEnabled(
  directory: string,
  id: string,
  enabled: boolean,
  options?: { keenablePublic?: boolean; fastScope?: ExtensionState['fastScope']; codeMode?: CodeMode },
) {
  if (id === trimId) throw new Error('Bundled pi-trim is required and cannot be changed');
  const catalog = await extensionCatalog(directory);
  if (id !== mcpAutoCodemodeId && !catalog.extensions.some(extension => extension.id === id)) throw new Error('Unknown Pi extension');
  const persisted = readExtensionState(directory);
  if (options?.codeMode !== undefined && (id !== mcpAutoCodemodeId || !isCodeMode(options.codeMode)
    || enabled !== (options.codeMode !== 'off'))) throw new Error('Invalid Pi^n Code Mode');
  if (id === mcpAutoCodemodeId) persisted.codeMode = options?.codeMode ?? (enabled ? 'auto' : 'off');
  persisted.overrides[id] = enabled;
  if (id === fastId) {
    // Configure can save a scope before Add. A plain Remove clears the global default.
    const scope = options?.fastScope ?? (enabled ? persisted.fastScope ?? 'session' : undefined);
    if (scope !== undefined && scope !== 'session' && scope !== 'global') throw new Error('Invalid Pi^n Fast scope');
    persisted.fastScope = scope;
  }
  if (id === webSearchId && options?.keenablePublic !== undefined) {
    persisted.webSearch = { keenablePublic: options.keenablePublic };
  }
  writeExtensionState(directory, persisted);
  return extensionCatalog(directory);
}

// Only the two pinned adapters have a separate import and factory boundary.
// Consume the prepared module once: /reload must get fresh module-local state.
async function prepareBundled(name: string, load: typeof loadBundledWebSearch): Promise<Exclude<InlineExtension, Function>> {
  let first: Awaited<ReturnType<typeof load>> | undefined = await load();
  return { name, factory: async pi => {
    const factory = first;
    first = undefined;
    await (factory ?? await load())(pi);
  } };
}

// Pi resolves resumed tools and MCP discovery at session_start. Run after MCP
// so the first script sees native Bash with the session timer already bound.
// A prepared import is just a hint and has no session state until mounted.
function timeoutExtension(bridge: BashTimeoutBridge, prepared?: (pi: ExtensionAPI) => void | Promise<void>): InlineExtension {
  return { name: simpleTimeoutName, factory(pi) {
    const scripts = scriptJobCommand(bridge);
    const starts = new Set<(event: SessionStartEvent, ctx: ExtensionContext) => unknown>();
    let installed = false;
    // The same bridge survives /reload; do not reuse the old plugin's job owner.
    pi.on('session_shutdown', () => bridge.reset());
    const active = () => pi.getActiveTools().includes('codemode');
    pi.on('session_start', async (event, ctx) => {
      if (!installed) {
        // Pi snapshots the current event's handlers before dispatch. Collect
        // the plugin's start handlers and deliver this same event exactly once.
        const pluginApi: ExtensionAPI = {
          ...pi,
          on: new Proxy(pi.on, {
            apply(register, _, [name, handler]) {
              if (name !== 'session_start') return Reflect.apply(register, pi, [name, handler]);
              starts.add(handler);
              return () => starts.delete(handler);
            },
          }),
          registerCommand(name, command) {
            if (name !== 'bg') return pi.registerCommand(name, command);
            pi.registerCommand(name, {
              ...command,
              description: 'List or stop background jobs. Outside Code Mode, /bg on|off sets the Bash default.',
              getArgumentCompletions: prefix => active()
                ? ('stop'.startsWith(prefix.trim()) ? [{ value: 'stop', label: 'stop' }] : null)
                : command.getArgumentCompletions?.(prefix) ?? null,
              handler(args, ctx) {
                const id = /^stop\s+(\S+)$/.exec(args.trim().toLowerCase())?.[1];
                if (active() || (id && bridge.jobs?.isCodemode(id))) return scripts.handler(args, ctx);
                return command.handler(args, ctx);
              },
            });
          },
        };
        const factory = prepared ?? await loadBundledSimpleTimeout(bridge);
        await factory(pluginApi);
        installed = true;
      }
      // Foreground-only sessions also recover the timer from legacy Bash declarations.
      const startup = timeoutStartupContext(ctx);
      for (const start of starts) await start(event, startup);
      bridge.setCodeMode?.(active());
    });
    pi.on('before_agent_start', () => bridge.setCodeMode?.(active()));
  } };
}

export async function prepareHostExtensions(directory: string, role: string) {
  // Preferences here are only hints. Malformed settings or failed imports are
  // handled on the ordinary binding path, not cached as permanent failures.
  let preferences: ExtensionState;
  try { preferences = readExtensionState(directory); } catch { return undefined; }
  const state = preferences.overrides;
  const enabled = (id: string) => getOverride(state, id) ?? bundledDefault(id);
  // Planner owns Bash even before tool registration. A node acquires it
  // through its workspace policy; Serial leaves Bash to the timeout adapter.
  const bridge = createBashTimeoutBridge(role);
  const [search, timeout] = await Promise.all([
    enabled(webSearchId) ? prepareBundled(webSearchExtension.name, loadBundledWebSearch).catch(() => undefined) : undefined,
    enabled(simpleTimeoutId)
      ? prepareBundled(simpleTimeoutName, () => loadBundledSimpleTimeout(bridge))
        .then(prepared => timeoutExtension(bridge, prepared.factory)).catch(() => undefined) : undefined,
  ]);
  return { role, search, timeout, bridge };
}

export type PreparedExtensions = Awaited<ReturnType<typeof prepareHostExtensions>>;

export async function executionResources(args: string[], directory: string, role = process.env.PI_N_MODE,
  prepared?: PreparedExtensions) {
  // Standalone main-composer commands share Direct's settings surface, not
  // the foreground-only policy of a Compile node or Merger.
  const mainCommands = !process.env.PI_N_AGENT_KIND && process.env.PI_N_COMMAND_PROJECT !== undefined;
  const boundRole = role === 'node' && (process.env.PI_N_AGENT_KIND === 'serial' || mainCommands) ? 'direct' : role;
  // ACP authorizes one foreground turn. Keep Planner's workspace and tools,
  // but use the same foreground-only job policy as the Direct ACP worker.
  const acpPlanner = boundRole === 'planner' && process.env.PI_N_ACP_COMPILE === 'true';
  if (prepared?.role !== boundRole || acpPlanner) prepared = undefined;
  const preferences = readExtensionState(directory);
  const state = preferences.overrides;
  // The Merger has a fixed allowlist and never mounts Pi's Code Mode or MCP extensions.
  const codeMode = role === 'planner' || role === 'node' ? resolveCodeMode(preferences) : 'auto';
  const parsed = parsePiArgs(args);
  const discoverExtensions = !args.includes('--no-extensions') && !args.includes('-ne');
  const discoverSkills = !args.includes('--no-skills') && !args.includes('-ns');
  const simpleTimeoutAllowed = role === 'planner' || role === 'node' || role === 'merger';
  const simpleTimeoutEnabled = simpleTimeoutAllowed && discoverExtensions && (getOverride(state, simpleTimeoutId) ?? bundledDefault(simpleTimeoutId));
  // A home Planner installs the workspace bash tool only at Run admission.
  // Keep its timeout settings on the bridge even before that host exists.
  const bridge = prepared?.bridge ?? createBashTimeoutBridge(acpPlanner ? 'node' : boundRole);
  const bashTimeoutBridge = simpleTimeoutEnabled ? bridge : undefined;
  const extensionFactories: InlineExtension[] = [{
    name: workspacePolicyName,
    factory: bashTimeoutBridge ? createWorkspacePolicy(bashTimeoutBridge) : workspacePolicy,
  }];
  if ((role === 'planner' || role === 'node') && args.some((arg, index) => arg === '--mode' && args[index + 1] === 'rpc')) {
    extensionFactories.push(composerCommandsExtension);
  }
  const extensions: string[] = [];
  const skills: string[] = [];
  const allowed = (role === 'planner' || role === 'node') && (discoverExtensions || discoverSkills);
  if (allowed) {
    const settingsManager = SettingsManager.create(process.cwd(), directory, { projectTrusted: args.includes('--approve') });
    const manager = new DefaultPackageManager({ cwd: process.cwd(), agentDir: directory, settingsManager, builtinExtensions: builtins });
    // Independent discovery only. Both inputs remain fresh for this binding;
    // precedence and factory initialization are applied after both complete.
    const [global, local] = await Promise.all([resolveGlobal(), manager.resolve(async () => 'skip')]);
    const { identity, isBundled, pkgCache } = discoveryIndex();
    const sameGlobalAndDedicated = identity(directory) === identity(globalAgentDir());
    const globalById = new Map<string, typeof global.extensions[number]>();
    const globalByKey = new Map<string, typeof global.extensions[number]>();
    for (const r of global.extensions) {
      if (r.path.startsWith('builtin:') || isBundled(r)) continue;
      globalById.set(identity(r.path), r);
      globalByKey.set(resourceKey(r, pkgCache), r);
    }
    const seenExtensions = new Set<string>();
    const seenKeys = new Set<string>();
    const localPackages = new Set<string>();
    const localKeys = new Set<string>();

    const normalizePkg = (pkg: string) => process.platform === 'win32' ? pkg.toLowerCase() : pkg;
    for (const resource of local.extensions) {
      if (isBundled(resource)) continue;
      const pkg = extensionPackageName(resource, pkgCache);
      if (pkg) localPackages.add(normalizePkg(pkg));
      localKeys.add(resourceKey(resource, pkgCache));
    }

    const candidateList = discoverExtensions
      ? [
          ...local.extensions.map(resource => ({ resource, isLocal: true })),
          ...global.extensions.map(resource => ({ resource, isLocal: false })),
        ]
      : [];

    for (const { resource, isLocal } of candidateList) {
      if (isBundled(resource)) continue; // Use only the selected bundled copies, never global/project duplicates.
      const builtin = resource.path.startsWith('builtin:');
      const id = identity(resource.path);
      const key = resourceKey(resource, pkgCache);
      const pkg = extensionPackageName(resource, pkgCache);
      const normalizedPkg = pkg ? normalizePkg(pkg) : undefined;

      if (!isLocal) {
        if (normalizedPkg && localPackages.has(normalizedPkg)) continue;
        if (localKeys.has(key) || seenKeys.has(key)) continue;
      }

      const original = builtin ? global.extensions.find(r => r.path === id) : (globalById.get(id) ?? globalByKey.get(key));
      const originalId = original ? identity(original.path) : undefined;
      const explicitOverride = getOverride(state, id) ?? (originalId ? getOverride(state, originalId) : undefined);
      // Discovered external Pi extensions are opt-in: users must explicitly add
      // them in Pi^n Settings before they are mounted. Trusted project-local
      // and dedicated-only Pi^n extensions keep their local enable state.
      const requiresOptIn = !isLocal || (resource.metadata.scope === 'user' && (sameGlobalAndDedicated || original !== undefined));
      const enabled = builtin
        ? (original?.enabled ?? true) && (local.extensions.find(r => r.path === id)?.enabled ?? true)
        : requiresOptIn
          ? explicitOverride === true
          : (explicitOverride ?? resource.enabled);

      if (!enabled || seenExtensions.has(id) || seenKeys.has(key)) continue;
      seenExtensions.add(id);
      seenKeys.add(key);
      extensions.push(resource.path);
    }
    if (discoverSkills) {
      const seenSkills = new Set<string>();
      const seenSkillKeys = new Set<string>();
      const localSkillKeys = new Set<string>();

      for (const resource of local.skills) {
        localSkillKeys.add(skillKey(resource, pkgCache));
      }

      const candidateSkills = [
        ...local.skills.map(resource => ({ resource, isLocal: true })),
        ...global.skills.map(resource => ({ resource, isLocal: false })),
      ];

      for (const { resource, isLocal } of candidateSkills) {
        const id = identity(resource.path);
        const key = skillKey(resource, pkgCache);

        if (!isLocal && localSkillKeys.has(key)) continue;
        if (resource.enabled && !seenSkills.has(id) && !seenSkillKeys.has(key)) {
          seenSkills.add(id);
          seenSkillKeys.add(key);
          skills.push(resource.path);
        }
      }
    }
    // Web search is enabled by default for Planner/Node and only augments roles
    // that already receive user extensions.
    if (discoverExtensions && (getOverride(state, webSearchId) ?? bundledDefault(webSearchId))) {
      extensionFactories.push(prepared?.search ?? webSearchExtension);
    }
    if (discoverExtensions && (getOverride(state, fastId) ?? bundledDefault(fastId))) {
      extensions.push(bundledFast);
    }
    const discovery = discoveryExtensions(codeMode, directory, globalAgentDir, bridge, simpleTimeoutEnabled);
    const index = extensions.indexOf('builtin:codemode');
    if (codeMode === 'auto' && index >= 0) {
      // Preserve Pi's built-in opt-out and replacement semantics.
      extensionFactories.push({ name: 'codemode', builtin: true, replaceable: true, factory: discovery.codemode });
    } else if (discoverExtensions && codeMode !== 'auto') {
      if (index >= 0) extensions.splice(index, 1);
      extensionFactories.push({ name: 'pi-n-codemode', factory: discovery.codemode });
    }
    if (extensions.includes('builtin:mcp')) {
      extensions.splice(extensions.indexOf('builtin:mcp'), 1);
      // Pi's --no-mcp filter applies only to builtin:mcp, not our inline replacement.
      if (!parsed.noMcp) extensionFactories.push({ name: 'pi-n-mcp', factory: discovery.mcp });
    }
  }
  if (simpleTimeoutEnabled && bashTimeoutBridge) {
    extensionFactories.push(prepared?.timeout ?? timeoutExtension(bashTimeoutBridge));
  }
  const continuityAllowed = role === 'planner' || role === 'node' || role === 'merger';
  if (continuityAllowed && discoverExtensions && (getOverride(state, continuityId) ?? bundledDefault(continuityId))) {
    extensions.push(bundledContinuity);
  }
  // Idle conversations discover commands via a short-lived catalog worker.
  // Only Direct and Planner sessions run goals, never Compile nodes or Merger.
  const goalAllowed = boundRole === 'planner' || boundRole === 'direct';
  if (goalAllowed && discoverExtensions && (getOverride(state, goalRailId) ?? bundledDefault(goalRailId))) {
    extensions.push(bundledGoalRail);
  }
  extensions.push(bundledTrim);
  // Pi applies the last --exclude-tools. Keep caller exclusions (including
  // Planner write restrictions) and filter the registry used by nested calls.
  const excluded = new Set([...(parsed.excludeTools ?? []), 'grep', 'find', 'ls']);
  const separator = args.indexOf('--');
  const optionsEnd = separator === -1 ? args.length : separator;
  return {
    // Only explicit, selected resources reach Pi; no automatic second loading.
    args: [...args.slice(0, optionsEnd), '--exclude-tools', [...excluded].join(','), '--no-extensions', '--no-skills',
      ...extensions.flatMap(path => ['--extension', path]), ...skills.flatMap(path => ['--skill', path]), ...args.slice(optionsEnd)],
    extensionFactories,
  };
}
