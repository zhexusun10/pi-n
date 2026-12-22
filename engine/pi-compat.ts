// Pi^n's source-level CLI and session binding. Provider-only startup uses the
// separate, narrow pi-provider-compat.ts binding instead of the SDK barrel.
import {
  CONFIG_DIR_NAME, getAgentDir, SettingsManager, SessionManager as SdkSessionManager,
  DefaultPackageManager as SdkPackageManager, type AgentSession, type AgentSessionEvent, type BeforeAgentStartEvent,
  type ExtensionFactory, type SettingsManagerCreateOptions,
} from '../pi/packages/coding-agent/src/index.ts';
export { CONFIG_DIR_NAME, getAgentDir, SettingsManager, type AgentSession, type ExtensionFactory };
export {
  parseArgs as parsePiArgs,
  createAgentSessionFromServices,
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
export type {
  AgentSessionEvent, AgentSessionServices, AgentToolResult, BashToolOptions, CodemodeToolDetails,
  CreateAgentSessionFromServicesOptions, CreateAgentSessionServicesOptions, ExtensionAPI, ExtensionContext,
  ExtensionToolContext, InlineExtension, LoadedMcpConfig, MainOptions, McpServerEntry, ToolDefinition,
} from '../pi/packages/coding-agent/src/index.ts';

export { obj } from '../pi/packages/schema/src/index.ts';
export { type AssistantMessage, contentText, getPromptCacheTtlMs } from '../pi/packages/ai/src/index.ts';
export { runToolCall, type AgentToolCall, type AgentToolCallOutcome } from '../pi/packages/agent/src/index.ts';
export { isMcpServerOverride, mcpNamespace } from '../pi/packages/mcp/src/index.ts';
import { assertCurrentPiSettings, guardPiSettingsStorage } from './pi-provider-compat.ts';
export { assertCurrentPiSettings };
export { resolveToCwd } from '../pi/packages/coding-agent/src/core/tools/path-utils.ts';

import { registerHooks } from 'node:module';
import { applyAgentDirArg } from '../pi/packages/coding-agent/src/cli/agent-dir-arg.ts';
// The SDK exposes the manager but not its file storage or guarded RPC writer.
import { FileSettingsStorage } from '../pi/packages/coding-agent/src/core/settings-manager.ts';
export { writeRawStdout } from '../pi/packages/coding-agent/src/core/output-guard.ts';

// Use Pi's public codemode/source entry, not the root that also loads the sandbox.
export { CODEMODE_OPTIONS_PREFIX } from '../pi/packages/codemode/src/source.ts';
export { loadMcpConfig, OVERRIDE_KEYS as MCP_OVERRIDE_KEYS } from '../pi/packages/coding-agent/src/extensions/mcp/config.ts';
export { MCP_SERVERS_SECTION, renderServersSection } from '../pi/packages/coding-agent/src/extensions/mcp/index.ts';
// pi-mcp's similarly named validator omits Pi's exposure, callback and auth checks.
export { validateMcpServerConfig } from '../pi/packages/coding-agent/src/core/mcp-servers.ts';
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

// Pi's public discovery API runs factories. Bundled adapters need the source
// loader and its exact virtual modules first, without executing any extension.
async function importExtensionLoader() {
  return Object.freeze(await Promise.all([
    import('../pi/packages/coding-agent/src/core/extensions/jiti-loader.ts'),
    import('../pi/packages/coding-agent/src/core/extensions/virtual-modules.ts'),
  ]));
}

// Prewarm, search and timeout can request these concurrently. Share only
// the imports, never a Jiti instance, module overrides or extension state.
let extensionLoader: ReturnType<typeof importExtensionLoader> | undefined;
export function extensionLoaderModules() {
  return extensionLoader ??= importExtensionLoader().catch(error => {
    extensionLoader = undefined;
    throw error;
  });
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

type QueueBatch = ReturnType<AgentSession['agent']['peekQueuedMessages']>;
export type QueueUpdate = Extract<AgentSessionEvent, { type: 'queue_update' }>;

// Public preflight runs *after* Pi chooses a lane (possibly after awaiting
// auth) and publishes it. Guard all three commit points on this session only.
export function bindPiQueue(session: AgentSession, hooks: {
  commit(work: () => Promise<void>): Promise<void>;
  allowed(): boolean;
  post(lane: 'steering' | 'followUp', work: () => Promise<void>): Promise<void>;
  drain(lane: 'steering' | 'followUp', poll: () => Promise<QueueBatch>): Promise<QueueBatch>;
  receipt(message: Extract<QueueBatch[number], { role: 'user' }>, end: boolean): string | undefined;
  publish(event: QueueUpdate, emit: (event: QueueUpdate) => void): void;
  prepared(messages: QueueBatch): QueueBatch;
  ended(): void;
  skipInitialSteer(): boolean;
  isRpc(): boolean;
  replacing(): boolean;
}) {
  const start = session['_startRun'];
  const steer = session['_queueSteer'];
  const followUp = session['_queueFollowUp'];
  if (![start, steer, followUp].every(method => typeof method === 'function')) {
    throw new Error('Unsupported Pi session input boundary');
  }
  // An attempt may be cancelled while before_agent_start is awaiting.
  session['_startRun'] = (trigger, started) => hooks.commit(() =>
    start.call(session, trigger, started && (() => { if (hooks.allowed()) started(); })));
  session['_queueSteer'] = (...args) => hooks.commit(() => hooks.post('steering', () => steer.call(session, ...args)));
  session['_queueFollowUp'] = (...args) => hooks.commit(() => hooks.post('followUp', () => followUp.call(session, ...args)));

  // Pi applies extension edits in place, publishes synchronously and then
  // persists the same user object. Project once, before *any* subscriber.
  const emit = session['_emit'].bind(session);
  session['_emit'] = event => {
    if (event.type === 'queue_update') return hooks.publish(event, emit);
    if (event.type === 'agent_end') hooks.ended(); // Also retire a batch interrupted by a throwing listener.
    if ((event.type === 'message_start' || event.type === 'message_end') && event.message.role === 'user') {
      const piNRequestId = hooks.receipt(event.message, event.type === 'message_end');
      if (piNRequestId) {
        const envelope = { ...event, piNRequestId };
        return emit(envelope);
      }
    }
    return emit(event);
  };

  // No public interrupt-without-drain or priority poll. Pi can poll again
  // after an interrupted tool settles. Native loops retain Pi's behavior.
  const { agent } = session;
  const createLoopConfig = agent['createLoopConfig'];
  agent['createLoopConfig'] = options => {
    if (hooks.skipInitialSteer()) options = { ...options, skipInitialSteeringPoll: true };
    const config = createLoopConfig.call(agent, options);
    const signal = agent.signal;
    const rpc = hooks.isRpc();
    // Turn updates can prepend arbitrary Agent messages to the drained
    // batch. Project only that prefix; the context is existing history.
    const prepare = config.prepareNextTurn;
    if (prepare) config.prepareNextTurn = async context => {
      const next = await prepare(context);
      if (!next?.messages?.length) return next;
      const messages = hooks.prepared(next.messages);
      return messages === next.messages ? next : { ...next, messages };
    };
    let skip = options?.skipInitialSteeringPoll;
    for (const key of ['getSteeringMessages', 'getFollowUpMessages'] as const) {
      const poll = config[key];
      const lane = key === 'getSteeringMessages' ? 'steering' : 'followUp';
      if (poll) config[key] = () => {
        if (signal?.aborted && (rpc || hooks.replacing())) return Promise.resolve([]);
        if (lane === 'steering' && skip) {
          skip = false;
          return poll(); // Pi's empty first poll does not consume a label.
        }
        return hooks.drain(lane, poll);
      };
    }
    return config;
  };

  // The public display views are read-only. A selected opening gets its
  // own label for Pi to consume (steering first) and publish at message_start.
  type Label = { lane: 'steering' | 'followUp'; text: string };
  return {
    sync(change: 'clear' | Label | (Label & { index: number; opening?: string }) |
      { lane: Label['lane']; rejected: readonly string[] } | { lane: Label['lane']; update: QueueUpdate; unread: string[] }) {
      if (change === 'clear') {
        session['_steeringMessages'] = [];
        session['_followUpMessages'] = [];
      } else {
        const labels = change.lane === 'steering' ? session['_steeringMessages'] : session['_followUpMessages'];
        if ('rejected' in change) {
          // Undo the failed append only if no clear replaced that view.
          // Don't call the throwing listener again.
          if (labels === change.rejected) labels.pop();
          return;
        }
        if ('update' in change) {
          // Amend Pi's in-flight snapshot rather than emitting another update.
          labels.splice(0, labels.length, ...change.unread);
          change.update[change.lane] = change.unread;
          return;
        }
        if ('index' in change) {
          if (labels[change.index] === change.text) labels.splice(change.index, 1);
          if (change.opening !== undefined) {
            session['_steeringMessages'].unshift(change.opening);
            return;
          }
        } else labels.push(change.text);
      }
      session['_emitQueueUpdate']();
    },
    // Public prompt would expand already transformed input and rerun hooks.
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
  const mainPath = 'main.ts';
  const servicesPath = 'core/agent-session-services.ts';
  const entry = hostModule(mainPath);
  const servicesTarget = piModule(servicesPath);
  const commandTargets = new Set(['core/model-runtime.ts', 'core/settings-manager.ts'].map(piModule));
  const commands = [mainPath, 'cli/auth-check.ts', 'package-manager-cli.ts'];
  const commandUrls = new Set(commands.map(hostModule));
  const paths = [
    ...commands, 'core/agent-session-runtime.ts', 'core/export-html/index.ts',
    'modes/index.ts', 'modes/interactive/interactive-mode.ts', 'core/session-manager.ts',
    servicesPath, 'core/resource-loader.ts', 'core/package-manager.ts',
  ];
  const scoped = new Map(paths.map(path => [piModule(path), hostModule(path)]));
  const parents = new Set(scoped.values());
  let linked = false;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (!parent || !parents.has(parent) || !specifier.startsWith('.')) return nextResolve(specifier, context);
      const target = new URL(specifier, parent).href;
      if (parent === entry && target === servicesTarget) {
        linked = true;
        return { url: bindings, shortCircuit: true };
      }
      if (commandUrls.has(parent) && commandTargets.has(target)) {
        return { url: bindings, shortCircuit: true };
      }
      const url = scoped.get(target);
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
  try {
    // Type-check the actual linked files. The SDK root has the same signatures
    // but its main and service factory would use the shared managers.
    const [cli, services]: [typeof import('../pi/packages/coding-agent/src/main.ts'),
      typeof import('../pi/packages/coding-agent/src/core/agent-session-services.ts')] = await Promise.all([
      import(entry), import(hostModule(servicesPath)),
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
    .import<ExtensionFactory>(path, { default: true });
}

const PI_N_SESSION_FORMAT = 1;
const projectConfigDir = (cwd: string) => join(resolvePiPath(cwd), CONFIG_DIR_NAME);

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
  options: SettingsManagerCreateOptions = {}) {
  // Bind the same absolute path as FileSettingsStorage, even if approval is delayed.
  const projectFile = join(projectConfigDir(cwd), 'settings.json');
  if (options.projectTrusted) checkSettingsFile(projectFile);
  const storage = new FileSettingsStorage(cwd, agentDir);
  const settings = SettingsManager.fromStorage(guardPiSettingsStorage(storage, options.projectTrusted === undefined), options);
  const setTrusted = settings.setProjectTrusted.bind(settings);
  settings.setProjectTrusted = trusted => {
    if (trusted && !settings.isProjectTrusted()) checkSettingsFile(projectFile);
    setTrusted(trusted);
  };
  return settings;
}

// Run before Pi's CLI or resource loading. These inputs would otherwise be
// renamed, rewritten or removed by upstream startup migrations.
export function assertCurrentPiDirectories(cwd: string, agentDir: string, projectTrusted = true) {
  agentDir = resolvePiPath(agentDir);
  for (const [directory, readSettings] of [[agentDir, true], [projectConfigDir(cwd), projectTrusted]] as const) {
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

function assertCurrentSessionHeader(header: any) {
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

function admitSessionPath(path: string) {
  const resolved = resolvePiPath(path);
  if (existsSync(resolved)) {
    const { header, complete } = readPiHeader(resolved);
    if (!complete) throw new Error('Unsupported Pi^n Pi session header');
    assertCurrentSessionHeader(header);
  }
  return resolved;
}

function bindSessionFiles(SessionManager: typeof SdkSessionManager) {
  // open() may read and repair a file before constructing its manager when
  // the header exceeds Pi's scan limit. Check ownership before that first read.
  const openSession = SessionManager.open;
  SessionManager.open = function (path, ...args) {
    return openSession.call(this, admitSessionPath(path), ...args);
  };
  // continueRecent and setSessionFile bypass open(). An empty existing file
  // would otherwise be initialized before any entry-level check could run.
  const sessionPrototype = SessionManager.prototype;
  const setSessionFile = sessionPrototype['_setSessionFile'];
  sessionPrototype['_setSessionFile'] = function (path, ...args) {
    return setSessionFile.call(this, admitSessionPath(path), ...args);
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
