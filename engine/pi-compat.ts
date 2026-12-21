// Pi^n's source-level CLI and session binding. Provider-only startup uses the
// separate, narrow pi-provider-compat.ts binding instead of the SDK barrel.
export {
  createMcpExtension,
  createCodemodeExtension,
  createBashToolDefinition,
  createLocalBashOperations,
  truncateTail,
  createReadToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
} from '../pi/packages/coding-agent/src/index.ts';
export type { AgentSession, AgentSessionEvent, ExtensionAPI, BashOperations, BashToolOptions, ExtensionContext, ExtensionToolContext, SessionStartEvent, ToolDefinition, AgentToolResult, CodemodeToolDetails } from '../pi/packages/coding-agent/src/index.ts';

export { obj, str } from '../pi/packages/schema/src/index.ts';
export { type AssistantMessage, contentText, getPromptCacheTtlMs } from '../pi/packages/ai/src/index.ts';
export { writeRawStdout } from '../pi/packages/coding-agent/src/core/output-guard.ts';
import { FileSettingsStorage, SettingsManager } from '../pi/packages/coding-agent/src/core/settings-manager.ts';
export { SettingsManager };
import { assertCurrentPiSettings, guardPiSettingsStorage } from './pi-provider-compat.ts';
export { ModelRuntime, assertCurrentPiSettings, getModelThinkingCapabilities } from './pi-provider-compat.ts';

import { registerHooks } from 'node:module';
import { applyAgentDirArg } from '../pi/packages/coding-agent/src/cli/agent-dir-arg.ts';
import { parseArgs as parsePiArgs } from '../pi/packages/coding-agent/src/cli/args.ts';
export { parsePiArgs };

// Private path, MCP-config and CLI-setup touchpoints remain centralized here.
export { CODEMODE_OPTIONS_PREFIX } from '../pi/packages/codemode/src/source.ts';
export { loadMcpConfig, OVERRIDE_KEYS as MCP_OVERRIDE_KEYS } from '../pi/packages/coding-agent/src/extensions/mcp/config.ts';
export { MCP_SERVERS_SECTION, renderServersSection } from '../pi/packages/coding-agent/src/extensions/mcp/index.ts';
export type { LoadedMcpConfig, McpServerEntry } from '../pi/packages/coding-agent/src/index.ts';
export { validateMcpServerConfig } from '../pi/packages/coding-agent/src/core/mcp-servers.ts';
export { isMcpServerOverride, mcpNamespace } from '../pi/packages/mcp/src/index.ts';
export { CONFIG_DIR_NAME } from '../pi/packages/coding-agent/src/config.ts';
export { resolveToCwd } from '../pi/packages/coding-agent/src/core/tools/path-utils.ts';
import type { BeforeAgentStartEvent } from '../pi/packages/coding-agent/src/index.ts';
import { type AgentSession, SessionManager as SdkSessionManager, DefaultPackageManager as SdkPackageManager,
  getAgentDir } from '../pi/packages/coding-agent/src/index.ts';
export { getAgentDir };
export { type ExtensionFactory, type MainOptions, type InlineExtension, type AgentSessionServices,
  type CreateAgentSessionServicesOptions, type CreateAgentSessionFromServicesOptions,
  createAgentSessionFromServices } from '../pi/packages/coding-agent/src/index.ts';
export { runToolCall, type AgentToolCall, type AgentToolCallOutcome } from '../pi/packages/agent/src/index.ts';
import type { NestedToolCallHost } from '../pi/packages/coding-agent/src/core/nested-tool-calls.ts';
export { NestedCallRecorder } from '../pi/packages/coding-agent/src/core/nested-tool-calls.ts';
export { combineUsage } from '../pi/packages/coding-agent/src/core/usage-totals.ts';
import { restoreLegacyPlannerMessage } from './contracts/planner-steer.ts';
import { join } from 'node:path';
import { existsSync, fstatSync, readFileSync, readdirSync, mkdirSync, openSync, readSync, writeFileSync, closeSync } from 'node:fs';
import { serializeSessionBranch } from '../pi/packages/coding-agent/src/core/session-export.ts';
import { migrateKeybindingsConfig } from '../pi/packages/coding-agent/src/core/keybindings.ts';
import { resolvePath as resolvePiPath } from '../pi/packages/coding-agent/src/utils/paths.ts';
export { normalizePath } from '../pi/packages/coding-agent/src/utils/paths.ts';
import { resolveAgentDir } from './agent-dir.mjs';

