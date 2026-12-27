// Discover resources without loading extension code or changing the user's Pi config.
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { renameWithRetry } from './atomic-file.mjs';
import { isCaseInsensitive, pathKey, toHostInput } from './path-identity.mjs';
import { discoveryExtensions, type CodeMode } from './codemode-discovery.ts';
import { bundled, declarations as bundledExtensions, extensionRevision } from './extension-manifest.mjs';
import { parsePiArgs, SettingsManager, type InlineExtension } from './pi-compat.ts';
import { assertCurrentPiDirectories, resolveInstalledPackages, resolvePiCliInput } from './pi-cli-compat.ts';
import { assertCurrentPiSettings } from './pi-storage-compat.ts';
import { createBashTimeoutBridge, loadBundledSimpleTimeout } from './bash-timeout.ts';
import { composerCommandsExtension, rpcQueueExtension } from './rpc-extensions.ts';
import { loadBundledWebSearch } from './web-search.ts';
import { continuity } from './continuity.ts';
import { enabledFor, fastId, readExtensionPreferences } from './extension-preferences.mjs';
import { hasConfiguredDedicatedSearchApiInDir, publicConsentInDir } from './search-credentials.mjs';
import workspacePolicy, { createWorkspacePolicy } from './prompt-extension.ts';

// Native ESM reuses the already loaded Pi SDK. Passing this mandatory adapter
// through jiti would load its relative SDK dependency graph a second time.
// Import only code here: the factory captures task paths/role after binding.
export const workspacePolicyName = 'pi-n-workspace-policy';
export const simpleTimeoutName = bundled.timeout.name;

