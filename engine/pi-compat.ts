// Pi^n's source-level CLI and session binding. Provider-only startup uses the
// separate, narrow pi-provider-compat.ts binding instead of the SDK barrel.
export {
  SettingsManager,
  DefaultPackageManager,
  createMcpExtension,
  createCodemodeExtension,
  createBashToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  createWriteToolDefinition,
} from '../pi/packages/coding-agent/src/index.ts';
export type { AgentSession, AgentSessionEvent, ExtensionAPI, BashOperations, ExtensionContext, SessionStartEvent, ToolDefinition, AgentToolResult, CodemodeToolDetails } from '../pi/packages/coding-agent/src/index.ts';

export { obj, str } from '../pi/packages/schema/src/index.ts';
import { type AssistantMessage, contentText, getCurrentSystemMessage, getPromptCacheTtlMs } from '../pi/packages/ai/src/index.ts';
export { contentText };
import type { ScriptJob } from './codemode-background.ts';
import { writeRawStdout } from '../pi/packages/coding-agent/src/core/output-guard.ts';
import { ModelRuntime, createPiNModelRuntime } from './pi-provider-compat.ts';
export { ModelRuntime, getModelThinkingCapabilities } from './pi-provider-compat.ts';

export { parseArgs as parsePiArgs } from '../pi/packages/coding-agent/src/cli/args.ts';

// Private path, MCP-config and CLI-setup touchpoints remain centralized here.
export { CODEMODE_OPTIONS_PREFIX } from '../pi/packages/codemode/src/source.ts';
export { loadMcpConfig } from '../pi/packages/coding-agent/src/extensions/mcp/config.ts';
export { MCP_SERVERS_SECTION, renderServersSection } from '../pi/packages/coding-agent/src/extensions/mcp/index.ts';
export type { LoadedMcpConfig, McpServerEntry } from '../pi/packages/coding-agent/src/index.ts';
export { validateMcpServerConfig } from '../pi/packages/coding-agent/src/core/mcp-servers.ts';
export { mcpNamespace } from '../pi/packages/mcp/src/index.ts';
export { CONFIG_DIR_NAME } from '../pi/packages/coding-agent/src/config.ts';
export { resolveToCwd } from '../pi/packages/coding-agent/src/core/tools/path-utils.ts';
import type { BashOperations, BashToolOptions, BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, ExtensionToolContext, MainOptions, InlineExtension } from '../pi/packages/coding-agent/src/index.ts';
import { AgentSession, SessionManager, SettingsManager, InteractiveMode, DefaultPackageManager, createBashToolDefinition,
  createEditToolDefinition as piEditTool, getAgentDir } from '../pi/packages/coding-agent/src/index.ts';
import { Agent, type AgentLoopConfig } from '../pi/packages/agent/src/index.ts';
import { NestedToolCallRunner, type NestedCallRecorder } from '../pi/packages/coding-agent/src/core/nested-tool-calls.ts';
import { bindDescendant, projectCalls, type CallBinding } from './tool-call-identity.ts';
import { bindToolExecution, boundToolExecution, runToolExecution, toolExecution, toolLoopScope } from './tool-execution.ts';
import { ForegroundJobs } from './foreground-jobs.ts';
import { bindSteerTools } from './steer-tools.ts';
import { nestedExecution, newAgentExecution, promotedBinding } from './tool-result-policy.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { existsSync, fstatSync, readFileSync, readdirSync, mkdirSync, openSync, readSync, writeFileSync, closeSync } from 'node:fs';
import { serializeSessionBranch } from '../pi/packages/coding-agent/src/core/session-export.ts';
import { migrateKeybindingsConfig } from '../pi/packages/coding-agent/src/core/keybindings.ts';
import { normalizePath, resolvePath as resolvePiPath } from '../pi/packages/coding-agent/src/utils/paths.ts';
import { fileURLToPath } from 'node:url';

import { withPiNSearchPreferences, withInheritedSearchCredentials } from './search-credentials.mjs';
import { resolveAgentDir } from './agent-dir.mjs';
import { bundledGoalRail, goalTask } from './goal.ts';
import { createSessionTimeout, timeoutDeclaration } from './bash-timeout-session.ts';

function extensionLoaderModules() {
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

export async function loadBundledSearchModules() {
  // Reuse Pi's loader and SDK modules for the one bundled compatibility shim.
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  const credentialPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/credentials.ts', import.meta.url));
  const preferencesPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/preferences.ts', import.meta.url));
  const loader = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true });
  const local = await loader.import<typeof import('../node_modules/pi-better-web-search/lib/credentials.ts')>(credentialPath);
  const credentials = withInheritedSearchCredentials(local);
  const raw = await loader.import<typeof import('../node_modules/pi-better-web-search/lib/preferences.ts')>(preferencesPath);
  const preferences = withPiNSearchPreferences(raw, credentials, getAgentDir);
  const virtualModules = { ...VIRTUAL_MODULES, './credentials.ts': credentials,
    './preferences.ts': preferences, '../preferences.ts': preferences };
  const searchLoader = (overrides = {}) => createJiti(import.meta.url, { moduleCache: false,
    virtualModules: { ...virtualModules, ...overrides }, tsconfigPaths: true });
  return { local, raw, preferences, loader, searchLoader };
}