export function extensionLoaderModules() {
  return Promise.all([
    import('../pi/packages/coding-agent/src/core/extensions/jiti-loader.ts'),
    import('../pi/packages/coding-agent/src/core/extensions/virtual-modules.ts'),
  ]);
}

// Source spares and the read-only Graph cache can pay the SDK import cost early.
// Only import code: no client, model selection, credentials or extension factories.
// A broken optional transport must not prevent a different provider from binding.
export async function prepareHostImports() {
  await Promise.allSettled([
    extensionLoaderModules(),
    import('../pi/packages/ai/src/api/openai-completions.ts'),
    import('../pi/packages/ai/src/api/openai-responses.ts'),
    import('../pi/packages/ai/src/api/openai-codex-responses.ts'),
  ]);
}

// AgentSession has no public publisher for SDK-dispatched child calls.
// Keep Pi's extension-before-subscriber order on the originating runner.
export function nestedEventPublisher(session: AgentSession): NestedToolCallHost['emit'] {
  const runner = session.extensionRunner;
  return async event => {
    await runner.emit(event);
    session['_emit'](event);
  };
}

// Keep private SDK members behind operations with explicit owners. The host
// supplies policy and decides when these per-instance hooks are needed.
export type LoadoutOptions = BeforeAgentStartEvent['systemPromptOptions'];

export function interceptLoadout(session: AgentSession, project: (options: LoadoutOptions) => void) {
  const prepare = session['_preparePromptAndToolLoadout'];
  if (typeof prepare !== 'function') throw new Error('Unsupported Pi Code Mode loadout boundary');
  const intercept: typeof prepare = (options, ...rest) => {
    project(options);
    return prepare.call(session, options, ...rest);
  };
  session['_preparePromptAndToolLoadout'] = intercept;
  return () => {
    if (session['_preparePromptAndToolLoadout'] === intercept) session['_preparePromptAndToolLoadout'] = prepare;
  };
}

export function bindQueuePolling(agent: AgentSession['agent'], policy: {
  skipInitialSteer(): boolean;
  isRpc(): boolean;
  replacing(): boolean;
}) {
  // Pi polls again after an interrupted tool settles. Both RPC interrupt
  // paths (abort then prompt, or send a queue item) leave unread input with
  // the session. A native loop still uses Pi's own polling behavior.
  const createLoopConfig = agent['createLoopConfig'];
  agent['createLoopConfig'] = options => {
    if (policy.skipInitialSteer()) options = { ...options, skipInitialSteeringPoll: true };
    const config = createLoopConfig.call(agent, options);
    const signal = agent.signal;
    const rpc = policy.isRpc();
    for (const key of ['getSteeringMessages', 'getFollowUpMessages'] as const) {
      const poll = config[key];
      if (poll) config[key] = () => signal?.aborted && (rpc || policy.replacing()) ? Promise.resolve([]) : poll();
    }
    return config;
  };
}

// Pi can finish checking auth after another turn starts, choosing a queue
// instead of launching. These are its three commit points, immediately
// before setting the active run or publishing either display queue. Public
// Agent callbacks and preflight receipts happen after that publication.
export function bindInputAdmission(session: AgentSession, admission: {
  commit(work: () => Promise<void>): Promise<void>;
  allowed(): boolean;
}) {
  const start = session['_startRun'];
  const steer = session['_queueSteer'];
  const followUp = session['_queueFollowUp'];
  if (![start, steer, followUp].every(method => typeof method === 'function')) {
    throw new Error('Unsupported Pi session input boundary');
  }
  // before_agent_start can still be awaiting an extension. Its callback
  // precedes Agent.prompt and must not announce a cancelled turn as started.
  session['_startRun'] = (trigger, started) => admission.commit(() =>
    start.call(session, trigger, started && (() => { if (admission.allowed()) started(); })));
  session['_queueSteer'] = (...args) => admission.commit(() => steer.call(session, ...args));
  session['_queueFollowUp'] = (...args) => admission.commit(() => followUp.call(session, ...args));
}