export const mcpAutoCodemodeId = 'pi-n:mcp-auto-codemode';
export const openaiCodeModeOnlyId = 'pi-n:openai-codemode-only';
const loadedRevision = extensionRevision();
function checkRevision() {
  if (extensionRevision() !== loadedRevision) throw new Error('Pi runtime changed; restart Piⁿ');
}
const builtins = ['llama.cpp', 'codemode', 'tool-search', 'mcp'];
// Keep the named adapter/test API, not a second registration list.
export const { id: trimId, path: bundledTrim } = bundled.trim;
export const { id: continuityId, path: bundledContinuity } = bundled.continuity;
export const continuityPath = 'builtin:' + bundled.continuity.name;
export const { id: goalRailId, path: bundledGoalRail } = bundled.goal;
export const { id: simpleTimeoutId, path: bundledSimpleTimeout } = bundled.timeout;
export const { id: webSearchId, path: bundledWebSearch } = bundled.search;
export const bundledFast = bundled.fast.path;
export { fastId };
export const webSearchExtension: InlineExtension = {
  name: bundled.search.name, factory: async pi => { await (await loadBundledWebSearch())(pi); },
};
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
    if (resource.path.startsWith('builtin:')) return resource.path === continuityPath;
    const { scope, baseDir, source, packageRoot } = resource.metadata;
    if (bundledExtensions.some(extension => source === extension.id || source.startsWith(`${extension.id}@`))) return true;
    // The standalone user extension also registers /fast. Leave its settings intact for Pi.
    if (scope === 'user' && baseDir && keyCase(basename(resource.path), resource.path) === 'openai-fast.ts' &&
      identity(resource.path) === identity(join(baseDir, 'extensions', 'openai-fast.ts'))) return true;
    bundledPaths ??= new Set(bundledExtensions.flatMap(item =>
      item.npm ? [identity(item.path), identity(item.directory)] : [identity(item.path)]));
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
  checkRevision();
  return readExtensionPreferences(directory);
}
function resolveCodeMode(state: ExtensionState): CodeMode {
  return state.codeMode ?? 'auto';
}
function openaiCodeModeOnly(state: ExtensionState) {
  return getOverride(state.overrides, openaiCodeModeOnlyId) ?? true;
}
function writeExtensionState(directory: string, persisted: ExtensionState) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, 'extensions.json');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    renameWithRetry(temporary, target);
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
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {};
  assertCurrentPiSettings(settings);
  const settingsManager = SettingsManager.inMemory(settings, { projectTrusted: false });
  return resolveInstalledPackages({ cwd: agentDir, agentDir, settingsManager, builtinExtensions: builtins });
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
  const extensions: PiExtension[] = bundledExtensions.map(item => ({
    id: item.id, name: item.name, path: item.path, required: item.required, source: item.id,
    ...(item.id === fastId ? { fastScope: persisted.fastScope ?? 'session' } : {}),
    enabled: enabledFor(item, state), bundled: true }));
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
  const webSearchEnabled = enabledFor(bundled.search, state);
  return {
    globalDirectory,
    extensionRevision: loadedRevision,
    codeMode,
    openaiCodeModeOnly: openaiCodeModeOnly(persisted),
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
  if (id !== mcpAutoCodemodeId && id !== openaiCodeModeOnlyId && !catalog.extensions.some(extension => extension.id === id)) {
    throw new Error('Unknown Pi extension');
  }
  const persisted = readExtensionState(directory);
  if (id === mcpAutoCodemodeId) {
    if (!isCodeMode(options?.codeMode) || enabled !== (options.codeMode !== 'off')) {
      throw new Error('Invalid Pi^n Code Mode');
    }
    persisted.codeMode = options.codeMode;
    delete persisted.overrides[id];
  } else {
    if (options?.codeMode !== undefined) throw new Error('Invalid Pi^n Code Mode');
    persisted.overrides[id] = enabled;
  }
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

export async function prepareHostExtensions(directory: string, role: string) {
  // Preferences here are only hints. Malformed settings or failed imports are
  // handled on the ordinary binding path, not cached as permanent failures.
  let preferences: ExtensionState;
  try { preferences = readExtensionState(directory); } catch { return undefined; }
  const state = preferences.overrides;
  // Planner owns Bash even before tool registration. A node acquires it
  // through its workspace policy; Serial leaves Bash to the timeout adapter.
  const bridge = createBashTimeoutBridge(role);
  const [search, timeout] = await Promise.all([
    enabledFor(bundled.search, state, role) ? prepareBundled(webSearchExtension.name, loadBundledWebSearch).catch(() => undefined) : undefined,
    enabledFor(bundled.timeout, state, role)
      ? prepareBundled(simpleTimeoutName, () => loadBundledSimpleTimeout(bridge)).catch(() => undefined) : undefined,
  ]);
  return { role, search, timeout, bridge };
}

export type PreparedExtensions = Awaited<ReturnType<typeof prepareHostExtensions>>;

export type CliResourceContext = { cwd: string; settingsManager: SettingsManager };
export type ResourcePaths = { extensions: string[]; skills: string[] };
export type CliDiscovery = (context: CliResourceContext) => Promise<ResourcePaths & {
  extensionFactories: InlineExtension[];
  filterExplicit(paths: string[]): string[];
  refreshPaths(live: CliResourceContext): Promise<ResourcePaths>;
}>;

// Pi owns argv, explicit paths and project trust. The launch can prewarm a
// Bash bridge for the first binding only. Session switches get fresh adapters.
export function executionResourcePlan(input: string[], defaultDirectory: string, role = process.env.PI_N_MODE,
  prepared?: PreparedExtensions) {
  return (context: CliResourceContext) => {
    const initial = prepared;
    prepared = undefined;
    return executionResources(input, defaultDirectory, role, initial, context);
  };
}

export async function executionResources(input: string[], defaultDirectory: string, role = process.env.PI_N_MODE,
  prepared?: PreparedExtensions, context?: CliResourceContext) {
  const { args, agentDir } = resolvePiCliInput(input);
  const directory = agentDir ?? defaultDirectory;
  // Standalone main-composer commands share Direct's settings surface, not
  // the foreground-only policy of a Compile node or Merger.
  const mainCommands = !process.env.PI_N_AGENT_KIND && process.env.PI_N_COMMAND_PROJECT !== undefined;
  const boundRole = role === 'node' && (process.env.PI_N_AGENT_KIND === 'serial' || mainCommands) ? 'direct' : role;
  // An idle command worker runs a single command with no execution to keep
  // open. Every real role (Planner, Direct, Graph node) owns background jobs
  // uniformly, including under ACP.
  const foregroundOnly = boundRole === 'node' && process.env.PI_N_COMMAND_PROJECT !== undefined;
  if (prepared?.role !== boundRole || foregroundOnly) prepared = undefined;
  const preferences = readExtensionState(directory);
  const state = preferences.overrides;
  // The Merger has a fixed allowlist and never mounts Pi's Code Mode or MCP extensions.
  const workspace = role === 'planner' || role === 'node';
  const codeMode = workspace ? resolveCodeMode(preferences) : 'auto';
  const parsed = parsePiArgs(args);
  // Only Pi can distinguish an option from a flag value or literal prompt.
  const extensions = !parsed.noExtensions;
  const selection = {
    directory, projectTrusted: parsed.projectTrustOverride ?? false,
    discoverExtensions: workspace && extensions, discoverSkills: workspace && !parsed.noSkills,
    builtinCodeMode: codeMode === 'auto', builtinMcp: !parsed.noMcp,
    role: boundRole ?? '', extensions,
  };
  const simpleTimeoutEnabled = enabledFor(bundled.timeout, state, selection.role, extensions);
  // A home Planner installs the workspace bash tool only at Run admission.
  // Keep its timeout settings on the bridge even before that host exists.
  const bridge = prepared?.bridge ?? createBashTimeoutBridge(foregroundOnly ? 'foreground' : boundRole);
  const bashTimeoutBridge = simpleTimeoutEnabled ? bridge : undefined;
  const extensionFactories: InlineExtension[] = [{
    name: workspacePolicyName,
    factory: bashTimeoutBridge ? createWorkspacePolicy(bashTimeoutBridge) : workspacePolicy,
  }];
  if (parsed.mode === 'rpc') {
    extensionFactories.push(rpcQueueExtension);
    if (workspace) extensionFactories.push(composerCommandsExtension);
  }
  if (selection.discoverExtensions) {
    const discovery = discoveryExtensions(codeMode, directory, globalAgentDir, bridge, simpleTimeoutEnabled,
      openaiCodeModeOnly(preferences));
    // Only the operator's agent directory may grant remote delegation. Do
    // not consult project files, or load a network client during prewarm.
    if (existsSync(join(directory, 'a2a.json'))) {
      const { hasA2aAgents } = await import('./a2a/settings.mjs');
      if (await hasA2aAgents(directory)) {
        const { a2aExtension } = await import('./a2a/tool.ts');
        extensionFactories.push(a2aExtension(directory, discovery.bindDelegation));
      }
    }
    if (enabledFor(bundled.search, state, selection.role, extensions)) {
      extensionFactories.push(prepared?.search ?? webSearchExtension);
    }
    if (selection.builtinCodeMode) {
      // Preserve Pi's built-in opt-out and replacement semantics.
      extensionFactories.push({ name: 'codemode', builtin: true, replaceable: true, factory: discovery.codemode });
    } else {
      extensionFactories.push({ name: 'pi-n-codemode', replaceable: true, factory: discovery.codemode });
    }
    // Bind a replacement for Pi's built-in, leaving activation to the paths
    // selected after trust resolution. Pi delays built-ins until its final pass.
    if (selection.builtinMcp) {
      extensionFactories.push({ name: 'mcp', builtin: true, replaceable: true, factory: discovery.mcp });
    }
  }
  if (simpleTimeoutEnabled && bashTimeoutBridge) {
    extensionFactories.push(prepared?.timeout ?? {
      name: simpleTimeoutName, factory: async pi => (await loadBundledSimpleTimeout(bashTimeoutBridge))(pi),
    });
  }

  // Keep continuity in its original path order (before /goal), including
  // on reload. Pi only runs this factory when resourcePaths selects it.
  if (extensions && bundled.continuity.roles.includes(selection.role)) {
    extensionFactories.push({ name: bundled.continuity.name, builtin: true, factory: continuity });
  }

  // Pi retains the selected factories for this loader. A trust decision or a
  // reload rescans files and overrides without constructing another set of
  // clients, script policies or Bash bridges from a different Harness choice.
  const paths = await resourcePaths(selection, state, context);
  return {
    ...paths, extensionFactories,
    // Pi has resolved the CLI paths. An explicit reference to the managed
    // copy cannot bypass Remove or register the raw package beside its adapter.
    filterExplicit(paths: string[]) {
      if (!paths.length) return paths;
      const { isBundled } = discoveryIndex();
      return paths.filter(path => !isBundled({ path, metadata: { source: path, scope: 'cli' } }));
    },
    refreshPaths: async (live = context) => {
      const next = readExtensionState(directory);
      // Pi keeps the original inline factories and their Bash bridge. Never
      // reload an obsolete factory after its grant has changed.
      if ([bundled.search, bundled.timeout].some(item =>
        enabledFor(item, state, selection.role, extensions) !== enabledFor(item, next.overrides, selection.role, extensions))) {
        throw new Error('Pi extension factories changed; restart the session');
      }
      return resourcePaths(selection, next.overrides, live);
    },
  };
}

type ResourceSelection = {
  directory: string; projectTrusted: boolean;
  discoverExtensions: boolean; discoverSkills: boolean;
  builtinCodeMode: boolean; builtinMcp: boolean;
  role: string; extensions: boolean;
};

async function resourcePaths(selection: ResourceSelection, state: ExtensionState['overrides'],
  context?: CliResourceContext): Promise<ResourcePaths> {
  const { directory, projectTrusted, discoverExtensions, discoverSkills } = selection;
  const extensions: string[] = [];
  const skills: string[] = [];
  if (discoverExtensions || discoverSkills) {
    const cwd = context?.cwd ?? process.cwd();
    // A bound session may have resolved trust through a remembered decision,
    // a prompt or an extension. A standalone preview has only explicit flags.
    if (!context) assertCurrentPiDirectories(cwd, directory, projectTrusted);
    const settingsManager = context?.settingsManager ?? SettingsManager.create(cwd, directory, { projectTrusted });
    // Independent discovery only. Both inputs remain fresh for this binding;
    // precedence and factory initialization are applied after both complete.
    const [global, local] = await Promise.all([
      resolveGlobal(), resolveInstalledPackages({ cwd, agentDir: directory, settingsManager, builtinExtensions: builtins }),
    ]);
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
      if (resource.path === 'builtin:codemode' && !selection.builtinCodeMode) continue;
      if (resource.path === 'builtin:mcp' && !selection.builtinMcp) continue;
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
  }
  // Factories above own their adapters. Required trim remains last even
  // with --no-extensions. Reload derives paths from the live overrides.
  for (const item of bundledExtensions) {
    if (!item.factory && !item.required && enabledFor(item, state, selection.role, selection.extensions)) {
      extensions.push(item === bundled.continuity ? continuityPath : item.path);
    }
  }
  extensions.push(bundledTrim);
  return { extensions, skills };
}