export async function loadBundledWebSearch() {
  const { loader, searchLoader } = await loadBundledSearchModules();
  const secretInputPath = fileURLToPath(new URL('../node_modules/pi-better-web-search/lib/secret-input.ts', import.meta.url));
  const originalSecretInput = await loader.import<Record<string, any>>(secretInputPath);
  const secretInput = {
    ...originalSecretInput,
    promptApiKey: async (ctx: any, provider: string) => {
      if (ctx?.__piNRpcLogin || ctx?.mode === 'rpc') {
        return ctx.ui.input(
          `${provider} API key`,
          'Hidden input. Saved locally with restricted permissions, not encrypted.',
        );
      }
      return originalSecretInput.promptApiKey(ctx, provider);
    },
  };
  // This relative module belongs only to this package-local loader. Other
  // user extensions keep their own imports and credential implementations.
  const jiti = searchLoader({ './secret-input.ts': secretInput });
  const factory = await jiti.import<import('../pi/packages/coding-agent/src/index.ts').ExtensionFactory>(
    fileURLToPath(new URL('../node_modules/pi-better-web-search/extensions/index.ts', import.meta.url)), { default: true });
  // Allow /pi-better-web-search login|logout|status inside Pi^n's trusted
  // local RPC UI by bridging the TUI-only guard to the masked UI input prompt.
  return (pi: any) => {
    const wrappedPi = new Proxy(pi, {
      get(target, prop) {
        if (prop === 'registerCommand') {
          return (name: string, options: any) => {
            if (name === 'pi-better-web-search' && typeof options?.handler === 'function') {
              const originalHandler = options.handler;
              return target.registerCommand(name, {
                ...options,
                handler: (args: string, ctx: any) => {
                  if (ctx?.hasUI && ctx.mode === 'rpc') {
                    const rpcLoginCtx = new Proxy(ctx, {
                      get(cTarget, cProp) {
                        if (cProp === 'mode') return 'tui';
                        if (cProp === '__piNRpcLogin') return true;
                        const val = Reflect.get(cTarget, cProp, cTarget);
                        return typeof val === 'function' ? val.bind(cTarget) : val;
                      },
                    });
                    return originalHandler(args, rpcLoginCtx);
                  }
                  return originalHandler(args, ctx);
                },
              });
            }
            return target.registerCommand(name, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return factory(wrappedPi);
  };
}

type TimeoutModule = typeof import('../node_modules/pi-simple-timeout/lib/bash-timeout.ts');
type TimeoutFactory = TimeoutModule['createDefaultTimeoutBashToolDefinition'];
export type TimeoutTool = ReturnType<TimeoutFactory>;

export interface BashTimeoutPolicy {
  definition: TimeoutTool;
  createScopedTool(cwd: string, operations: BashOperations, view?: (text: string) => string): TimeoutTool;
}

type PluginJobs = import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs;
type SessionJobRegistry = Readonly<Pick<SessionJobs, 'bind' | 'rpc' | 'foreground' | 'launchBash' | 'isCodemode' | 'list' | 'stop' | 'shutdown'>>;

export interface SessionJobBridge {
  readonly allowBackground: boolean;
  jobs?: SessionJobRegistry;
  reset(): void;
}

export interface BashTimeoutBridge extends SessionJobBridge {
  setCodeMode?: (active: boolean) => void;
  hasBashHost(): boolean;
  setBashHost(host: (policy?: BashTimeoutPolicy) => void): void;
  getPolicy(): BashTimeoutPolicy | undefined;
  setPolicy(policy?: BashTimeoutPolicy): void;
}

export function createBashTimeoutBridge(role = 'node'): BashTimeoutBridge {
  let host: ((policy?: BashTimeoutPolicy) => void) | undefined;
  let currentPolicy: BashTimeoutPolicy | undefined;
  return {
    allowBackground: role === 'planner' || role === 'direct',
    hasBashHost: () => role === 'planner' || host !== undefined,
    setBashHost: nextHost => {
      host = nextHost;
    },
    getPolicy: () => currentPolicy,
    reset() {
      delete this.setCodeMode;
      delete this.jobs;
      host = undefined;
      currentPolicy = undefined;
    },
    setPolicy: policy => {
      currentPolicy = policy;
      host?.(policy);
    },
  };
}

// The plugin offers its Bash background switch in both /bg and the /timeout
// menu. Keep the latter foreground-only for workers and during Code Mode.
function timeoutCommands(pi: ExtensionAPI, allowBackground: boolean,
  config: typeof import('../node_modules/pi-simple-timeout/lib/config.ts')): ExtensionAPI['registerCommand'] {
  return (name, command) => {
    if (name === 'bg') {
      if (!allowBackground) return;
      if (process.env.PI_N_COMMAND_PROJECT === undefined) return pi.registerCommand(name, command);
      // A standalone worker has no access to the selected session or its jobs.
      return pi.registerCommand(name, { ...command, async handler(args, ctx) {
        if (args.trim()) return command.handler(args, ctx);
        const enabled = config.readTimeoutSettings().backgroundEnabled;
        ctx.ui.notify(`Background jobs for new sessions: ${enabled ? 'on' : 'off'}`, 'info');
      } });
    }
    if (name !== 'timeout') return pi.registerCommand(name, command);
    pi.registerCommand(name, {
      ...command,
      description: 'Configure the foreground bash timeout (default: 120s)',
      handler: (args, ctx) => {
        if (args.trim() || !ctx.hasUI || (allowBackground && !pi.getActiveTools?.().includes('codemode'))) {
          return command.handler(args, ctx);
        }
        const select: typeof ctx.ui.select = async (title, choices, opts) => {
          const visible = choices.filter(choice => !choice.startsWith('Background jobs for new sessions:'));
          const picked = await ctx.ui.select(title, visible, opts);
          return picked && visible.includes(picked) ? picked : undefined;
        };
        return command.handler(args, { ...ctx, ui: { ...ctx.ui, select } });
      },
    });
  };
}

// ExtensionAPI.sendMessage is fire-and-forget. The RPC owner needs the
// promise for this specific delivery, not errors from other extensions.
const sessionsByManager = new WeakMap<object, AgentSession>();

// A stop is persisted as metadata and never wakes Pi. The current RPC owner
// still needs it on the next request, including when only Code Mode owns jobs.
type StoppedJob = { toolCallId: string; toolName: string };
const jobsBySession = new WeakMap<AgentSession, {
  foreground: ForegroundJobs;
  tools: ReturnType<typeof bindSteerTools>;
  stopped: Map<string, StoppedJob>;
  stopRpcJobs(): Promise<void>;
  detach(disposing?: boolean): void;
}>();

// A failed bind or direct SDK dispose need not emit session_shutdown.
function detachSessionJobs(session: AgentSession, disposing?: boolean) {
  jobsBySession.get(session)?.detach(disposing);
}

function jobOwner(manager: object | undefined) {
  const session = manager && sessionsByManager.get(manager);
  return session && toolExecution(session) && jobsBySession.get(session);
}

// Only a live RPC owner's top-level call can hand its wait to a queued user steer.
export function claimForeground(jobs: SessionJobRegistry, manager: object | undefined,
  name: 'bash' | 'codemode', id: string) {
  const owner = jobOwner(manager);
  if (owner?.foreground === jobs.foreground) return owner.tools.claim(name, id);
}

// The RPC owner closes the original file observation. Never consume another
// call's observation or workspace exit code while filtering a detached result.
export function isPromotedResult(manager: object | undefined, id: string) {
  return !!promotedBinding(manager, id);
}

function steerForeground(session: AgentSession) {
  if (!toolExecution(session)) return;
  const owner = jobsBySession.get(session);
  owner?.tools.steer();
  owner?.foreground.steer();
}

type SessionCodeMode = 'off' | 'on' | 'only';
export const codeModeEntry = 'pi-n:code-mode';
type CodeModeSession = Pick<ExtensionContext['sessionManager'], 'getHeader' | 'getBranch'>;

export function restoreCodeMode(manager: CodeModeSession) {
  const branch = manager.getBranch();
  const saved = branch.find(entry => entry.type === 'custom' && entry.customType === codeModeEntry);
  let mode: SessionCodeMode | undefined;
  if (saved?.type === 'custom' && (saved.data === 'off' || saved.data === 'on' || saved.data === 'only')) {
    mode = saved.data;
  } else {
    // Older sessions have only Pi's loadout deltas. In Only, Pi records direct
    // tools too, but inlines their declarations in the Code Mode section.
    const system = getCurrentSystemMessage(branch.flatMap(entry => {
      if (entry.type === 'compaction') return entry.systemMessage ? [entry.systemMessage] : [];
      return entry.type === 'message' && entry.message.role === 'system' ? [entry.message] : [];
    }));
    if (system?.toolsAdded?.length) {
      const section = system.sections?.codemode ?? '';
      mode = !system.toolsAdded.some(tool => tool.name === 'codemode') ? 'off'
        : system.toolsAdded.some(tool => section.includes('### `' + tool.name + '`\n')) ? 'only' : 'on';
    }
  }
  return mode;
}

export type LoadoutOptions = BeforeAgentStartEvent['systemPromptOptions'];

// Pi resolves selectedTools *after* all before_agent_start handlers. This
// synchronous boundary is shared by the first request and every continuation.
// Patch only the session that mounted our extension and release it on reload.
export function bindCodeModeLoadout(ctx: ExtensionContext, select: (names: string[]) => string[],
  refresh: (options: LoadoutOptions) => void) {
  const session = sessionsByManager.get(ctx.sessionManager);
  if (!session) throw new Error('Code Mode needs a bound Pi session');
  const target = session as unknown as {
    _preparePromptAndToolLoadout(options: LoadoutOptions, ...rest: unknown[]): unknown;
    _setActiveTools(names: string[]): void;
  };
  const prepare = target._preparePromptAndToolLoadout;
  const setActive = target._setActiveTools;
  if (typeof prepare !== 'function' || typeof setActive !== 'function') throw new Error('Unsupported Pi Code Mode loadout boundary');
  // Tool registration recomputes the allowlist through _setActiveTools,
  // bypassing setActiveToolsByName even after the first request is pinned.
  target._setActiveTools = names => setActive.call(session, select(names));
  target._preparePromptAndToolLoadout = (options, ...rest) => {
    const selected = select(options.selectedTools);
    // Explicit CLI exclusions still win over a forced or restored mode.
    options.selectedTools = selected.includes('codemode') && !session.getToolDefinition('codemode')
      ? selected.filter(name => name !== 'codemode') : selected;
    refresh(options);
    return prepare.call(session, options, ...rest);
  };
  return () => {
    target._preparePromptAndToolLoadout = prepare;
    target._setActiveTools = setActive;
  };
}

export function stoppedBackgroundJobs(manager: ExtensionContext['sessionManager']): ReadonlyMap<string, StoppedJob> | undefined {
  const session = sessionsByManager.get(manager);
  return session && jobsBySession.get(session)?.stopped;
}

// pi-simple-timeout infers the background preference of legacy sessions from
// the most recent Bash declaration. Native Bash during Code Mode lacks that
// parameter even when the user enabled it. Hide those declarations from the
// plugin's startup read only, preserving the actual branch and RPC owner.
export function timeoutStartupContext(ctx: ExtensionContext): ExtensionContext {
  const manager = ctx.sessionManager;
  const sessionManager = new Proxy(manager, {
    get(target, key) {
      if (key !== 'getBranch') return Reflect.get(target, key, target);
      return (fromId?: string) => {
        let codeMode = false;
        return target.getBranch(fromId).filter(entry => {
          const message = entry.type === 'message' ? entry.message : entry.type === 'compaction' ? entry.systemMessage : undefined;
          if (message?.role !== 'system') return true;
          if (message.toolsRemoved?.some(tool => tool.name === 'codemode')) codeMode = false;
          if (message.toolsAdded?.some(tool => tool.name === 'codemode')) codeMode = true;
          if (!codeMode) return true;
          // Older Code Mode sessions could include the plugin's 20 KiB Bash.
          // Its schema still carries the background preference and timeout.
          const bash = message.toolsAdded?.find(tool => tool.name === 'bash');
          return !bash || timeoutDeclaration(bash) !== undefined;
        });
      };
    },
  });
  const session = sessionsByManager.get(manager);
  if (session) sessionsByManager.set(sessionManager, session);
  return { ...ctx, sessionManager };
}

// ACP saves display aliases during message_end, before subscribers see
// the final assistant message. Use the dispatcher's existing bindings.
export function claimToolCallId(manager: ExtensionContext['sessionManager'], raw: string) {
  const session = sessionsByManager.get(manager);
  return session && toolExecution(session)?.ids.allocate(raw) || raw;
}

type UsageAPI = Pick<ExtensionAPI, 'appendUsage'>;
function appendScriptUsage(api: UsageAPI, usage: Parameters<UsageAPI['appendUsage']>[0]['usage']) {
  try { api.appendUsage({ kind: 'codemode', provider: 'Tools', model: 'summaries', usage }); }
  catch (error) { console.warn('Could not record codemode usage', error); }
}

type ScriptScope = {
  manager: ExtensionToolContext['sessionManager'];
  api?: UsageAPI;
  binding: CallBinding;
  job: ScriptJob;
  runner?: { owner: NestedToolCallRunner; scoped: NestedToolCallRunner };
};
const scriptCalls = new AsyncLocalStorage<ScriptScope>();

// An extension may start another Pi session inside a tool. It inherits the
// async context but not the script's execution IDs, Bash policy or evidence.
function sessionScript(manager: object | undefined) {
  const script = scriptCalls.getStore();
  return script?.manager === manager ? script : undefined;
}

function receiptId(message: AgentSession['agent']['state']['streamingMessage'] | undefined) {
  if (message?.role === 'toolResult' && message.toolName === 'codemode') {
    return (message.details as { jobId?: string } | undefined)?.jobId;
  }
}

function lateMeter(job: ScriptJob) {
  const meter = job.meter;
  // Pi has already snapshotted usage while a message_start extension is
  // running, even though the public event hasn't reached subscribers yet.
  if (meter && (meter.received || meter.streaming())) return meter;
}

// Pi removes the root scope on the receipt and clears all scopes on agent_end.
// Isolate only that map: the native host, validation and sequential queue stay
// shared. Intercept registration rather than assuming execute creates a scope
// synchronously before its first await.
function scriptRunner(runner: NestedToolCallRunner, script: ScriptScope) {
  type Scope = { recorder: NestedCallRecorder };
  const owner = (runner as unknown as { scopes: Map<string, Scope> }).scopes;
  if (!(owner instanceof Map)) throw new Error('Unsupported Pi nested tool scope registry');
  const scopes = new (class extends Map<string, Scope> {
    override set(id: string, scope: Scope) {
      if (id === script.binding.raw) {
        const { recorder } = scope;
        if (typeof recorder?.addUsage !== 'function') throw new Error('Unsupported Pi nested tool usage recorder');
        // Only the original receipt may take this scope, never a later
        // same-ID call. Usage can outlive both the receipt and Pi's row cap.
        if (!lateMeter(script.job)) owner.set(id, scope);
        const addUsage = recorder.addUsage.bind(recorder);
        recorder.addUsage = usage => {
          const meter = lateMeter(script.job);
          if (meter) meter.record(usage);
          // A child that ignored cancellation can outlive the bounded drain.
          // Once Pi took this exact scope, a new charge cannot reach its
          // parent result, even if a later reply reuses the same native ID.
          else if (script.api && owner.get(id) !== scope) appendScriptUsage(script.api, usage);
          else addUsage(usage);
        };
      }
      return super.set(id, scope);
    }
  })();
  return new Proxy(runner, {
    get: (target, key) => key === 'scopes' ? scopes : Reflect.get(target, key),
  });
}

function installScriptScopes() {
  const execute = NestedToolCallRunner.prototype.execute;
  NestedToolCallRunner.prototype.execute = function (parent, ...args) {
    const script = scriptCalls.getStore();
    // Provider IDs are local to a session. Never dispatch through the first
    // runner's host when another session happens to reuse the parent ID.
    if (!script) return nestedExecution(() => execute.call(this, parent, ...args));
    if ((script.runner && script.runner.owner !== this) ||
        (parent !== script.binding.raw && !parent.startsWith(script.binding.raw + '/'))) {
      return scriptCalls.exit(() => nestedExecution(() => execute.call(this, parent, ...args)));
    }
    const { scoped } = script.runner ??= { owner: this, scoped: scriptRunner(this, script) };
    return nestedExecution(() => execute.call(scoped, parent, ...args));
  };
}

export function isBackgroundScriptCall(manager: ExtensionContext['sessionManager'], nativeId: string): boolean {
  const script = sessionScript(manager);
  return !!script?.job.background && nativeId.startsWith(script.binding.raw + '/');
}

export function executionToolCallId(manager: ExtensionContext['sessionManager'], nativeId: string): string {
  const promoted = promotedBinding(manager, nativeId);
  if (promoted) return promoted.id;
  const script = sessionScript(manager);
  if (script && nativeId.startsWith(script.binding.raw + '/')) return bindDescendant(script.binding, nativeId);
  const session = sessionsByManager.get(manager);
  return session && toolExecution(session)?.ids.binding(nativeId).id || nativeId;
}

// A tool's preflight, executor and result middleware can see different
// input objects. Scope both consumption and terminal cleanup to the same
// loop. Direct SDK calls outside a loop share the extension's own scope.
export function toolCallState<T>(pi: ExtensionAPI) {
  const scopes = new WeakMap<object, Map<string, T>>();
  const scope = () => toolLoopScope() ?? pi;
  pi.on('tool_execution_end', (event, ctx) => {
    const active = scopes.get(scope());
    if (active?.size) active.delete(executionToolCallId(ctx.sessionManager, event.toolCallId));
  });
  return {
    set(id: string, value: T) {
      const key = scope();
      let active = scopes.get(key);
      if (!active) scopes.set(key, active = new Map());
      active.set(id, value);
    },
    take(id: string) {
      const active = scopes.get(scope());
      const value = active?.get(id);
      active?.delete(id);
      return value;
    },
  };
}

export function scriptContext(ctx: ExtensionToolContext, script: ScriptJob, api?: UsageAPI): ExtensionToolContext & { drain(): Promise<void> } {
  const parent = script.toolCallId;
  const scope: ScriptScope = {
    manager: ctx.sessionManager, job: script, api,
    binding: script.binding ?? { raw: parent, id: executionToolCallId(ctx.sessionManager, parent) },
  };
  const pending = new Set<Promise<unknown>>();
  const executeTool: ExtensionToolContext['executeTool'] = (...args) => {
    const call = scriptCalls.run(scope, () => ctx.executeTool(...args));
    pending.add(call);
    return call.finally(() => pending.delete(call));
  };
  // Pi aborts outstanding tools when the script ends but only waits for the
  // sandbox. Let child processes and their evidence hooks finish before the
  // RPC lease is released. Bound the wait for extensions that ignore abort.
  async function drain() {
    if (!pending.size) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); });
    try { await Promise.race([Promise.allSettled(pending), limit]); }
    finally { clearTimeout(timer); }
  }
  // Pi supplies non-enumerable context properties, including the live tool list.
  return Object.create(ctx, { executeTool: { value: executeTool }, drain: { value: drain } });
}

type Call = { toolCallId: string; view?: (text: string) => string };

// Per-session delivery, metering and cancellation. Only the Bash plugin
// supplies a streaming command registry; scripts use Pi's native results.
type Job = Call & {
  executionId: string;
  rpc?: boolean;
  script?: ScriptJob;
  started: number;
  fullOutputPath?: string;
  promoted?: { text: string; truncated: boolean };
  exitCode: number | null;
  status: 'completed' | 'failed' | 'timed_out' | 'cancelled';
};
// Pi owns launch receipts and agent notifications. Emit just one final
// display result per background call, before releasing the RPC lease.
class SessionJobs {
  private readonly bash?: PluginJobs;
  private readonly api: ExtensionAPI;
  private unsubscribe?: () => void;
  private settled?: PromiseWithResolvers<void>;
  private session?: AgentSession;
  private readonly pending = new Map<string, Job>();
  private readonly launches = new AsyncLocalStorage<Call>();
  private deliveries = 0;
  private disposed = false;
  private rpcMode = false;
  private rpcJobs = 0;
  private releaseExecution?: () => void;

  readonly foreground: ForegroundJobs;
  get rpc() {
    return this.session ? !!toolExecution(this.session) : this.rpcMode;
  }

  constructor(pi: ExtensionAPI, BashJobs?: typeof import('../node_modules/pi-simple-timeout/lib/background.ts').BackgroundJobs) {
    const deliver: ExtensionAPI['sendMessage'] = (message, options) => {
      const { jobId } = message.details as { jobId: string };
      const script = this.pending.get(jobId)?.script;
      const frame = this.finish(jobId, String(message.content));
      // Direct forks rebuild the transcript from Pi's saved branch. Keep
      // the mapped display result alongside the model's bounded notification.
      const details = { ...message.details as object, ...(frame ? { piNJobResult: frame } : {}) };
      const images = script?.result?.content.filter(block => block.type === 'image');
      const delivery = script ? {
        ...message, customType: 'codemode-background-result',
        content: images?.length ? [{ type: 'text' as const, text: String(message.content) }, ...images] : message.content,
        details: { ...details, script: script.result?.details },
      } : frame ? { ...message, details } : message;
      const session = frame && this.session;
      if (!session || session.isStreaming) {
        // Streaming results enter Pi's steering queue synchronously.
        try {
          pi.sendMessage<unknown>(delivery, options);
        } catch (error) {
          if (frame) this.publish(true);
          throw error;
        }
        if (frame) this.publish();
        return;
      }
      this.deliveries++;
      this.publish();
      void this.wake(session, delivery, options).then(
        () => this.delivered(session, false),
        () => this.delivered(session, true),
      );
    };
    if (BashJobs) this.bash = new BashJobs({ sendMessage: deliver });
    this.api = pi;
    this.foreground = new ForegroundJobs((id, { toolCallId, view, script, fullOutputPath, handoff }, started) => {
      const executionId = handoff?.binding.id ?? script?.binding?.id ?? this.executionId(toolCallId);
      this.register(id, { toolCallId, executionId, started, view, script, fullOutputPath, status: 'failed', exitCode: null });
    }, (jobId, content, result) => {
      const job = this.pending.get(jobId);
      if (job) {
        job.status = result.status;
        job.exitCode = result.exitCode;
        job.promoted = result;
      }
      deliver({ customType: 'bash-background-result', display: false, content, details: { jobId, fullOutputPath: result.fullOutputPath } },
        { triggerTurn: true, deliverAs: 'steer' });
    }, usage => this.recordUsage(usage));
  }

  bind(ctx: ExtensionContext) {
    this.rpcMode = ctx.mode === 'rpc';
    // The previous RPC owner detaches itself once its last loop/job drains.
    // A new print/JSON turn must neither adopt nor cancel the old jobs.
    if (!this.rpcMode) return;
    const session = sessionsByManager.get(ctx.sessionManager);
    if (session === this.session) return;
    this.detach();
    if (!session) return;

    // Jobs own only promotion and receipts, not dispatch or result policy.
    const execution = boundToolExecution(session);
    if (!execution?.accepting) throw new Error('Background jobs need a bound RPC session.');
    detachSessionJobs(session);
    this.session = session;
    const tools = bindSteerTools(session, execution);
    jobsBySession.set(session, {
      foreground: this.foreground, tools, stopped: new Map(),
      stopRpcJobs: async () => {
        // A failed initial bind is retryable. shutdown() would permanently
        // close both registries and cancel unrelated native-mode jobs.
        const stops = [...this.pending].flatMap(([id, job]) => job.rpc ? [this.stop(id)] : []);
        await Promise.all([this.foreground.stopRpcLaunches(), ...stops]);
      },
      detach: disposing => {
        if (!disposing) return this.detach();
        // Direct SDK disposal is synchronous. Abort now and snapshot stops
        // while the extension API is still live. The normal RPC shutdown
        // path awaits child cleanup (and any final usage) before doing this.
        void this.shutdown().catch(error => console.warn('Could not stop session jobs', error));
        for (const id of this.pending.keys()) this.finish(id);
        this.disposed = true;
      },
    });
    // Pi stops streaming before agent_settled handlers finish. Wait for the
    // public event before sending idle results, including simultaneous jobs.
    this.unsubscribe = session.subscribe(event => {
      if (event.type === 'agent_start') this.settled ??= Promise.withResolvers<void>();
      if (event.type === 'agent_settled') {
        this.settled?.resolve();
        this.settled = undefined;
      }
      if (event.type !== 'message_start') return;
      const id = receiptId(event.message);
      const meter = id && this.pending.get(id)?.script?.meter;
      if (meter) meter.received = true;
    });
  }

  private register(id: string, job: Job) {
    this.pending.set(id, job);
    const owner = this.session && toolExecution(this.session);
    if (!owner) return;
    job.rpc = true;
    this.rpcJobs++;
    this.releaseExecution ??= owner.retain();
    if (job.script && this.session) {
      job.script.meter = {
        received: false,
        streaming: () => receiptId(this.session?.agent.state.streamingMessage) === id,
        record: usage => this.recordUsage(usage),
      };
    }
    this.publish(false, job.executionId, job.script ? 'codemode' : undefined, id);
  }

  private recordUsage(usage: Parameters<ExtensionAPI['appendUsage']>[0]['usage']) {
    if (!this.disposed) appendScriptUsage(this.api, usage);
  }

  isCodemode(id: string) {
    return !!this.pending.get(id)?.script;
  }

  private finish(id: string, notification?: string) {
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    // A script can complete model calls before being stopped. Record that
    // usage once even when the user cancelled the result notification.
    if (job.script) {
      delete job.script.meter;
      if (job.script.result?.usage) this.recordUsage(job.script.result.usage);
    }
    if (!job.rpc) return;
    this.rpcJobs--;
    // The pinned extension already supplies a bounded, XML-escaped tail.
    // Use it for display only. Command output never determines the exit code.
    const body = job.promoted ? undefined : notification?.match(/^<background-result [^>]+>\nCommand: [^\n]*\nFull output: [^\n]*\n([\s\S]*)\n<\/background-result>$/)?.[1];
    const truncated = job.promoted?.truncated ?? (!!notification && (!body || body === '[Job details truncated]' ||
      body.split('\n\n', 2)[1]?.startsWith('[Output truncated; showing tail]\n') === true));
    if (!notification) job.status = 'cancelled';
    else if (body?.startsWith('Could not capture command output:')) job.status = 'failed';
    let text = job.promoted?.text ?? body?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      ?? (notification ? '[Job details truncated]' : 'Command cancelled');
    if (job.fullOutputPath && !job.promoted) text += `\n\nFull output: ${job.fullOutputPath}`;
    // Never expose an unmapped workspace path or lose the original wake
    // if display formatting fails.
    if (job.view) {
      try { text = job.view(text); }
      catch { text = '[Background Bash output unavailable]'; }
    }
    const frame = {
      type: 'pi_n_bash_result', jobId: id, toolCallId: job.toolCallId, toolName: job.script ? 'codemode' : undefined,
      durationMs: Math.round(performance.now() - job.started),
      isError: job.status !== 'completed',
      result: {
        content: [{ type: 'text', text }],
        details: job.script ? {
          backgroundStatus: job.status === 'cancelled' ? 'stopped' : job.status,
          truncation: { truncated: truncated || !!job.script.result?.details?.fullOutputPath },
        } : { bashStatus: job.status, exitCode: job.exitCode, truncation: { truncated } },
      },
    };
    // The custom message already stores script.calls. Add the rows only
    // to live RPC frames and stops, which have no corresponding message.
    const calls = job.script?.result?.details?.calls ?? [];
    // A stop has no tool_result delivery. Preserve the rows needed by
    // replay and forks without copying argument previews or error text.
    const display = job.script ? { ...frame, result: { ...frame.result,
      details: { ...frame.result.details, calls: notification ? calls :
        calls.map(({ id, name, status, durationMs }) => ({ id, name, status, durationMs })) },
    } } : frame;
    // Keep the provider ID on Pi's saved branch. Only the live log uses
    // the execution ID that was captured before the job detached.
    const binding = { raw: job.toolCallId, id: job.executionId };
    const wire = { ...display, toolCallId: job.executionId,
      result: job.script && binding.raw !== binding.id
        ? { ...display.result, details: projectCalls(display.result.details, binding) }
        : display.result,
    };
    writeRawStdout(`${JSON.stringify(wire)}\n`);
    if (!notification) {
      if (this.session) jobsBySession.get(this.session)?.stopped.set(id, {
        toolCallId: job.toolCallId, toolName: frame.toolName ?? 'bash',
      });
      try { this.api.appendEntry('pi-n:background-stop', { jobId: id, piNJobResult: display }); }
      catch (error) { console.warn('Could not record stopped background job', error); }
    }
    return frame;
  }

  private async wake(session: AgentSession, ...args: Parameters<AgentSession['sendCustomMessage']>) {
    // Manual compaction is not streaming. During agent_settled Pi would
    // acknowledge a deferred message before running its preflight. Wait for
    // the public boundary so failures stay attached to the correct promise.
    if (session.isCompacting) await session.waitForIdle();
    if (!session.isStreaming && this.settled) await this.settled.promise;
    if (this.session === session) await session.sendCustomMessage(...args);
  }

  private delivered(session: AgentSession, failed: boolean) {
    if (this.session !== session) return;
    this.deliveries--;
    this.publish(failed);
  }

  private executionId(id: string) {
    return this.session && toolExecution(this.session)?.ids.binding(id).id || id;
  }

  private publish(failed = false, toolCallId?: string, toolName?: 'codemode', jobId?: string) {
    if (!this.session) return;
    const state = { type: 'pi_n_bash_jobs', jobId, toolCallId, toolName, pending: this.rpcJobs, waking: this.deliveries > 0, failed };
    writeRawStdout(`${JSON.stringify(state)}\n`);
    if (!this.rpcJobs && !this.deliveries) this.releaseJobs();
  }

  private releaseJobs() {
    const release = this.releaseExecution;
    this.releaseExecution = undefined;
    release?.();
  }

  private detach() {
    if (!this.session) return;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.settled?.resolve();
    this.settled = undefined;
    const owner = jobsBySession.get(this.session);
    if (owner?.foreground === this.foreground) {
      owner.tools.dispose();
      jobsBySession.delete(this.session);
    }
    this.session = undefined;
  }

  async shutdown() {
    const release = this.session && (this.rpcJobs > 0 || this.deliveries > 0);
    this.detach();
    await Promise.all([this.bash?.shutdown(), this.foreground.shutdown()]);
    this.launches.disable();
    // Both registries suppress delivery on shutdown. Close display calls
    // after child cleanup and before releasing the RPC lease.
    for (const id of this.pending.keys()) this.finish(id);
    if (release) writeRawStdout('{"type":"pi_n_bash_jobs","pending":0,"waking":false}\n');
    this.releaseJobs();
  }

  // The plugin omits the tool call ID when it calls start. Carry a launch
  // only through this registry's own invocation of the plugin.
  launchBash<T>(manager: object | undefined, call: Call, execute: () => T): T {
    if (this.rpc && jobOwner(manager)?.foreground !== this.foreground) {
      throw new Error('Background Bash requires the owning RPC session.');
    }
    return this.launches.run(call, execute);
  }

  async start(...args: Parameters<PluginJobs['start']>) {
    // If the SDK binding changes, fail before spawning an untracked job.
    if (this.rpc && !this.session) throw new Error('Background jobs need a live RPC session.');
    if (!this.bash) throw new Error('Background Bash is disabled for this session.');
    const [input, signal, run] = args;
    const call = this.launches.getStore();
    if (!call) throw new Error('Background Bash requires its original tool call.');
    const { toolCallId, view } = call;
    const job: Job = { toolCallId, executionId: this.executionId(toolCallId), view,
      started: performance.now(), status: 'failed', exitCode: null };
    const tracked: typeof run = async (jobSignal, onData) => {
      try {
        const value = await run(jobSignal, onData);
        const data = value.structuredContent;
        if (data && typeof data === 'object' && 'exit_code' in data && typeof data.exit_code === 'number') {
          job.exitCode = data.exit_code;
        }
        if (!value.isError && job.exitCode === 0) job.status = 'completed';
        return value;
      } catch (error) {
        if (error instanceof Error && /^Command timed out after /.test(error.message)) job.status = 'timed_out';
        throw error;
      }
    };
    const result = await this.bash.start(input, signal, tracked);
    // Only a launch receipt promises a later notification. Fast commands
    // finish inline, and /bg stop can cancel a job before it gets a receipt.
    if (result.details.jobId) {
      job.fullOutputPath = result.details.fullOutputPath;
      if (this.rpc && job.toolCallId) Object.assign(result.details, { bashStatus: 'background' });
      this.register(result.details.jobId, job);
    } else if (this.rpc) {
      // Planner may replace structuredContent during path mapping. Preserve
      // an explicit false even when output contains a literal "Full output:".
      const data = result.structuredContent;
      Object.assign(result.details, {
        bashStatus: result.isError && job.status === 'completed' ? 'failed' : job.status,
        ...(data && typeof data === 'object' && 'truncated' in data && typeof data.truncated === 'boolean'
          ? { truncation: { truncated: data.truncated } } : {}),
      });
    }
    return result;
  }

  list() {
    const explicit = this.bash?.list() ?? 'No running background jobs.';
    const promoted = this.foreground.list();
    if (!promoted.length) return explicit;
    return [...(explicit.startsWith('No running') ? [] : [explicit]), ...promoted].join('\n');
  }

  // Stop (including shutdown/reload) and completion are mutually
  // exclusive. Only the winning stop releases a job, after its pipes close.
  async stop(id: string) {
    const stopped = await (this.foreground.stop(id) ?? this.bash?.stop(id) ?? false);
    if (stopped && this.pending.has(id)) {
      const rpc = this.pending.get(id)?.rpc;
      this.finish(id);
      if (rpc) this.publish();
    }
    return stopped;
  }
}

// Pi registers commands before the first prompt and has no unregister API.
// If the final selection disables scripts, withdraw only our own /bg entry.
export function removeScriptJobCommand(ctx: ExtensionContext, handler: Parameters<ExtensionAPI['registerCommand']>[1]['handler']) {
  const session = sessionsByManager.get(ctx.sessionManager);
  for (const extension of session?.resourceLoader.getExtensions().extensions ?? []) {
    if (extension.commands.get('bg')?.handler === handler) extension.commands.delete('bg');
  }
}

export function startScriptJobs(pi: ExtensionAPI, bridge: SessionJobBridge, ctx: ExtensionContext) {
  // A host can bind the same session again without shutting it down. Retain
  // live stop handles and the original admission hook.
  if (bridge.jobs) return bridge.jobs.bind(ctx);
  const jobs = new SessionJobs(pi);
  bridge.jobs = jobs;
  jobs.bind(ctx);
  pi.on('session_shutdown', () => jobs.shutdown());
}

export async function loadBundledSimpleTimeout(bridge: BashTimeoutBridge) {
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  const bashTimeoutPath = fileURLToPath(new URL('../node_modules/pi-simple-timeout/lib/bash-timeout.ts', import.meta.url));
  const configPath = fileURLToPath(new URL('../node_modules/pi-simple-timeout/lib/config.ts', import.meta.url));
  const commandPath = fileURLToPath(new URL('../node_modules/pi-simple-timeout/lib/timeout-command.ts', import.meta.url));
  const loader = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true });
  // Synchronous Jiti preserves the importing filename for node:path. Its
  // async loader attributes every builtin import to Jiti itself, bypassing
  // the session-specific Bash output path in the source resolver.
  const originalBashTimeout: TimeoutModule = loader(bashTimeoutPath);
  const { BackgroundJobs }: typeof import('../node_modules/pi-simple-timeout/lib/background.ts') =
    loader(fileURLToPath(new URL('../node_modules/pi-simple-timeout/lib/background.ts', import.meta.url)));
  const config: typeof import('../node_modules/pi-simple-timeout/lib/config.ts') = loader(configPath);
  const commands: typeof import('../node_modules/pi-simple-timeout/lib/timeout-command.ts') = loader(commandPath);
  const { Type } = VIRTUAL_MODULES.typebox as typeof import('typebox');
  type Binding = { timeout: ReturnType<typeof createSessionTimeout>; bash: BashToolOptions };
  const bindings = new WeakMap<object, Binding>();
  const toolPolicies = new WeakMap<object, { normal: BashTimeoutPolicy; codeMode: () => BashTimeoutPolicy }>();
  const sessionTimeoutDescription = 'Timeout in seconds (optional, overrides the session setting).';

  // Code Mode needs the native output schema and limits. Apply only the session
  // default, leaving the deadline, process cleanup and structured result to Pi.
  function timedNativeBash(options: Parameters<TimeoutFactory>[0]): TimeoutTool {
    const { cwd, getDefaultTimeoutSeconds } = options;
    const native = createBashToolDefinition(cwd, options.baseOptions);
    const { properties } = native.parameters;
    return {
      ...native,
      defaultActive: false,
      parameters: Type.With(native.parameters, { properties: {
        ...properties, timeout: Type.With(properties.timeout, { description: sessionTimeoutDescription }),
      } }),
      async execute(id, params, signal, onUpdate, ctx) {
        if ('background' in params && params.background === true) throw new Error('Background bash jobs are disabled in Code Mode.');
        const seconds = getDefaultTimeoutSeconds();
        if (params.timeout !== undefined || seconds === null) return native.execute(id, params, signal, onUpdate, ctx);
        try {
          return await native.execute(id, { ...params, timeout: seconds }, signal, onUpdate, ctx);
        } catch (error) {
          if (error instanceof Error) {
            const message = originalBashTimeout.prefixDefaultTimeoutMessage(error.message);
            if (message !== error.message) throw new Error(message, { cause: error });
          }
          throw error;
        }
      },
    };
  }

  const createTool = (settings: Parameters<TimeoutFactory>[0], view?: Call['view']) => {
    const tool = originalBashTimeout.createDefaultTimeoutBashToolDefinition(settings);
    // The plugin receives our composed registry through its virtual module.
    const jobs = settings.backgroundEnabled && Object.is(settings.backgroundJobs, bridge.jobs) ? bridge.jobs : undefined;
    const execute = tool.execute.bind(tool);
    tool.execute = (...args) => {
      // A background script can outlive an Auto mode switch. Its subsequent
      // Bash calls must still be awaited, including when the user steers.
      if (sessionScript(args[4]?.sessionManager)) return timedNativeBash(settings).execute(...args);
      if (jobs) {
        const [toolCallId, params, , , ctx] = args;
        if ('background' in params && params.background === true) {
          return jobs.launchBash(ctx?.sessionManager, { toolCallId, view }, () => execute(...args));
        }
        const handoff = claimForeground(jobs, ctx?.sessionManager, 'bash', toolCallId);
        if (handoff) return jobs.foreground.runBash(execute, ...args, view, handoff);
      }
      return execute(...args);
    };
    if (jobs) {
      // A promoted foreground call keeps native output capture. Its completion
      // supplies a log path only when the foreground output was truncated.
      if (tool.outputSchema) tool.outputSchema = Type.Union([tool.outputSchema, Type.Object({
        job_id: Type.String(), output: Type.String(), truncated: Type.Literal(false),
        exit_code: Type.Null(), wall_time_seconds: Type.Number(),
      })]);
    }
    return tool;
  };
  const bashTimeout = {
    ...originalBashTimeout,
    createDefaultTimeoutBashToolDefinition: (requested: Parameters<TimeoutFactory>[0]) => {
      const jobs = requested.backgroundJobs!;
      const binding = bindings.get(jobs)!;
      const options = { ...requested, backgroundEnabled: bridge.allowBackground && requested.backgroundEnabled,
        baseOptions: requested.baseOptions ?? binding.bash, getDefaultTimeoutSeconds: binding.timeout.currentSeconds };
      const tool = createTool(options);
      // The plugin normally embeds the current seconds in the tool schema.
      // Preserve TypeBox validation and the optional marker, even for /timeout off.
      const { properties } = tool.parameters;
      const description = options.backgroundEnabled
        ? 'Timeout in seconds (optional). Foreground commands use the session setting. Background commands have no default.'
        : sessionTimeoutDescription;
      tool.parameters = Type.With(tool.parameters, { properties: {
        ...properties, timeout: Type.With(properties.timeout, { description }),
      } });
      if (options.backgroundEnabled) {
        tool.description += ' In Pi^n, unfinished background jobs keep the execution open. Set a timeout for jobs that may not exit on their own.';
      }
      // Both policies share one timer and job owner across Auto transitions.
      toolPolicies.set(tool, {
        normal: {
          definition: tool,
          createScopedTool: (cwd, operations, view) => createTool({ ...options, cwd, baseOptions: { operations } }, view),
        },
        codeMode: () => ({
          definition: timedNativeBash(options),
          createScopedTool: (cwd, operations) => timedNativeBash({ ...options, cwd, baseOptions: { operations } }),
        }),
      });
      return tool;
    },
  };
  // The plugin's setter would re-register Bash and invalidate the prompt
  // prefix. The menu and the executor instead share one per-session timer.
  const registerTimeoutCommand: typeof commands.registerTimeoutCommand = (pi, controller) => {
    const timeout = bindings.get(pi)?.timeout;
    if (!timeout) throw new Error('Missing Bash session timer');
    commands.registerTimeoutCommand(pi, { ...controller,
      getTimeoutSeconds: timeout.getTimeoutSeconds, setTimeoutSeconds: timeout.setTimeoutSeconds,
    });
  };
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    virtualModules: {
      ...VIRTUAL_MODULES,
      '../lib/bash-timeout.ts': bashTimeout,
      '../lib/background.ts': { BackgroundJobs: class extends SessionJobs {
        constructor(pi: ExtensionAPI) {
          super(pi, BackgroundJobs);
          bridge.jobs = this;
          const binding: Binding = { timeout: createSessionTimeout(pi, config), bash: {} };
          bindings.set(pi, binding);
          bindings.set(this, binding);
          pi.on('session_start', (_, ctx) => {
            if (bridge.allowBackground) this.bind(ctx);
            // The plugin re-registers Bash next. Re-reading trust.json by cwd
            // would ignore Pi's explicit --approve / --no-approve decision.
            const settings = pi.getSettings?.();
            binding.bash = {
              commandPrefix: settings?.shellCommandPrefix,
              shellPath: settings?.shellPath ? normalizePath(settings.shellPath) : undefined,
            };
          });
        }
      } },
      '../lib/timeout-command.ts': { ...commands, registerTimeoutCommand },
    },
    tsconfigPaths: true,
  });
  const factory = await jiti.import<import('../pi/packages/coding-agent/src/index.ts').ExtensionFactory>(
    fileURLToPath(new URL('../node_modules/pi-simple-timeout/extensions/index.ts', import.meta.url)),
    { default: true },
  );
  // When pi-n-workspace-policy owns `bash` (Planner, Graph Node, Merger),
  // route timeout schema/policy updates through the shared bridge instead of
  // registering a second conflicting `bash` tool. Serial leaves Pi's bash
  // untouched, so pi-simple-timeout registers `bash` directly there.
  return (pi: ExtensionAPI) => {
    const wrappedPi = new Proxy(pi, {
      get(target, prop) {
        if (prop === 'registerCommand') return timeoutCommands(target, bridge.allowBackground, config);
        if (prop === 'appendEntry' && !bridge.allowBackground) return (type: string, data: unknown) =>
          target.appendEntry(type, type === 'pi-timeout:background' ? false : data);
        if (prop === 'registerTool') {
          return (tool: TimeoutTool) => {
            const policies = toolPolicies.get(tool);
            if (!policies) return target.registerTool(tool);
            const apply = (policy: BashTimeoutPolicy) => {
              if (bridge.hasBashHost()) bridge.setPolicy(policy);
              else target.registerTool(policy.definition);
            };
            let codeMode = false;
            bridge.setCodeMode = active => {
              if (codeMode === active) return;
              apply(active ? policies.codeMode() : policies.normal);
              codeMode = active;
            };
            apply(policies.normal);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return factory(wrappedPi);
  };
}
export type { InlineExtension } from '../pi/packages/coding-agent/src/index.ts';
// RPC does not dispatch interactive-mode builtins. Delegate command actions
// through the SDK, keeping their idle/settle boundaries inside Pi.
export const composerCommandsExtension: InlineExtension = {
  name: 'pi-n-composer-commands',
  factory: pi => {
    // Reconcile old/missed cache refreshes once per loaded conversation, not
    // on every prompt. A fork contains its parent's entries, not its charges.
    let reconciled: string | undefined;
    pi.on('agent_start', (_event, ctx) => {
      if (ctx.mode !== 'rpc') return;
      const session = ctx.sessionManager;
      const header = session.getHeader();
      if (!header || header.id === reconciled) return;
      const { piNRunId: run, piNInheritedEntries } = header as typeof header & { piNRunId?: string; piNInheritedEntries?: number };
      if (!run || (process.env.PI_N_ACTIVE_RUN_ID && run !== process.env.PI_N_ACTIVE_RUN_ID)) return;
      // Older forks have no trustworthy boundary. Never attribute the parent's
      // refreshes to them. Live entries still go through entry_appended.
      const start = header.parentSession ? piNInheritedEntries : 0;
      if (start === undefined || !Number.isSafeInteger(start) || start < 0) return;
      reconciled = header.id;
      const entries: unknown[] = [];
      const flush = () => {
        writeRawStdout(`${JSON.stringify({ type: 'pi_n_warm_replay', run, session: header.id, entries })}\n`);
        entries.length = 0;
      };
      const history = session.getEntries();
      for (let i = start; i < history.length; i++) {
        const entry = history[i];
        if (entry.type !== 'usage' || entry.kind !== 'cache_warm') continue;
        const { id, type, kind, usage } = entry;
        entries.push({ id, type, kind, usage });
        if (entries.length === 64) flush();
      }
      if (entries.length) flush();
    });
    if (process.env.PI_N_RUNTIME_TRACE === '1') {
      let active = false, first = false;
      const mark = (phase: string) => writeRawStdout(`${JSON.stringify({ type: 'pi_n_trace', phase })}\n`);
      pi.on('agent_start', () => { active = true; first = false; });
      pi.on('before_provider_request', () => { if (active) mark('provider_request'); });
      pi.on('after_provider_response', () => { if (active) mark('provider_headers'); });
      pi.on('provider_stream_event', () => {
        if (active && !first) { first = true; mark('provider_stream'); }
      });
      pi.on('agent_settled', () => { active = false; });
    }
    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'rpc') return;
      // Pi's RPC custom() otherwise returns undefined silently. Arbitrary TUI
      // factories cannot run in a browser; make that limitation visible.
      ctx.ui.custom = async () => {
        ctx.ui.notify('This extension requires a terminal-only custom UI. Use its text commands or subcommands in Pi^n.', 'warning');
        return undefined as never;
      };
    });
    pi.registerCommand('reload', {
      description: 'Reload Pi extensions, skills, prompts and context files',
      handler: async (_args, ctx) => { await ctx.waitForIdle(); await ctx.reload(); },
    });
    pi.registerCommand('compact', {
      description: 'Compact the session context after the current turn finishes',
      handler: async (args, ctx) => {
        // The raw compact RPC aborts the current agent turn. Keep the command
        // pending while waiting, then through compaction's callback completion.
        await ctx.waitForIdle();
        await new Promise<void>((resolve, reject) => ctx.compact({
          customInstructions: args.trim() || undefined,
          onComplete: () => resolve(),
          onError: reject,
        }));
      },
    });
  },
};
// Pi's display lists include turns already drained into prepareNextTurn (for
// example while compaction awaits). clearQueue cannot recall those turns. Take
// the actual public Agent queues synchronously, before clearing the display
// lists, and return only messages that were still removable.
export function clearUnreadQueue(agent: AgentSession['agent'], clearDisplayQueue: () => unknown, identities?: WeakMap<object, string>) {
  const steeringMode = agent.steeringMode;
  const followUpMode = agent.followUpMode;
  try {
    agent.steeringMode = 'all';
    agent.followUpMode = 'all';
    const first = agent.peekQueuedMessages();
    agent.clearSteeringQueue();
    const followUp = agent.peekQueuedMessages();
    const followUpSet = new Set(followUp);
    const steering = first.filter(message => !followUpSet.has(message));
    clearDisplayQueue();
    // Alt+Q recalls user input, not extension-owned control/context messages.
    for (const message of steering) if (message.role !== 'user') agent.steer(message);
    for (const message of followUp) if (message.role !== 'user') agent.followUp(message);
    const text = (messages: typeof first) => messages.filter(message => message.role === 'user')
      .map(message => contentText(message.content, ''));
    const result = { steering: text(steering), followUp: text(followUp) };
    if (!identities) return result;
    // Identity lives on the queued object, separately from the text that input
    // hooks/templates are allowed to rewrite. Never infer it from equal text.
    return { ...result, messages: [...steering, ...followUp].filter(message => message.role === 'user').map(message => ({
      requestId: identities.get(message), text: contentText(message.content, ''),
      images: Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : [],
    })) };
  } finally {
    agent.steeringMode = steeringMode;
    agent.followUpMode = followUpMode;
  }
}

/** Select one actual unread object, never a matching display string. `peek`
 * prefers steering, so temporarily lift that lane to inspect both queues. */
export function takeUnreadQueueItem(agent: AgentSession['agent'], matches: (message: object) => boolean) {
  const { steeringMode, followUpMode } = agent;
  agent.steeringMode = 'all';
  agent.followUpMode = 'all';
  try {
    const next = agent.peekQueuedMessages();
    agent.clearSteeringQueue();
    const followUps = agent.peekQueuedMessages();
    const followUpSet = new Set(followUps);
    const steering = next.filter(message => !followUpSet.has(message));
    const userSteer = steering.find(message => message.role === 'user' && matches(message));
    const message = userSteer ?? followUps.find(message => message.role === 'user' && matches(message));
    for (const queued of steering) if (queued !== message) agent.steer(queued);
    if (message && !userSteer) {
      agent.clearFollowUpQueue();
      for (const queued of followUps) if (queued !== message) agent.followUp(queued);
    }
    if (message?.role === 'user') return { message, steering: Boolean(userSteer) };
  } finally {
    agent.steeringMode = steeringMode;
    agent.followUpMode = followUpMode;
  }
}

// Pi exposes no reasoning-drop event. Use its TUI decision before message_end
// is persisted, when getBranch() still ends at the previous assistant reply.
// The sink observes insertion only; never render terminal components in RPC.
function piShowsReasoningDrop(session: AgentSession, message: AssistantMessage): boolean {
  if (message.stopReason === 'error' || message.stopReason === 'aborted' || !message.diagnostics?.length) return false;
  let shown = false;
  try {
    Reflect.apply(InteractiveMode.prototype['maybeShowThinkingDropNotice'], {
      sessionManager: session.sessionManager,
      settingsManager: { getNotices: () => ({ reasoningDrops: true }) },
      chatContainer: { addChild() { shown = true; } },
    }, [message]);
    return shown;
  } catch {
    // Malformed historical diagnostics must not interrupt message persistence.
    return false;
  }
}

// Nested calls bypass the Agent hook. Pi's runner emission is only part of
// result processing: image normalization can still throw before runToolCall
// turns the exception into an unmetered result. Guard that whole callback.
function bindNestedResults(session: AgentSession) {
  type After = NonNullable<Agent['afterToolCall']>;
  type Nested = (context: Parameters<After>[0], parent?: string) => ReturnType<After>;
  const target = session as unknown as { _afterToolCall: Nested };
  const original = target._afterToolCall;
  if (typeof original !== 'function') throw new Error('Unsupported Pi nested result boundary');
  const own = Object.hasOwn(target, '_afterToolCall');
  const guarded: Nested = (context, parent) => {
    const run = () => original.call(session, context, parent);
    if (parent === undefined) return run();
    const execution = toolExecution(session);
    return execution ? execution.nested(context, parent, run) : run();
  };
  target._afterToolCall = guarded;
  return () => {
    if (target._afterToolCall !== guarded) return;
    if (own) target._afterToolCall = original;
    else Reflect.deleteProperty(target, '_afterToolCall');
  };
}

// Every agent loop, including an SDK prompt or custom wakeup, starts a
// separate execution. This boundary cannot depend on queue tagging.
installScriptScopes();
const startLoop = (agent: Agent, run: () => Promise<void>) =>
  scriptCalls.exit(() => newAgentExecution(() => runToolExecution(agent, run)));
const startPrompt = Agent.prototype.prompt;
const agentContinue = Agent.prototype.continue;
Agent.prototype.prompt = function (input: any, ...rest: any[]) {
  return startLoop(this, () => startPrompt.call(this, input, ...rest));
};
Agent.prototype.continue = function () {
  return startLoop(this, () => agentContinue.call(this));
};

// Pi exposes the manager, not the AgentSession, to extensions in every mode.
// RPC also needs the execution boundary in place before session_start runs.
const bindExtensions = AgentSession.prototype.bindExtensions;
AgentSession.prototype.bindExtensions = async function (bindings) {
  sessionsByManager.set(this.sessionManager, this);
  const startup = bindToolExecution(this, bindings.mode, detachSessionJobs, bindNestedResults);
  const bind = () => bindExtensions.call(this, bindings);
  return startup ? startup(bind, () => jobsBySession.get(this)?.stopRpcJobs()) : bind();
};

// A host may subscribe before deciding on RPC mode. Resolve the live pipeline
// for each event, independently of queue tags and background capabilities.
const subscribeSession = AgentSession.prototype.subscribe;
AgentSession.prototype.subscribe = function (listener) {
  return subscribeSession.call(this, event => {
    const execution = toolExecution(this);
    const projected = execution?.ids.project(event, sessionScript(this.sessionManager)?.binding) ?? event;
    if (event.type === 'tool_execution_end' && event.isError && execution?.fileMutationApplied(event.result, event.toolCallId)) {
      const applied = { ...projected, piNFileMutationApplied: true };
      return listener(applied);
    }
    listener(projected);
  });
};

// A queued RPC steer transfers the current waits whether or not the host
// uses queue identity tags. Pi can defer prompt() and replay the same callback.
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
const watching = new WeakSet<NonNullable<PromptOptions['preflightResult']>>();
function watchSteer(session: AgentSession, options?: PromptOptions): PromptOptions | undefined {
  if (options?.source !== 'rpc' || options.streamingBehavior !== 'steer') return options;
  const report = options.preflightResult;
  if (report && watching.has(report)) return options;
  const preflightResult: NonNullable<PromptOptions['preflightResult']> = disposition => {
    if (disposition === 'queued') steerForeground(session);
    report?.(disposition);
  };
  watching.add(preflightResult);
  return { ...options, preflightResult };
}
const submitPrompt = AgentSession.prototype.prompt;
AgentSession.prototype.prompt = function (text, options) {
  return submitPrompt.call(this, text, watchSteer(this, options));
};
const submitSteer = AgentSession.prototype.steer;
AgentSession.prototype.steer = async function (text, images, options) {
  const disposition = await submitSteer.call(this, text, images, options);
  if (options?.source === 'rpc' && disposition === 'queued') steerForeground(this);
  return disposition;
};

// The private Node envelope is removed before slash parsing or extension input
// hooks. Async-local scope follows only that submission through async rewriting;
// nested, unmarked extension submissions explicitly start an unowned scope.
export function installQueueIdentity() {
  type SessionAgent = AgentSession['agent'];
  const context = new AsyncLocalStorage<{ agent: SessionAgent; requestId: string; claimed: boolean; active: boolean; priority?: boolean } | undefined>();
  const identities = new WeakMap<object, string>();
  const deferredInputs = new WeakMap<object, { agent: SessionAgent; requestId: string; text: string }>();
  const literalPrefix = '\0pi-n-literal-slash:';
  const marker = /\n\n<pi-n-(node-|)steer-id>([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})<\/pi-n-\1steer-id>$/;
  const wrap = <T extends (this: AgentSession, text: string, ...args: any[]) => Promise<any>>(original: T, mayDefer = false): T => function (this: AgentSession, text: string, ...args: any[]) {
    // Pi defers prompt(text, options) during agent_settled and calls prompt
    // again after the first promise returns. Carry identity on its private
    // options object, without decoding already-cleaned user text a second time.
    const saved = mayDefer && args[0] && typeof args[0] === 'object' ? deferredInputs.get(args[0]) : undefined;
    const carried = saved?.agent === this.agent && saved.text === text ? saved : undefined;
    const source = mayDefer ? args[0]?.source : args[1]?.source;
    // Only the RPC boundary owns the envelope. Extension/interactive input may
    // legitimately quote marker-shaped text and must never gain its identity.
    const match = !carried && source === 'rpc' ? marker.exec(text) : null;
    const requestId = carried?.requestId ?? match?.[2];
    const scope = requestId ? { agent: this.agent, requestId, claimed: false, active: true } : undefined;
    // Planner's existing marker also proves transcript consumption. Preserve
    // it for that protocol; Node/Merger identity never enters the transcript.
    let input = match?.[1] ? text.slice(0, match.index) : text;
    // Literal slash messages are still user steers. Watch the RPC source
    // before changing it solely to bypass command and input-hook dispatch.
    if (mayDefer && !carried) args[0] = watchSteer(this, args[0]);
    if (mayDefer && !carried && source === 'rpc' && input.startsWith(literalPrefix)) {
      // Use Pi's literal sendUserMessage semantics. Disabling expansion alone
      // would still let /goal's input hook dispatch pasted or multiline prose.
      input = input.slice(literalPrefix.length);
      args[0] = { ...args[0], expandPromptTemplates: false, source: 'extension' };
    }
    if (mayDefer && requestId) {
      // Key the exact options object that Pi will save for a deferred prompt.
      const options = { ...args[0] };
      deferredInputs.set(options, { agent: this.agent, requestId, text: input });
      args[0] = options;
    }
    try {
      return context.run(scope, () => original.call(this, input, ...args))
        .finally(() => { if (scope) scope.active = false; });
    } catch (error) {
      if (scope) scope.active = false;
      throw error;
    }
  } as T;
  const prompt = AgentSession.prototype.prompt;
  const sessionSteer = AgentSession.prototype.steer;
  const sessionFollowUp = AgentSession.prototype.followUp;
  const subscribe = AgentSession.prototype.subscribe;
  const agentPrompt = Agent.prototype.prompt;
  // The pinned Pi loop polls its queues again after an interrupted tool
  // finishes. That run must not drain input belonging to its replacement.
  const loop = Agent.prototype as unknown as { createLoopConfig(options?: { skipInitialSteeringPoll?: boolean }): AgentLoopConfig };
  const createLoopConfig = loop.createLoopConfig;
  loop.createLoopConfig = function (this: Agent, options) {
    const config = createLoopConfig.call(this, options);
    const signal = this.signal;
    for (const key of ['getSteeringMessages', 'getFollowUpMessages'] as const) {
      const poll = config[key];
      if (poll) config[key] = () => signal?.aborted ? Promise.resolve([]) : poll();
    }
    return config;
  };
  const steer = Agent.prototype.steer;
  const followUp = Agent.prototype.followUp;
  const clearQueue = AgentSession.prototype.clearQueue;
  const identify = (agent: SessionAgent, message: Parameters<Agent['steer']>[0]) => {
    const scope = context.getStore();
    if (scope?.active && !scope.claimed && scope.agent === agent && message.role === 'user') {
      identities.set(message, scope.requestId);
      scope.claimed = true;
    }
  };
  const markedPrompt = wrap(prompt, true);
  const preflights = new WeakMap<AgentSession, Promise<boolean>>();
  // pi-goal-rail launches a nested, fire-and-forget sendUserMessage. Bind the
  // RPC receipt to that actual turn, including auth errors and queue ordering.
  type Goal = { session: AgentSession; original: string; task: string; started: () => void; run?: Promise<void> };
  const goals = new AsyncLocalStorage<Goal>();
  AgentSession.prototype.prompt = async function (text, options) {
    const goal = goals.getStore();
    if (goal?.session === this && !goal.run && options?.source === 'extension' && text === goal.task) {
      goal.run = markedPrompt.call(this, text, { ...options, preflightResult(disposition) {
        if (disposition !== 'started') throw new Error('Goal did not start');
        goal.started();
      } });
      // The outer RPC owns this promise; don't also emit a send_user_message error.
      return;
    }
    if (options?.source !== 'rpc' || deferredInputs.has(options)) return markedPrompt.call(this, text, options);
    // Pi runs RPC input hooks concurrently. Reserve a place before awaiting the
    // previous input, but don't serialize model replies or extension commands.
    const previous = preflights.get(this);
    const opening = options.streamingBehavior === undefined;
    if (opening || marker.test(text)) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      preflights.set(this, promise);
      const finish = (allowNext: boolean) => {
        if (preflights.get(this) === promise) preflights.delete(this);
        resolve(allowNext);
      };
      let allowNext = false;
      try {
        if (previous && !(await previous)) throw new Error('Pi rejected the initial prompt');
        // A rejected opening cancels its waiting steers. An individual steer
        // failing its own preflight must not discard subsequent messages.
        allowNext = !opening;
        const task = goalTask(text, process.env.PI_N_MODE === 'planner');
        const command = task === undefined ? undefined : this.extensionRunner.getCommand('goal');
        if (command?.sourceInfo.path === bundledGoalRail) {
          if (!opening || !task) throw new Error('Use /goal <task> in an idle conversation');
          if (options.images?.length) throw new Error('Goal commands cannot include attachments');
          const launch: Goal = { session: this, original: text, task, started: () => {
            options.preflightResult?.('started');
            finish(true);
          } };
          await goals.run(launch, () => command.handler(task, this.extensionRunner.createCommandContext()));
          if (!launch.run) throw new Error('Goal did not start');
          return await launch.run;
        }
        return await markedPrompt.call(this, text, { ...options, preflightResult(disposition) {
          options.preflightResult?.(disposition);
          finish(true);
        } });
      } finally {
        finish(allowNext);
      }
    }
    if (previous && !(await previous)) throw new Error('Pi rejected the initial prompt');
    // Only Pi^n's backend sends this private RPC option. Using the stock RPC
    // prompt response keeps process handoff and reply ordering on the same pipe.
    if (String(options.streamingBehavior) !== 'pi-n-queue-action') {
      return markedPrompt.call(this, text, options);
    }
    const command = /^(withdraw|send) ([\da-f-]{36})$/.exec(text);
    if (!command) throw new Error('Invalid queued message action');
    const [, action, requestId] = command;
    const picked = takeUnreadQueueItem(this.agent, message => identities.get(message) === requestId);
    if (!picked) throw new Error('This message is no longer queued');
    const { message, steering } = picked;
    const promptText = contentText(message.content, '');
    // These Pi display lists aren't delivery receipts. The selection above is
    // already exact, including when multiple unread messages have equal text.
    const session = this as unknown as {
      _steeringMessages: string[];
      _followUpMessages: string[];
      _emitQueueUpdate(): void;
      _startRun(trigger: { messageType: 'user'; prompt: string; images?: unknown[] }, onStarted: () => void): Promise<void>;
    };
    const display = steering ? session._steeringMessages : session._followUpMessages;
    const index = display.indexOf(promptText);
    if (index !== -1) display.splice(index, 1);
    session._emitQueueUpdate();
    if (action === 'withdraw') {
      options.preflightResult?.('handled');
      return;
    }
    let started = false;
    try {
      await this.abort();
      // The input has already passed hooks/templates. Start it as the opening
      // turn after abort, retaining its original identity and the other queues.
      const images = Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : undefined;
      const scope = { agent: this.agent, requestId, claimed: false, active: true, priority: true };
      try {
        await context.run(scope, () => session._startRun({ messageType: 'user', prompt: promptText, images }, () => {
          started = true;
          options.preflightResult?.('started');
        }));
      } finally { scope.active = false; }
    } catch (error) {
      if (!started) {
        if (steering) this.agent.steer(message);
        else this.agent.followUp(message);
        (steering ? session._steeringMessages : session._followUpMessages).push(promptText);
        session._emitQueueUpdate();
      }
      throw error;
    }
  };
  AgentSession.prototype.steer = wrap(sessionSteer);
  AgentSession.prototype.followUp = wrap(sessionFollowUp);
  AgentSession.prototype.subscribe = function (listener) {
    let streamingAssistant = false;
    return subscribe.call(this, event => {
      // An extension can serve localhost from inside the agent itself. OS job
      // and process-group checks alone cannot distinguish that from an idle host.
      if (event.type === 'agent_settled' && process.env.PI_N_AGENT_KIND === 'serial') {
        let piNAllowLru = false;
        try {
          piNAllowLru = !process.getActiveResourcesInfo().some(name =>
            /^(?:TCPServerWrap|PipeServerWrap|UDPWrap|FSEventWrap|StatWatcher)$/.test(name));
        } catch { /* no reliable inventory: keep this host */ }
        return listener({ ...event, piNAllowLru } as typeof event);
      }
      if (event.type === 'message_start' && event.message.role === 'assistant') streamingAssistant = true;
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        // Add only to the outbound display event. Never rewrite Pi's messages
        // or model payload. Unknown TTLs must remain unknown on replay.
        const m = event.message;
        const reasoningDrop = streamingAssistant && piShowsReasoningDrop(this, m);
        streamingAssistant = false;
        const model = this.modelRuntime.getPhysicalModel(m.provider, m.responseModel ?? m.model);
        const ttl = model && getPromptCacheTtlMs(model, undefined);
        const read = model?.cost?.cacheRead;
        if (ttl || read || reasoningDrop) return listener({ ...event, message: { ...m,
          ...(reasoningDrop ? { piNReasoningDrop: true } : {}),
          ...(ttl ? { piNCacheTtlMs: ttl } : {}), ...(read ? { piNCacheReadPerMillion: read } : {}),
        } } as typeof event);
      }
      if ((event.type === 'message_start' || event.type === 'message_end') && event.message?.role === 'user') {
        const requestId = identities.get(event.message);
        if (requestId) return listener({ piNRequestId: requestId, ...event } as unknown as typeof event);
      }
      return listener(event);
    });
  };
  Agent.prototype.prompt = function (input: any, ...rest: any[]) {
    // Preserve the exact slash command in Pi's session and output. The context
    // hook projects just the task for providers, including on later turns.
    const goal = goals.getStore();
    if (goal?.original && goal.session.agent === this && Array.isArray(input)) {
      const user = input.find(message => message.role === 'user');
      if (user?.content[0]?.type === 'text' && user.content[0].text === goal.task) {
        user.content[0].text = goal.original;
        user.piNGoal = true;
      }
      goal.original = ''; // Never tag an extension's later turn with this command.
    }
    if (Array.isArray(input)) {
      for (const message of input) if (message && typeof message === 'object') identify(this as unknown as SessionAgent, message);
    } else if (input && typeof input === 'object') {
      identify(this as unknown as SessionAgent, input);
    }
    const scope = context.getStore();
    if (Array.isArray(input) && scope?.active && scope.priority && scope.agent === this) {
      scope.priority = false;
      // Pi would otherwise drain the next regular steer into the same opening
      // request. Let the selected message run first; leave the rest in order.
      const agent = this as unknown as { runPromptMessages(input: unknown[], options: { skipInitialSteeringPoll: boolean }): Promise<void> };
      return startLoop(this, () => agent.runPromptMessages(input, { skipInitialSteeringPoll: true }));
    }
    return agentPrompt.call(this, input, ...rest);
  };
  Agent.prototype.steer = function (message) { identify(this as unknown as SessionAgent, message); steer.call(this, message); };
  Agent.prototype.followUp = function (message) { identify(this as unknown as SessionAgent, message); followUp.call(this, message); };
  AgentSession.prototype.clearQueue = function () { return clearUnreadQueue(this.agent, () => clearQueue.call(this), identities); };
  return () => {
    AgentSession.prototype.prompt = prompt;
    AgentSession.prototype.steer = sessionSteer;
    AgentSession.prototype.followUp = sessionFollowUp;
    AgentSession.prototype.subscribe = subscribe;
    Agent.prototype.prompt = agentPrompt;
    loop.createLoopConfig = createLoopConfig;
    Agent.prototype.steer = steer;
    Agent.prototype.followUp = followUp;
    AgentSession.prototype.clearQueue = clearQueue;
  };
}