// AgentSession exposes read-only display queues and only a whole-queue
// clear. A selected, already transformed item must bypass input hooks.
export function queueDisplay(session: AgentSession) {
  const lane = (steering: boolean) => steering ? session['_steeringMessages'] : session['_followUpMessages'];
  return {
    remove(steering: boolean, later: number, text: string) {
      const labels = lane(steering);
      const index = labels.length - 1 - later;
      if (labels[index] === text) labels.splice(index, 1);
    },
    restore(steering: boolean, text: string) { lane(steering).push(text); },
    prioritize(text: string) { lane(true).unshift(text); },
    publish() { session['_emitQueueUpdate'](); },
    start(...args: Parameters<AgentSession['_startRun']>) { return session['_startRun'](...args); },
  };
}

export function persistDraft(manager: SessionManager, directory: string) {
  const header = manager.getHeader()!;
  if (!directory || header.id !== process.env.PI_N_ACTIVE_RUN_ID) throw new Error('Draft session identity mismatch');
  // Enable Pi's ordinary first-message flush on the *same* manager. No
  // replacement, branch, entry copying, second session_start or early file.
  const stamp = header.timestamp.replace(/[:.]/g, '-');
  const file = join(directory, `${stamp}_${header.id}.jsonl`);
  // Make a renamed persistence field a type error on a Pi upgrade.
  manager['customSessionDir'] = directory;
  manager['sessionDir'] = directory;
  manager['sessionFile'] = file;
  manager['persist'] = true;
  markNewSession(manager);
}

// Upstream constructs these managers internally, including on session changes.
// ESM query URLs give the host private constructors. Ordinary SDK imports keep
// their own classes even when an extension starts another session in-process.
const piSource = new URL('../pi/packages/coding-agent/src/', import.meta.url);
const piModule = (path: string) => new URL(path, piSource).href;
const hostModule = (path: string) => piModule(path) + '?pi-n';
export type SessionManager = SdkSessionManager;
let hostManagers: ReturnType<typeof createHostManagers> | undefined;

// A workspace tool can be loaded by Pi's extension loader on its own. Only
// native host entrypoints need file or package managers and their policies.
export function getHostManagers() {
  return hostManagers ??= createHostManagers();
}

async function createHostManagers() {
  const [sessionModule, packageModule] = await Promise.all([
    import(hostModule('core/session-manager.ts')),
    import(hostModule('core/package-manager.ts')),
  ]);
  const SessionManager: typeof SdkSessionManager = sessionModule.SessionManager;
  const DefaultPackageManager: typeof SdkPackageManager = packageModule.DefaultPackageManager;
  if (SessionManager === SdkSessionManager || DefaultPackageManager === SdkPackageManager) {
    throw new Error('Piⁿ requires isolated Pi managers');
  }
  bindSessionFiles(SessionManager);
  // Restrict fallback only for the host's managed package directory.
  DefaultPackageManager.prototype['getLegacyGlobalNpmInstallPath'] = () => undefined;
  return { SessionManager, DefaultPackageManager };
}

// Pi's main() has no service factory option. Link only the CLI and the
// import paths to its manager constructors. Leave SDK, extension, tool and
// provider modules on their ordinary URLs. No hooks remain at execution time.
async function loadHostCli(bindings: string) {
  await getHostManagers();
  const entry = hostModule('main.ts');
  const commands = ['main.ts', 'cli/auth-check.ts', 'package-manager-cli.ts'];
  const commandUrls = new Set(commands.map(hostModule));
  const paths = [
    ...commands, 'core/agent-session-runtime.ts', 'core/export-html/index.ts',
    'modes/index.ts', 'modes/interactive/interactive-mode.ts', 'core/session-manager.ts',
    'core/agent-session-services.ts', 'core/resource-loader.ts', 'core/package-manager.ts',
  ];
  const scoped = new Map(paths.map(path => [piModule(path), hostModule(path)]));
  const parents = new Set(scoped.values());
  let linked = false;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (!parent || !parents.has(parent) || !specifier.startsWith('.')) return nextResolve(specifier, context);
      const target = new URL(specifier, parent).href;
      if (parent === entry && target === piModule('core/agent-session-services.ts')) {
        linked = true;
        return { url: bindings, shortCircuit: true };
      }
      if (commandUrls.has(parent) &&
          (target === piModule('core/model-runtime.ts') || target === piModule('core/settings-manager.ts'))) {
        return { url: bindings, shortCircuit: true };
      }
      const url = scoped.get(target);
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
  try {
    const [cli, services]: [typeof import('../pi/packages/coding-agent/src/main.ts'),
      typeof import('../pi/packages/coding-agent/src/core/agent-session-services.ts')] = await Promise.all([
      import(entry), import(hostModule('core/agent-session-services.ts')),
    ]);
    if (!linked) throw new Error('Unsupported Pi CLI session services binding');
    return { main: cli.main, createServices: services.createAgentSessionServices };
  } finally {
    hooks.deregister();
  }
}