let preparedCli: Promise<[typeof import('../pi/packages/coding-agent/src/cli/setup.ts'), typeof import('../pi/packages/coding-agent/src/index.ts')]> | undefined;
// Import/code preparation only: no resources, extensions, sessions or model calls.
export function preparePiCli() {
  return preparedCli ??= Promise.all([
    import('../pi/packages/coding-agent/src/cli/setup.ts'),
    import('../pi/packages/coding-agent/src/index.ts'),
  ]).catch(error => {
    preparedCli = undefined;
    throw error;
  });
}
// Only the Rust-owned home RPC can promote a draft. The ordinary standalone
// command host never receives this capability.
export async function runPiCommandCli(args: string[], options: MainOptions = {},
  home?: {
    promote: (binding: unknown, session: AgentSession) => Promise<string>;
    refresh: () => Promise<{ extensions: string[]; skills: string[] } | undefined>;
  }) {
  const needsSession = () => { throw new Error('This operation requires an active conversation.'); };
  const prompt = AgentSession.prototype.prompt;
  // A custom trigger bypasses prompt(). Reject it *before* Pi records a
  // failed turn, while still allowing passive and next-turn plugin context.
  const sendCustomMessage = AgentSession.prototype.sendCustomMessage;
  AgentSession.prototype.sendCustomMessage = async function (message, options) {
    if (options?.triggerTurn && options.deliverAs !== 'nextTurn') needsSession();
    return sendCustomMessage.call(this, message, options);
  };
  const restore = [() => { AgentSession.prototype.sendCustomMessage = sendCustomMessage; }];
  let live = false;
  AgentSession.prototype.prompt = async function (text, promptOptions) {
    if (live) return prompt.call(this, text, promptOptions);
    const action = String(promptOptions?.streamingBehavior);
    if (home && promptOptions?.source === 'rpc' && (action === 'pi-n-promote' || action === 'pi-n-refresh')) {
      const manager = this.sessionManager;
      if (!this.isIdle || manager.isPersisted() || this.messages.some(message => message.role === 'user' || message.role === 'assistant')) {
        throw new Error('Expected an idle draft');
      }
      if (action === 'pi-n-refresh') {
        const paths = await home.refresh();
        if (paths) {
          // Pi disables automatic discovery for our explicit allowlist. Feed
          // its reload mechanism the updated CLI paths, not just the old set.
          Object.assign(this.resourceLoader, { additionalExtensionPaths: paths.extensions, additionalSkillPaths: paths.skills });
          await this.reload();
        }
        promptOptions.preflightResult?.('handled');
        return;
      }
      const directory = await home.promote(JSON.parse(text), this);
      const header = manager.getHeader()!;
      if (!directory || header.id !== process.env.PI_N_ACTIVE_RUN_ID) throw new Error('Draft session identity mismatch');
      // Enable Pi's ordinary first-message flush on the *same* manager. No
      // replacement, branch, entry copying, second session_start or early file.
      const stamp = header.timestamp.replace(/[:.]/g, '-');
      Object.assign(manager, { customSessionDir: directory, sessionDir: directory,
        sessionFile: join(directory, `${stamp}_${header.id}.jsonl`), persist: true });
      markNewSession(manager);
      for (const reset of restore.splice(0)) reset();
      live = true;
      promptOptions.preflightResult?.('handled');
      return;
    }
    // Pi only dispatches slash commands with expansion enabled and a literal
    // space separator. A slash-shaped sendUserMessage is otherwise a prompt.
    const name = text.startsWith('/') && promptOptions?.expandPromptTemplates !== false ? text.slice(1).split(' ', 1)[0] : undefined;
    if (!name || !this.extensionRunner.getCommand(name)) throw new Error('Only registered extension commands can run without a conversation.');
    return prompt.call(this, text, promptOptions);
  };
  // Commands can manage configuration and credentials. They cannot create a
  // conversation, compact nonexistent history, or start an inference request.
  for (const [prototype, names] of [
    [AgentSession.prototype, ['compact', 'newSession', 'fork', 'navigateTree', 'switchSession']],
    [ModelRuntime.prototype, ['stream', 'streamSimple', 'complete', 'classify', 'generateImages']],
  ] as const) {
    for (const name of names) {
      const object = prototype as unknown as Record<string, unknown>;
      const original = object[name];
      if (typeof original !== 'function') continue;
      object[name] = needsSession;
      restore.push(() => { object[name] = original; });
    }
  }
  try { await runPiCli(args, options); }
  finally {
    AgentSession.prototype.prompt = prompt;
    for (const reset of restore) reset();
  }
}