// Link only the caller's CLI factory module. Preparation loads code without
// constructing a session, evaluating extensions or selecting a model.
export function linkPiCli(bindings: string) {
  return Promise.all([
    import('../pi/packages/coding-agent/src/cli/setup.ts'),
    loadHostCli(bindings),
  ]);
}

export async function loadPlannerFactory(path: string) {
  // Use the same Pi virtual modules even when the embedded Planner is
  // materialized in the Run directory outside the installation tree.
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  return createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true })
    .import<import('../pi/packages/coding-agent/src/index.ts').ExtensionFactory>(path, { default: true });
}

export const PI_N_SESSION_FORMAT = 1;

function checkSettingsFile(path: string) {
  if (!existsSync(path)) return;
  try { assertCurrentPiSettings(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))); }
  catch (error) {
    // Pi owns syntax and filesystem diagnostics.
    if (!(error instanceof SyntaxError || (error as NodeJS.ErrnoException).code)) throw error;
  }
}

// Package commands and sign-in also use settings without creating a session.
// Put the same guard under every CLI manager's file lock. An approval can
// happen later, after the pre-trust extensions have supplied their decision.
export function createCliSettings(cwd: string, agentDir = getAgentDir(),
  options: Parameters<typeof SettingsManager.create>[2] = {}) {
  const checkProject = () => checkSettingsFile(join(resolvePiPath(cwd), '.pi', 'settings.json'));
  if (options.projectTrusted) checkProject();
  const storage = new FileSettingsStorage(cwd, agentDir);
  const settings = SettingsManager.fromStorage(guardPiSettingsStorage(storage, options.projectTrusted === undefined), options);
  const setTrusted = settings.setProjectTrusted.bind(settings);
  settings.setProjectTrusted = trusted => {
    if (trusted && !settings.isProjectTrusted()) checkProject();
    setTrusted(trusted);
  };
  return settings;
}

// Run before Pi's CLI or resource loading. These inputs would otherwise be
// renamed, rewritten or removed by upstream startup migrations.
export function assertCurrentPiDirectories(cwd: string, agentDir: string, projectTrusted = true) {
  cwd = resolvePiPath(cwd);
  agentDir = resolvePiPath(agentDir);
  for (const [directory, readSettings] of [[agentDir, true], [join(cwd, '.pi'), projectTrusted]] as const) {
    // Startup moves commands regardless of project trust. Settings only become
    // input when the SDK is allowed to load their scope.
    if (existsSync(join(directory, 'commands'))) throw new Error('Unsupported Pi commands directory; use prompts/');
    if (readSettings) checkSettingsFile(join(directory, 'settings.json'));
  }
  if (existsSync(agentDir)) for (const name of readdirSync(agentDir).filter(name => name.endsWith('.jsonl'))) {
    let value;
    try { value = readPiHeader(join(agentDir, name), Infinity).header; }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) continue;
      throw error;
    }
    if (value?.type === 'session' && value.cwd) {
      throw new Error('Unsupported Pi sessions in agent root; use a new agent directory');
    }
  }
  if (!existsSync(join(agentDir, 'auth.json')) && existsSync(join(agentDir, 'oauth.json'))) {
    throw new Error('Unsupported Pi oauth.json; configure auth.json explicitly');
  }
  if (['fd', 'rg', 'fd.exe', 'rg.exe'].some(name => existsSync(join(agentDir, 'tools', name)))) {
    throw new Error('Unsupported Pi tools directory; configure bin/ explicitly');
  }
  const keybindings = join(agentDir, 'keybindings.json');
  if (existsSync(keybindings)) {
    let config;
    try { config = JSON.parse(readFileSync(keybindings, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) {
      if (!(error instanceof SyntaxError || (error as NodeJS.ErrnoException).code)) throw error;
    }
    if (config && typeof config === 'object' && !Array.isArray(config) && migrateKeybindingsConfig(config).migrated) {
      throw new Error('Unsupported Pi keybinding names; use current names');
    }
  }
}

export function assertCurrentSessionHeader(header: any) {
  if (header?.type !== 'session' || header.version !== 3 || header.piNFormat !== PI_N_SESSION_FORMAT) {
    throw new Error('Unsupported Pi^n Pi session format');
  }
  const run = process.env.PI_N_ACTIVE_RUN_ID;
  if (run && header.piNRunId !== run) throw new Error('Pi session belongs to another Pi^n Run');
}

function markNewSession(manager: SessionManager) {
  const header = manager.getHeader();
  if (header?.type !== 'session' || header.version !== 3) throw new Error('Unsupported Pi^n Pi session format');
  Object.assign(header, { piNFormat: PI_N_SESSION_FORMAT,
    piNRunId: process.env.PI_N_ACTIVE_RUN_ID ?? null });
}

function readPiHeader(path: string, limit = 1024 * 1024): { header: any; complete: boolean } {
  const fd = openSync(path, 'r');
  try {
    const chunks: Buffer[] = [];
    let count = 0;
    while (count < limit) {
      const bytes = Buffer.alloc(Math.min(64 * 1024, limit - count));
      const size = readSync(fd, bytes, 0, bytes.length, count);
      if (!size) break;
      const newline = bytes.subarray(0, size).indexOf(10);
      chunks.push(bytes.subarray(0, newline < 0 ? size : newline));
      count += size;
      if (newline >= 0) return { header: JSON.parse(Buffer.concat(chunks).toString('utf8')), complete: true };
    }
    if (!count) return { header: null, complete: false };
    if (count === limit) throw new Error('Unsupported Pi^n Pi session header');
    return { header: JSON.parse(Buffer.concat(chunks).toString('utf8')), complete: false };
  } finally { closeSync(fd); }
}

// Read a fixed prefix through one descriptor. SessionManager.open can migrate a
// file; an export must never write to the live session or run workspace extensions.
export function exportPiSessionBranch(path: string, sessionId: string, runId: string): string {
  const fd = openSync(path, 'r');
  let source: string;
  try {
    const size = fstatSync(fd).size;
    if (size > 64 * 1024 * 1024) throw new Error('Pi session exceeds the 64 MiB export limit');
    const bytes = Buffer.alloc(size);
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, bytes, pos, size - pos, pos);
      if (!n) throw new Error('Pi session changed during export; try again');
      pos += n;
    }
    source = bytes.toString('utf8');
  } finally { closeSync(fd); }
  if (!source.endsWith('\n')) throw new Error('Incomplete Pi session; try again after the turn finishes');
  const entries = source.trimEnd().split('\n').map(line => {
    try { return JSON.parse(line); } catch { throw new Error('Invalid Pi session entry'); }
  });
  const header = entries[0];
  assertCurrentSessionHeader(header);
  if (header.id !== sessionId || header.piNRunId !== runId || typeof header.cwd !== 'string' || !header.cwd) {
    throw new Error('Pi session belongs to another conversation');
  }
  // getBranch expects a well-formed append-only tree. Reject orphaned, duplicate
  // and cyclic entries rather than publishing a partial or non-resumable export.
  const seen = new Set<string>();
  for (const e of entries.slice(1)) {
    if (!e || e.type === 'session' || typeof e.id !== 'string' || !e.id || seen.has(e.id) ||
      (e.parentId !== null && !seen.has(e.parentId))) throw new Error('Invalid Pi session tree');
    seen.add(e.id);
  }
  if (!seen.size) throw new Error('Pi session has no entries yet');
  return serializeSessionBranch(SdkSessionManager.inMemory(header.cwd, undefined, entries));
}

export function assertCurrentSessionFile(path: string) {
  const { header, complete } = readPiHeader(path);
  if (!complete) throw new Error('Unsupported Pi^n Pi session header');
  assertCurrentSessionHeader(header);
}