export async function loadPlannerFactory(path: string) {
  // Use the same Pi virtual modules even when the embedded Planner is
  // materialized in the Run directory outside the installation tree.
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  return createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true })
    .import<import('../pi/packages/coding-agent/src/index.ts').ExtensionFactory>(path, { default: true });
}

export { SessionManager };
export const PI_N_SESSION_FORMAT = 1;

// Keep the current edits normalization, but never fold retired top-level edits
// into a second replacement, even when a valid edits array was also supplied.
export function createEditToolDefinition(...args: Parameters<typeof piEditTool>) {
  const tool = piEditTool(...args);
  return { ...tool, prepareArguments(input: unknown) {
    if (input && typeof input === 'object' && ('oldText' in input || 'newText' in input)) {
      throw new Error('Unsupported edit input: use path and edits[]');
    }
    return tool.prepareArguments ? tool.prepareArguments(input) : input;
  } };
}

export function assertCurrentPiSettings(settings: Record<string, any>) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  if (['queueMode', 'websockets', 'apiKeys', 'showCacheMissNotices'].some(key => Object.hasOwn(settings, key)) ||
      (settings.skills !== null && typeof settings.skills === 'object' && !Array.isArray(settings.skills)) ||
      (settings.retry && typeof settings.retry === 'object' && Object.hasOwn(settings.retry, 'maxDelayMs'))) {
    throw new Error('Unsupported Pi settings format; update settings explicitly before using Pi^n');
  }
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
    const settings = join(directory, 'settings.json');
    if (readSettings && existsSync(settings)) {
      let parsed;
      try { parsed = JSON.parse(readFileSync(settings, 'utf8').replace(/^\uFEFF/, '')); }
      catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) continue;
        throw error;
      }
      assertCurrentPiSettings(parsed);
    }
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
  return serializeSessionBranch(SessionManager.inMemory(header.cwd, undefined, entries));
}