function bindSessionFiles(SessionManager: typeof SdkSessionManager) {
  // open() may read and repair a file before constructing its manager when
  // the header exceeds Pi's scan limit. Check ownership before that first read.
  const openSession = SessionManager.open;
  SessionManager.open = function (path, ...args) {
    const resolved = resolvePiPath(path);
    if (existsSync(resolved)) assertCurrentSessionFile(resolved);
    return openSession.call(this, resolved, ...args);
  };
  // continueRecent and setSessionFile bypass open(). An empty existing file
  // would otherwise be initialized before any entry-level check could run.
  const sessionPrototype = SessionManager.prototype;
  const setSessionFile = sessionPrototype['_setSessionFile'];
  sessionPrototype['_setSessionFile'] = function (path, ...args) {
    const resolved = resolvePiPath(path);
    if (existsSync(resolved)) assertCurrentSessionFile(resolved);
    return setSessionFile.call(this, resolved, ...args);
  };
  // Check exactly what Pi is about to migrate, including preloaded entries.
  // A headerless in-memory tree gets a new header from Pi.
  const loadEntries = sessionPrototype['_loadEntries'];
  sessionPrototype['_loadEntries'] = function (entries, ...args) {
    const persisted = this.isPersisted();
    const header = persisted ? entries[0] : entries.find(entry => entry.type === 'session');
    if (persisted || header) assertCurrentSessionHeader(header);
    // Current v3 sessions are append-only. Project the legacy envelope before
    // Pi builds its index so compaction and extensions see the same clean turn
    // as the provider. Do not touch exports, nested SDK sessions or other Runs.
    const path = process.env.PI_N_PLANNER_LEGACY_REQUEST;
    const run = process.env.PI_N_ACTIVE_RUN_ID;
    if (path && run && persisted && process.env.PI_N_MODE === 'planner'
        && header?.type === 'session' && header.id === run) {
      const request = JSON.parse(readFileSync(path, 'utf8'));
      if (request.runId === run && request.legacyPlannerSteers) {
        entries = entries.map(entry => {
          if (entry.type !== 'message' || entry.message?.role !== 'user') return entry;
          const message = restoreLegacyPlannerMessage(entry.message, request.legacyPlannerSteers);
          return message === entry.message ? entry : { ...entry, message };
        });
      }
    }
    return loadEntries.call(this, entries, ...args);
  };
  const newSession = SessionManager.prototype.newSession;
  SessionManager.prototype.newSession = function (...args) {
    const result = newSession.apply(this, args);
    markNewSession(this);
    return result;
  };
  const createBranchedSession = sessionPrototype.createBranchedSession;
  sessionPrototype.createBranchedSession = function (...args) {
    assertCurrentSessionHeader(this.getHeader());
    const ownRewrite = Object.getOwnPropertyDescriptor(this, '_rewriteFile');
    const rewrite = this['_rewriteFile'];
    // This synchronous SDK operation constructs a fresh header itself. Tag that
    // header before its first write, without changing the SDK's branch algorithm.
    if (this.isPersisted()) this['_rewriteFile'] = () => {
      markNewSession(this);
      return rewrite.call(this);
    };
    try {
      const result = createBranchedSession.apply(this, args);
      markNewSession(this); // In-memory and not-yet-flushed branches do not rewrite.
      return result;
    } finally {
      if (ownRewrite) Object.defineProperty(this, '_rewriteFile', ownRewrite);
      else Reflect.deleteProperty(this, '_rewriteFile');
    }
  };
  SessionManager.forkFrom = function (source, cwd, directory, options) {
    // Validate before upstream can create a target file. Seed the current header
    // ourselves because upstream forkFrom constructs an unmarked Pi-only header.
    // Pi's open() creates a new session for a missing path. A fork must fail.
    const parentSession = resolvePiPath(source);
    if (!existsSync(parentSession)) throw new Error('Cannot fork a missing session');
    const original = SessionManager.open(parentSession);
    assertCurrentSessionHeader(original.getHeader());
    const target = SessionManager.create(cwd, directory, { ...options, parentSession });
    const header = target.getHeader()!;
    Object.assign(header, { piNInheritedEntries: original.getEntryCount() });
    const path = target.getSessionFile()!;
    mkdirSync(target.getSessionDir(), { recursive: true });
    const fd = openSync(path, 'wx');
    try {
      writeFileSync(fd, `${JSON.stringify(header)}\n`);
      for (const entry of original.getEntries()) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    } finally { closeSync(fd); }
    return SessionManager.open(path, target.getSessionDir());
  };
}

// Pi's CLI pre-pass handles repeated overrides, relative paths and the
// separator before parseArgs. Its API sets the environment synchronously;
// only the launcher should keep that binding, never a discovery caller.
export function resolvePiCliInput(args: string[]): { args: string[]; agentDir?: string } {
  if (!args.includes('--agent-dir')) return { args };
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    const parsed = applyAgentDirArg(args);
    if (parsed.kind === 'error') throw new Error(parsed.message);
    return { args: parsed.args, agentDir: parsed.agentDir ? resolveAgentDir() : undefined };
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}