export function assertCurrentSessionFile(path: string) {
  const { header, complete } = readPiHeader(path);
  if (!complete) throw new Error('Unsupported Pi^n Pi session header');
  assertCurrentSessionHeader(header);
}

// These private touchpoints are deliberately confined to the pinned binding.
// Guard every SDK load, including continue/fork/setSessionFile and RPC switching,
// before upstream's _loadEntries can migrate and rewrite the original file.
const openSession = SessionManager.open;
SessionManager.open = function (path, ...args) {
  const resolved = resolvePiPath(path);
  if (existsSync(resolved)) assertCurrentSessionFile(resolved);
  // The SDK constructor can create sessionDir before _setSessionFile runs.
  return openSession.call(this, resolved, ...args);
};
const sessionPrototype = SessionManager.prototype as any;
const setSessionFile = sessionPrototype._setSessionFile;
sessionPrototype._setSessionFile = function (path: string, ...args: any[]) {
  const resolved = resolvePiPath(path);
  if (existsSync(resolved)) assertCurrentSessionFile(resolved);
  return setSessionFile.call(this, resolved, ...args);
};
const loadEntries = sessionPrototype._loadEntries;
sessionPrototype._loadEntries = function (entries: any[], ...args: any[]) {
  const header = entries.find(entry => entry.type === 'session');
  // Current SDK callers may restore a headerless entry tree in memory. That
  // path creates a fresh header and never invokes file/version migration.
  if (this.persist || header) assertCurrentSessionHeader(this.persist ? entries[0] : header);
  return loadEntries.call(this, entries, ...args);
};
const newSession = SessionManager.prototype.newSession;
SessionManager.prototype.newSession = function (...args) {
  const result = newSession.apply(this, args);
  markNewSession(this);
  return result;
};
const createBranchedSession = sessionPrototype.createBranchedSession;
sessionPrototype.createBranchedSession = function (...args: any[]) {
  assertCurrentSessionHeader(this.getHeader());
  const ownRewrite = Object.getOwnPropertyDescriptor(this, '_rewriteFile');
  const rewrite = this._rewriteFile;
  // This synchronous SDK operation constructs a fresh header itself. Tag that
  // header before its first write, without changing the SDK's branch algorithm.
  this._rewriteFile = function (...writeArgs: any[]) {
    markNewSession(this);
    return rewrite.apply(this, writeArgs);
  };
  try {
    const result = createBranchedSession.apply(this, args);
    markNewSession(this); // In-memory and not-yet-flushed branches do not rewrite.
    return result;
  } finally {
    if (ownRewrite) Object.defineProperty(this, '_rewriteFile', ownRewrite);
    else delete this._rewriteFile;
  }
};
SessionManager.forkFrom = function (source, cwd, directory, options) {
  // Validate before upstream can create a target file. Seed the current header
  // ourselves because upstream forkFrom constructs an unmarked Pi-only header.
  const original = SessionManager.open(source);
  assertCurrentSessionHeader(original.getHeader());
  const target = SessionManager.create(cwd, directory, options);
  const header = target.getHeader()!;
  header.parentSession = resolvePiPath(source);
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

const piSettings = SettingsManager as any;
const migrateSettings = piSettings.migrateSettings;
piSettings.migrateSettings = function (settings: Record<string, any>) {
  assertCurrentPiSettings(settings);
  return migrateSettings.call(this, settings);
};
const createSettings = SettingsManager.create;
SettingsManager.create = function (cwd, agentDir = resolveAgentDir(), ...args) {
  assertCurrentPiDirectories(cwd, agentDir, args[0]?.projectTrusted !== false);
  const settings = createSettings.call(this, cwd, agentDir, ...args);
  // Pi reads these on session creation and /reload. Batch each queue at its
  // own delivery point without writing to the user's Pi settings.
  settings.getSteeringMode = () => 'all';
  settings.getFollowUpMode = () => 'all';
  return settings;
};
const packagePrototype = DefaultPackageManager.prototype as any;
packagePrototype.getNpmInstallPath = function (source: unknown, scope: unknown) {
  return this.getManagedNpmInstallPath(source, scope);
};

function resolveCliAgentDir(args: string[]): string | undefined {
  let agentDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    if (args[i] === '--agent-dir') agentDir = args[++i] || undefined;
  }
  return agentDir;
}

export async function runPiCli(args: string[], options: MainOptions = {}) {
  assertCurrentPiDirectories(process.cwd(), resolveCliAgentDir(args) ?? resolveAgentDir());
  const [{ setupCli }, { main }] = await preparePiCli();
  setupCli();
  // Use the same model overlay and context windows as the Provider/Auth host.
  const create = ModelRuntime.create;
  const restoreQueueIdentity = installQueueIdentity();
  ModelRuntime.create = createPiNModelRuntime;
  try { await main(args, options); }
  finally {
    ModelRuntime.create = create;
    restoreQueueIdentity();
  }
}
