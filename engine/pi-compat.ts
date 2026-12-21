// Pi^n's source-level CLI and session binding. Provider-only startup uses the
// separate, narrow pi-provider-compat.ts binding instead of the SDK barrel.
export {
  SettingsManager,
  DefaultPackageManager,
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
import { type AssistantMessage, contentText, getPromptCacheTtlMs } from '../pi/packages/ai/src/index.ts';
export { contentText };
import type { ScriptJob } from './codemode-background.ts';
import { writeRawStdout } from '../pi/packages/coding-agent/src/core/output-guard.ts';
import { ModelRuntime, createPiNModelRuntime } from './pi-provider-compat.ts';
export { ModelRuntime, getModelThinkingCapabilities } from './pi-provider-compat.ts';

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
import type { AgentSessionEvent, BashToolOptions, BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, ExtensionToolContext, MainOptions, InlineExtension } from '../pi/packages/coding-agent/src/index.ts';
import { AgentSession, SessionManager, DefaultPackageManager, createBashToolDefinition,
  getAgentDir } from '../pi/packages/coding-agent/src/index.ts';
import type { Agent } from '../pi/packages/agent/src/index.ts';
export { runToolCall } from '../pi/packages/agent/src/index.ts';
export { NestedCallRecorder, type NestedToolExecutionEvent } from '../pi/packages/coding-agent/src/core/nested-tool-calls.ts';
import { combineUsage } from '../pi/packages/coding-agent/src/core/usage-totals.ts';
export { combineUsage };
import { reasoningDrop } from './reasoning-notice.ts';
import { bindWithExecutionRetries, executionRetryPolicy } from './retry-policy.ts';
import { bindDescendant } from './tool-call-identity.ts';
import { bindToolExecution, runToolExecution, sessionsByManager, toolExecution, toolLoopScope } from './tool-execution.ts';
import { isWorkspaceTool, markWorkspaceTool } from './tool-outcome.ts';
import { meteredScriptContext } from './codemode-usage.ts';
import type { UsageAPI } from './tool-usage.ts';
import {
  SessionJobs, backgroundCommand, claimForeground, detachSessionJobs, steerForeground, stopStartupJobs,
  type SessionJobBridge,
} from './session-jobs.ts';
export { claimForeground, stoppedBackgroundJobs, type SessionJobBridge } from './session-jobs.ts';
import { hasEditedBody, inToolPhase, nestedBinding, newAgentExecution, promotedBinding } from './tool-result-policy.ts';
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
import { createSessionTimeout } from './bash-timeout-session.ts';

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

// Pi's settings already reflect project trust. Never reopen settings by cwd.
export function piBashOptions(pi: ExtensionAPI): BashToolOptions {
  const settings = pi.getSettings?.();
  return {
    commandPrefix: settings?.shellCommandPrefix,
    shellPath: settings?.shellPath ? normalizePath(settings.shellPath) : undefined,
  };
}

// Wait for Pi to resolve CLI filters and extension precedence. A rebind may
// replace our own adapter, but never claim another extension's Bash.
export function canAdaptBash(pi: ExtensionAPI, manager?: object) {
  return pi.getAllTools().some(tool => tool.name === 'bash' && tool.sourceInfo.source === 'builtin') ||
    !!manager && isWorkspaceTool(sessionsByManager.get(manager)?.getToolDefinition('bash'));
}

export type BashTimeoutPolicy = (workspace?: BashToolOptions, view?: (text: string) => string) => TimeoutTool;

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
function timeoutCommands(pi: ExtensionAPI, allowBackground: boolean, inCodeMode: () => boolean,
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
        if (args.trim() || !ctx.hasUI || (allowBackground && !inCodeMode())) {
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

// The RPC owner closes the original file observation. Never consume another
// call's observation while filtering a detached result.
export function isPromotedResult(manager: object | undefined, id: string) {
  return !!promotedBinding(manager, id);
}

export const codeModeEntry = 'pi-n:code-mode';

// An extension can own the name even after initial registration. Only the
// script executor mounted by this host needs its job and Bash adapters.
export function scriptToolOwner(manager: ExtensionContext['sessionManager']) {
  const tool = sessionsByManager.get(manager)?.getToolDefinition('codemode');
  if (!tool) return undefined;
  return isWorkspaceTool(tool) ? 'workspace' : 'extension';
}

export function restoreCodeMode(manager: Pick<ExtensionContext['sessionManager'], 'getBranch'>) {
  const saved = manager.getBranch().find(entry => entry.type === 'custom' && entry.customType === codeModeEntry);
  if (saved?.type === 'custom' && (saved.data === 'auto' || saved.data === 'off' || saved.data === 'on' || saved.data === 'only')) return saved.data;
}

export type LoadoutOptions = BeforeAgentStartEvent['systemPromptOptions'];

// Pi resolves selectedTools *after* all before_agent_start handlers. This
// synchronous boundary is shared by the first request and every continuation.
// Patch only the session that mounted our extension and release it on reload.
export function bindDiscoveryLoadout(ctx: ExtensionContext, select: (names: string[], replaced: boolean) => string[],
  live: (names: string[]) => string[], projected: () => boolean | undefined,
  refresh: (options: LoadoutOptions, replaced: boolean) => void) {
  const session = sessionsByManager.get(ctx.sessionManager);
  if (!session) throw new Error('Code Mode needs a bound Pi session');
  const prepare = session['_preparePromptAndToolLoadout'];
  if (typeof prepare !== 'function') throw new Error('Unsupported Pi Code Mode loadout boundary');
  const { runtime } = session.resourceLoader.getExtensions();
  const { getActiveTools, setActiveTools, refreshTools } = runtime;
  const replaced = () => scriptToolOwner(ctx.sessionManager) === 'extension';
  const available = (names: string[]) => {
    if (!names.includes('codemode')) return names;
    const tool = session.getToolDefinition('codemode');
    return tool && tool.exposure !== 'hidden' ? names : names.filter(name => name !== 'codemode');
  };
  // Pi's extension actions present the next selection to other extensions.
  // The session keeps Pi's own executable tools and declaration mask together
  // until the model request has consumed them.
  runtime.getActiveTools = () => {
    const names = getActiveTools();
    if (replaced()) return names;
    const next = live(names);
    return next === names ? names : available(next);
  };
  runtime.setActiveTools = names => setActiveTools(select(names, replaced()));
  runtime.refreshTools = () => {
    // A registration may activate a tool matching a CLI allowlist. Keep an
    // unrelated refresh from replacing a pending script activation.
    refreshTools();
    const current = projected();
    if (current === undefined || replaced()) return;
    const names = getActiveTools();
    if (current !== names.includes('codemode')) setActiveTools(select(names, false));
  };
  session['_preparePromptAndToolLoadout'] = (options, ...rest) => {
    const external = replaced();
    // Pi ignores excluded and hidden tools even in a forced or restored mode.
    const selected = select(options.selectedTools, external);
    options.selectedTools = external ? selected : available(selected);
    refresh(options, external);
    return prepare.call(session, options, ...rest);
  };
  return () => {
    session['_preparePromptAndToolLoadout'] = prepare;
    Object.assign(runtime, { getActiveTools, setActiveTools, refreshTools });
  };
}

type ScriptScope = {
  manager: ExtensionToolContext['sessionManager'];
  job: ScriptJob;
};
const scriptCalls = new AsyncLocalStorage<ScriptScope>();

// An extension may start another Pi session inside a tool. It inherits the
// async context but not the script's execution IDs, Bash policy or evidence.
function sessionScript(manager: object | undefined) {
  const script = scriptCalls.getStore();
  return script?.manager === manager ? script : undefined;
}

export function isBackgroundScriptCall(manager: ExtensionContext['sessionManager'], nativeId: string): boolean {
  const script = sessionScript(manager);
  return !!script?.job.background && nativeId.startsWith(script.job.toolCallId + '/');
}

export function executionToolCallId(manager: ExtensionContext['sessionManager'], nativeId: string): string {
  const promoted = promotedBinding(manager, nativeId);
  if (promoted) return promoted.id;
  const root = nestedBinding(manager);
  if (root && nativeId.startsWith(root.raw + '/')) return bindDescendant(root, nativeId);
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
  const owner = toolExecution(sessionsByManager.get(ctx.sessionManager));
  const scope: ScriptScope = { manager: ctx.sessionManager, job: script };
  if (owner && script.binding) script.snapshot = owner.snapshot(script.binding);
  return meteredScriptContext(ctx, script, api, combineUsage,
    (...args) => scriptCalls.run(scope, () => ctx.executeTool(...args)));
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
  const jobs = new SessionJobs(pi, writeRawStdout);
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
  const config: typeof import('../node_modules/pi-simple-timeout/lib/config.ts') = loader(configPath);
  const commands: typeof import('../node_modules/pi-simple-timeout/lib/timeout-command.ts') = loader(commandPath);
  const { Type } = VIRTUAL_MODULES.typebox as typeof import('typebox');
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

  const createTool = (settings: Parameters<TimeoutFactory>[0], view?: (text: string) => string) => {
    const tool = originalBashTimeout.createDefaultTimeoutBashToolDefinition(settings);
    const jobs = settings.backgroundEnabled ? bridge.jobs : undefined;
    const execute = tool.execute.bind(tool);
    tool.execute = (...args) => {
      // A background script can outlive an Auto mode switch. Its subsequent
      // Bash calls must still be awaited, including when the user steers.
      if (sessionScript(args[4]?.sessionManager)) return timedNativeBash(settings).execute(...args);
      if (jobs) {
        const [toolCallId, params, , , ctx] = args;
        const handoff = claimForeground(jobs, ctx?.sessionManager, 'bash', toolCallId);
        if ('background' in params && params.background === true) {
          if (inToolPhase()) throw new Error('Nested Bash calls must run in the foreground.');
          return jobs.launchBash(ctx?.sessionManager, { toolCallId, view, handoff }, () => execute(...args));
        }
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
  // Compose the pinned executor and menu directly. No replacement modules,
  // intercepted startup handlers or second job registry. Configuration is
  // read when mounted, never while a spare host is importing the code.
  return (pi: ExtensionAPI) => {
    const timeout = createSessionTimeout(pi, config);
    const jobs = new SessionJobs(pi, writeRawStdout, config.isValidTimeoutSeconds);
    bridge.jobs = jobs;
    const controller = {
      ...timeout,
      getBackgroundDefault: () => config.readTimeoutSettings().backgroundEnabled,
      setBackgroundDefault: (enabled: boolean) => config.writeTimeoutSettings({ ...config.readTimeoutSettings(), backgroundEnabled: enabled }),
    };
    let backgroundEnabled = bridge.allowBackground && controller.getBackgroundDefault();
    let codeMode = false;
    const usesScripts = (ctx: ExtensionContext) => scriptToolOwner(ctx.sessionManager) === 'workspace' &&
      pi.getActiveTools().includes('codemode');

    function register(ctx: ExtensionContext, baseOptions: BashToolOptions, active: boolean) {
      const { cwd, sessionManager } = ctx;
      // The executor only calls start(). Its types require the concrete
      // plugin registry even though the runtime accepts a start capability.
      const options: Parameters<TimeoutFactory>[0] = {
        cwd, baseOptions, getDefaultTimeoutSeconds: timeout.currentSeconds, backgroundEnabled,
        backgroundJobs: jobs as unknown as Parameters<TimeoutFactory>[0]['backgroundJobs'],
      };
      const select = (enabled: boolean) => {
        codeMode = enabled;
        if (!canAdaptBash(pi, sessionManager)) return;
        // Build the declared and executed tool together. Workspace bindings
        // augment Pi's session options before the plugin builds its executor.
        const policy: BashTimeoutPolicy = (workspace, view) => {
          const scoped = workspace ? { ...options, baseOptions: { ...baseOptions, ...workspace } } : options;
          if (enabled) return timedNativeBash(scoped);
          const tool = createTool(scoped, view);
          // /timeout changes execution, never the serialized tool prefix.
          const { properties } = tool.parameters;
          const description = backgroundEnabled
            ? 'Timeout in seconds (optional). Foreground commands use the session setting. Background commands have no default.'
            : sessionTimeoutDescription;
          tool.parameters = Type.With(tool.parameters, { properties: {
            ...properties, timeout: Type.With(properties.timeout, { description }),
          } });
          if (backgroundEnabled) {
            tool.description += ' In Pi^n, unfinished background jobs keep the execution open. Set a timeout for jobs that may not exit on their own.';
          }
          return tool;
        };
        if (bridge.hasBashHost()) bridge.setPolicy(policy);
        else pi.registerTool(markWorkspaceTool(policy()));
      };
      bridge.setCodeMode = enabled => { if (enabled !== codeMode) select(enabled); };
      select(active);
    }

    pi.on('session_start', (_, ctx) => {
      if (bridge.allowBackground) jobs.bind(ctx);
      const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'custom' &&
        entry.customType === 'pi-timeout:background' && typeof entry.data === 'boolean');
      backgroundEnabled = bridge.allowBackground && (entry?.type === 'custom' ? entry.data === true : controller.getBackgroundDefault());
      if (!entry) pi.appendEntry('pi-timeout:background', backgroundEnabled);
      register(ctx, piBashOptions(pi), usesScripts(ctx));
    });
    pi.on('before_agent_start', (_, ctx) => bridge.setCodeMode?.(usesScripts(ctx)));
    pi.on('session_shutdown', async () => {
      await jobs.shutdown();
      if (bridge.jobs === jobs) bridge.reset();
    });
    const registerCommand = timeoutCommands(pi, bridge.allowBackground, () => codeMode, config);
    commands.registerTimeoutCommand({ ...pi, registerCommand }, controller);
    registerCommand('bg', backgroundCommand(bridge, {
      current: () => codeMode ? undefined : backgroundEnabled,
      next: controller.getBackgroundDefault,
      set: (enabled, ctx) => commands.applyBackground(enabled, controller, ctx),
    }));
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
    let batching = false;
    pi.on('session_start', (_event, ctx) => {
      // On reload Pi reads settings again. A mode-only rebind skips that
      // step, so return the queues to Pi's settings when leaving RPC.
      const session = sessionsByManager.get(ctx.sessionManager);
      if (ctx.mode !== 'rpc') {
        if (batching && session) {
          session.agent.steeringMode = session.settingsManager.getSteeringMode();
          session.agent.followUpMode = session.settingsManager.getFollowUpMode();
        }
        batching = false;
        return;
      }
      if (session) {
        session.agent.steeringMode = session.agent.followUpMode = 'all';
        batching = true;
      }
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
// Pi's public peek returns one lane, preferring steering. Lift just that
// lane synchronously and restore the modes before invoking any callbacks.
function takeSteering(agent: AgentSession['agent']) {
  const { steeringMode, followUpMode } = agent;
  try {
    agent.steeringMode = agent.followUpMode = 'all';
    const first = agent.peekQueuedMessages();
    agent.clearSteeringQueue();
    const followUp = agent.peekQueuedMessages();
    const same = first.length === followUp.length && first.every((item, i) => item === followUp[i]);
    return { steering: same ? [] : first, followUp };
  } finally {
    agent.steeringMode = steeringMode;
    agent.followUpMode = followUpMode;
  }
}

// The display includes turns already drained into prepareNextTurn. Only
// objects still in the Agent queues can be withdrawn or sent immediately.
export function clearUnreadQueue(agent: AgentSession['agent'], clearDisplayQueue: () => unknown, identities?: WeakMap<object, QueueIdentity>) {
  const { steering, followUp } = takeSteering(agent);
  clearDisplayQueue();
  // Alt+Q recalls user input, not extension-owned control/context messages.
  for (const message of steering) if (message.role !== 'user') agent.steer(message);
  for (const message of followUp) if (message.role !== 'user') agent.followUp(message);
  const text = (messages: typeof steering) => messages.filter(message => message.role === 'user')
    .map(message => contentText(message.content, ''));
  const result = { steering: text(steering), followUp: text(followUp) };
  if (!identities) return result;
  return { ...result, messages: [...steering, ...followUp].filter(message => message.role === 'user').map(message => ({
    requestId: identities.get(message)?.requestId, text: contentText(message.content, ''),
    images: Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : [],
  })) };
}

export function takeUnreadQueueItem(agent: AgentSession['agent'], matches: (message: object) => boolean) {
  const { steering, followUp } = takeSteering(agent);
  const find = (lane: typeof steering) => lane.find(message => message.role === 'user' && matches(message));
  const steer = find(steering);
  const message = steer ?? find(followUp);
  for (const queued of steering) if (queued !== message) agent.steer(queued);
  if (message && !steer) {
    agent.clearFollowUpQueue();
    for (const queued of followUp) if (queued !== message) agent.followUp(queued);
  }
  if (message?.role !== 'user') return;
  // Unrendered turns can precede this lane in Pi's display. Count from
  // the unread tail to disambiguate equal labels after input transforms.
  const lane = steer ? steering : followUp;
  const later = lane.slice(lane.indexOf(message) + 1).filter(item => item.role === 'user').length;
  return { message, steering: !!steer, later };
}

// The session's live branch still ends at the preceding response during
// message_end. A withheld block may be reported on every subsequent request.
function hasNewReasoningDrop(session: AgentSession, message: AssistantMessage) {
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return false;
  const current = reasoningDrop(message.diagnostics);
  if (!current) return false;
  const last = session.sessionManager.getBranch().findLast(entry =>
    entry.type === 'message' && entry.message.role === 'assistant');
  const previous = last?.type === 'message' && last.message.role === 'assistant'
    ? reasoningDrop(last.message.diagnostics) : null;
  return !previous || current.provider !== previous.provider || current.droppedCount > previous.droppedCount;
}

// AgentSession exposes subscriptions but not a public way to publish an
// SDK-dispatched child event. Call its fan-out without replacing it.
export function publishNestedEvent(session: AgentSession, event: AgentSessionEvent) {
  session['_emit'](event);
}

const startLoop = (agent: Agent, run: () => Promise<void>) =>
  scriptCalls.exit(() => newAgentExecution(() => runToolExecution(agent, run)));
// Scope only the Agent belonging to a bound session. A separate SDK agent
// in the same process never inherits global tool or loop overrides.
const scopedSessions = new WeakMap<AgentSession, ReturnType<typeof createSessionQueue>>();
// Pair the queued disposition with the exact user object, even with concurrent
// input hooks, rewritten text or no queue identity adapter installed.
type SteerInput = { agent: AgentSession['agent']; message?: object };
const steerInput = new AsyncLocalStorage<SteerInput | undefined>();

type QueueIdentity = { requestId: string; planner: boolean };
type QueueInput = QueueIdentity & {
  agent: AgentSession['agent']; identities: WeakMap<object, QueueIdentity>;
  claimed: boolean; active: boolean; prioritize?: (label: string) => void;
};
const queueInput = new AsyncLocalStorage<QueueInput | undefined>();
type Goal = { session: AgentSession; original: string; task: string; started: () => void; run?: Promise<void> };
const goals = new AsyncLocalStorage<Goal>();
const replacing = new WeakSet<AgentSession['agent']>();

function identify(agent: AgentSession['agent'], message: Parameters<Agent['steer']>[0]) {
  const scope = queueInput.getStore();
  if (scope?.active && !scope.claimed && scope.agent === agent && message.role === 'user') {
    scope.identities.set(message, { requestId: scope.requestId, planner: scope.planner });
    // Planner history also replays the saved Pi user message without the
    // RPC event envelope. Never derive its identity from rendered text.
    if (scope.planner) Object.assign(message, { piNPlannerSteerId: scope.requestId });
    scope.claimed = true;
  }
}

type UserMessage = Extract<Parameters<Agent['steer']>[0], { role: 'user' }>;

// Pi applies message_end replacements in place before persistence. Keep
// extension edits to the body and restore only the receipt owned by the
// original queued object. The transport ID never belongs in a Pi message.
export function restoreQueueReceipt(session: AgentSession, original: UserMessage, replacement?: UserMessage) {
  const identity = scopedSessions.get(session)?.identity(original);
  if (!queueEnabled && !identity) return replacement;
  const expected = identity?.planner ? identity.requestId : undefined;
  const message = replacement ?? original;
  if (!('piNRequestId' in message) && ('piNPlannerSteerId' in message
    ? message.piNPlannerSteerId === expected && expected !== undefined : expected === undefined)) return replacement;
  // A handler may mutate the original or return a frozen replacement.
  const target = replacement ? { ...replacement } : original;
  Reflect.deleteProperty(target, 'piNRequestId');
  if (expected) Object.assign(target, { piNPlannerSteerId: expected });
  else Reflect.deleteProperty(target, 'piNPlannerSteerId');
  return replacement ? target : undefined;
}

function bindSessionLoops(session: AgentSession) {
  const bound = scopedSessions.get(session);
  if (bound) return bound;
  const queue = createSessionQueue(session);
  scopedSessions.set(session, queue);
  const agent = session.agent;
  const { prompt, continue: resume, followUp, steer: enqueue } = agent;
  agent.prompt = (input: any, ...rest: any[]) => startLoop(agent, () => {
    // Preserve the original /goal command for history. Only the task goes
    // into the provider context, including on later turns.
    const goal = goals.getStore();
    if (goal?.original && goal.session === session && Array.isArray(input)) {
      const user = input.find(message => message.role === 'user');
      if (user?.content[0]?.type === 'text' && user.content[0].text === goal.task) {
        user.content[0].text = goal.original;
        user.piNGoal = true;
      }
      goal.original = '';
    }
    const scope = queueInput.getStore();
    if (scope?.active && scope.agent === agent) {
      const user = Array.isArray(input) ? input.find(message => message?.role === 'user') : input;
      if (user?.role === 'user') {
        identify(agent, user);
        scope.prioritize?.(contentText(user.content, ''));
      }
    }
    return Reflect.apply(prompt, agent, [input, ...rest]);
  });
  agent.continue = () => startLoop(agent, () => resume.call(agent));

  // Pi polls again after an interrupted tool settles. Both RPC interrupt
  // paths (abort then prompt, or send a queue item) leave unread input with
  // the session. A native loop still uses Pi's own polling behavior.
  const createLoopConfig = agent['createLoopConfig'];
  agent['createLoopConfig'] = options => {
    const scope = queueInput.getStore();
    if (scope?.active && scope.agent === agent && scope.prioritize && scope.claimed) {
      // Preserve public Agent.prompt dispatch. Use the same first-poll
      // exception Pi uses for continue() after draining a steering batch.
      delete scope.prioritize;
      options = { ...options, skipInitialSteeringPoll: true };
    }
    const config = createLoopConfig.call(agent, options);
    const signal = agent.signal;
    const rpc = !!toolExecution(session);
    for (const key of ['getSteeringMessages', 'getFollowUpMessages'] as const) {
      const poll = config[key];
      if (poll) config[key] = () => signal?.aborted && (rpc || replacing.has(agent)) ? Promise.resolve([]) : poll();
    }
    return config;
  };
  agent.followUp = message => {
    identify(agent, message);
    followUp.call(agent, message);
  };
  agent.steer = message => {
    identify(agent, message);
    enqueue.call(agent, message);
    const input = steerInput.getStore();
    if (input?.agent === agent && message.role === 'user') input.message = message;
  };
  const { prompt: submit, steer, followUp: later, clearQueue } = session;
  session.followUp = (...args) => (queueEnabled ? queue.followUp : later).call(session, ...args);
  session.clearQueue = () => queueEnabled ? queue.clear() : clearQueue.call(session);
  session.prompt = (text, options) => {
    const input = options?.source === 'rpc' && options.streamingBehavior === 'steer' ? { agent } : undefined;
    return steerInput.run(input, () => queueEnabled || queue.deferred(options)
      ? queue.prompt.call(session, text, options)
      : submit.call(session, text, watchSteer(session, options)));
  };
  session.steer = async (text, images, options) => {
    const input: SteerInput | undefined = options?.source === 'rpc' ? { agent } : undefined;
    const disposition = await steerInput.run(input, () => (queueEnabled ? queue.steer : steer).call(session, text, images, options));
    if (input && disposition === 'queued') steerForeground(session, input.message);
    return disposition;
  };
  return queue;
}

// Pi exposes the manager, not the AgentSession, to extensions in every mode.
// RPC also needs the execution boundary in place before session_start runs.
const bindExtensions = AgentSession.prototype.bindExtensions;
const commandBinding = new AsyncLocalStorage<(session: AgentSession) => void>();
AgentSession.prototype.bindExtensions = async function (bindings) {
  sessionsByManager.set(this.sessionManager, this);
  bindSessionLoops(this);
  if (bindings.mode === 'rpc') commandBinding.getStore()?.(this);
  return bindWithExecutionRetries(this, () => {
    const startup = bindToolExecution(this, bindings.mode, detachSessionJobs);
    const bind = () => bindExtensions.call(this, bindings);
    return startup ? startup(bind, () => stopStartupJobs(this)) : bind();
  });
};

// A host may subscribe before deciding on RPC mode. Resolve the live pipeline
// for each event, independently of queue tags and background capabilities.
const subscribeSession = AgentSession.prototype.subscribe;
AgentSession.prototype.subscribe = function (listener) {
  // Pi RPC subscribes before bindExtensions. Both paths reuse the same owner.
  if (queueEnabled) bindSessionLoops(this);
  let project: Listener | undefined;
  return subscribeSession.call(this, event => {
    // Listeners may predate the RPC binding or outlive the CLI adapter.
    const queue = scopedSessions.get(this);
    const deliver = queue ? (project ??= queue.project(listener)) : listener;
    const execution = toolExecution(this);
    const projected = execution?.ids.project(event, nestedBinding(this.sessionManager)) ?? event;
    if (projected.type === 'message_end' && projected.message.role === 'toolResult' && hasEditedBody(projected.message)) {
      const edited = { ...projected, message: { ...projected.message, piNResultBody: true } };
      return deliver(edited);
    }
    if (event.type === 'tool_execution_end' && event.isError && execution?.fileMutationApplied(event.result, event.toolCallId)) {
      const applied = { ...projected, piNFileMutationApplied: true };
      return deliver(applied);
    }
    deliver(projected);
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
    if (disposition === 'queued') steerForeground(session, steerInput.getStore()?.message);
    report?.(disposition);
  };
  watching.add(preflightResult);
  return { ...options, preflightResult };
}
// The CLI owns its transport. Activation never replaces SDK class methods.
let queueEnabled = 0;
export function installQueueIdentity() {
  queueEnabled++;
  let active = true;
  return () => {
    if (active) queueEnabled--;
    active = false;
  };
}

type Listener = Parameters<AgentSession['subscribe']>[0];
// The private queue envelope is removed before slash parsing or extension input
// hooks. Async-local scope follows only that submission through async rewriting;
// nested, unmarked extension submissions explicitly start an unowned scope.
function createSessionQueue(session: AgentSession) {
  const identities = new WeakMap<object, QueueIdentity>();
  const deferredInputs = new WeakMap<object, { requestId: string; text: string; planner: boolean }>();
  const literalPrefix = '\0pi-n-literal-slash:';
  const marker = /\n\n<pi-n-(node-|)steer-id>([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})<\/pi-n-\1steer-id>$/;
  // The mailbox always specifies a lane, even when its message starts an
  // idle turn. Opening prompts have no lane and their entire text is literal.
  const hasQueueLane = (options?: PromptOptions) =>
    options?.streamingBehavior === 'steer' || options?.streamingBehavior === 'followUp';
  const wrap = <T extends (this: AgentSession, text: string, ...args: any[]) => Promise<any>>(original: T, mayDefer = false): T => function (this: AgentSession, text: string, ...args: any[]) {
    // Pi defers prompt(text, options) during agent_settled and calls prompt
    // again after the first promise returns. Carry identity on its private
    // options object, without decoding already-cleaned user text a second time.
    const saved = mayDefer && args[0] && typeof args[0] === 'object' ? deferredInputs.get(args[0]) : undefined;
    const carried = saved?.text === text ? saved : undefined;
    const source = mayDefer ? args[0]?.source : args[1]?.source;
    // steer() and followUp() are themselves queue submissions. prompt()
    // also carries ordinary messages and private, non-queue RPC actions.
    const match = !carried && source === 'rpc' && (!mayDefer || hasQueueLane(args[0])) ? marker.exec(text) : null;
    const requestId = carried?.requestId ?? match?.[2];
    const planner = carried?.planner ?? (match?.[1] === '');
    const scope = requestId ? { agent: this.agent, identities, requestId, planner, claimed: false, active: true } : undefined;
    let input = match ? text.slice(0, match.index) : text;
    // Install the watcher after preflight ordering has supplied its callback.
    // Pi replays this exact options object after agent_settled.
    if (mayDefer) args[0] = watchSteer(this, args[0]);
    if (mayDefer && !carried && source === 'rpc' && input.startsWith(literalPrefix)) {
      // Use Pi's literal sendUserMessage semantics. Disabling expansion alone
      // would still let /goal's input hook dispatch pasted or multiline prose.
      input = input.slice(literalPrefix.length);
      args[0] = { ...args[0], expandPromptTemplates: false, source: 'extension' };
    }
    if (mayDefer && requestId) {
      // Key the exact options object that Pi will save for a deferred prompt.
      const options = { ...args[0] };
      deferredInputs.set(options, { requestId, text: input, planner });
      args[0] = options;
    }
    try {
      return queueInput.run(scope, () => original.call(this, input, ...args))
        .finally(() => { if (scope) scope.active = false; });
    } catch (error) {
      if (scope) scope.active = false;
      throw error;
    }
  } as T;
  const { prompt, steer, followUp, clearQueue } = session;
  const markedPrompt = wrap(prompt, true);
  let preflight: Promise<boolean> | undefined;
  // pi-goal-rail launches a nested, fire-and-forget sendUserMessage. Bind the
  // RPC receipt to that actual turn, including auth errors and queue ordering.
  const dispatch: AgentSession['prompt'] = async function (this: AgentSession, text, options) {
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
    const previous = preflight;
    const opening = options.streamingBehavior === undefined;
    if (opening || (hasQueueLane(options) && marker.test(text))) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      preflight = promise;
      const finish = (allowNext: boolean) => {
        if (preflight === promise) preflight = undefined;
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
    const picked = takeUnreadQueueItem(this.agent, message => identities.get(message)?.requestId === requestId);
    if (!picked) throw new Error('This message is no longer queued');
    const { message, steering, later } = picked;
    const promptText = contentText(message.content, '');
    // Pi exposes these display lists as read-only and can clear only both
    // entire queues. Never rebuild a lane through input handlers.
    const display = () => steering ? this['_steeringMessages'] : this['_followUpMessages'];
    const labels = display();
    const index = labels.length - 1 - later;
    if (labels[index] === promptText) labels.splice(index, 1);
    if (action === 'withdraw') {
      this['_emitQueueUpdate']();
      options.preflightResult?.('handled');
      return;
    }
    let started = false;
    try {
      replacing.add(this.agent);
      try { await this.abort(); }
      finally { replacing.delete(this.agent); }
      // The input has already passed hooks/templates. Start it as the opening
      // turn after abort, retaining its original identity and the other queues.
      const images = Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : undefined;
      const scope: QueueInput = {
        agent: this.agent, identities, requestId, claimed: false, active: true,
        planner: identities.get(message)!.planner,
        // Pi consumes the first equal display label at message_start, steering
        // first. Give the selected turn its own normalized label so delivery
        // cannot remove a different pending message with identical text.
        prioritize: label => { this['_steeringMessages'].unshift(label); },
      };
      try {
        await queueInput.run(scope, () => this['_startRun']({ messageType: 'user', prompt: promptText, images }, () => {
          started = true;
          options.preflightResult?.('started');
        }));
      } finally { scope.active = false; }
    } catch (error) {
      if (!started) {
        if (steering) this.agent.steer(message);
        else this.agent.followUp(message);
        display().push(promptText);
        this['_emitQueueUpdate']();
      }
      throw error;
    }
  };
  function project(listener: Listener): Listener {
    let streamingAssistant = false;
    return event => {
      // Uninstalling the adapter stops new admissions. An already accepted
      // turn still carries its identity for every subscriber until delivery.
      if ((event.type === 'message_start' || event.type === 'message_end') && event.message?.role === 'user') {
        const identity = identities.get(event.message);
        if (identity) return listener({ piNRequestId: identity.requestId, ...event } as unknown as typeof event);
      }
      if (!queueEnabled) {
        streamingAssistant = false;
        return listener(event);
      }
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
        const reasoningDrop = streamingAssistant && hasNewReasoningDrop(session, m);
        streamingAssistant = false;
        const model = session.modelRuntime.getPhysicalModel(m.provider, m.responseModel ?? m.model);
        const ttl = model && getPromptCacheTtlMs(model, undefined);
        const read = model?.cost?.cacheRead;
        if (ttl || read || reasoningDrop) return listener({ ...event, message: { ...m,
          ...(reasoningDrop ? { piNReasoningDrop: true } : {}),
          ...(ttl ? { piNCacheTtlMs: ttl } : {}), ...(read ? { piNCacheReadPerMillion: read } : {}),
        } } as typeof event);
      }
      return listener(event);
    };
  }
  return {
    prompt: dispatch, steer: wrap(steer), followUp: wrap(followUp), project,
    identity: (message: object) => identities.get(message),
    deferred: (options?: PromptOptions) => !!options && deferredInputs.has(options),
    clear: () => clearUnreadQueue(session.agent, () => clearQueue.call(session), identities),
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
  // The RPC host handles new/switch/fork on AgentSessionRuntime. Let Pi
  // cancel those actions at its public boundary, including on /reload.
  const guardName = 'pi-n-command-session';
  let live = false;
  const cancel = () => live ? undefined : { cancel: true };
  const restore: (() => void)[] = [];
  const release = () => { for (const reset of restore.splice(0)) reset(); };
  const guard: InlineExtension = { name: guardName, hidden: true, factory(pi) {
    pi.on('session_before_switch', cancel);
    pi.on('session_before_fork', cancel);
    pi.on('session_before_tree', cancel);
    pi.on('session_before_compact', cancel);
  } };
  function bind(session: AgentSession) {
    // File extensions can receive session_start before inline extensions.
    // Identify the command host before dispatch, even if another SDK session
    // is created in the same async scope. A reload retains the same session.
    if (live || restore.length) return;
    if (!session.resourceLoader.getExtensions().extensions.some(ext => ext.path === `<inline:${guardName}>`)) return;
    const blocked = () => { throw new Error('This operation requires an active conversation.'); };
    function replace<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
      const own = Object.getOwnPropertyDescriptor(target, key);
      target[key] = value;
      restore.push(() => {
        if (target[key] !== value) return;
        if (own) Object.defineProperty(target, key, own);
        else Reflect.deleteProperty(target, key);
      });
    }
    // complete and completeSimple delegate to the corresponding stream.
    for (const key of ['stream', 'streamSimple', 'classify', 'generateImages'] as const) {
      replace(session.modelRuntime, key, blocked);
    }
    const send = session.sendCustomMessage;
    replace(session, 'sendCustomMessage', async function (message, options) {
      if (options?.triggerTurn && options.deliverAs !== 'nextTurn') blocked();
      return send.call(session, message, options);
    });
    const prompt = session.prompt;
    replace(session, 'prompt', async function (this: AgentSession, text, promptOptions) {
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
        release();
        live = true;
        promptOptions.preflightResult?.('handled');
        return;
      }
      // Pi only dispatches slash commands with expansion enabled and a literal
      // space separator. A slash-shaped sendUserMessage is otherwise a prompt.
      const name = text.startsWith('/') && promptOptions?.expandPromptTemplates !== false ? text.slice(1).split(' ', 1)[0] : undefined;
      if (!name || !this.extensionRunner.getCommand(name)) throw new Error('Only registered extension commands can run without a conversation.');
      return prompt.call(this, text, promptOptions);
    });
  }
  try {
    await commandBinding.run(bind, () => runPiCli(args, {
      ...options, extensionFactories: [guard, ...(options.extensionFactories ?? [])],
    }));
  } finally { release(); }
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

// Let Pi resolve all managed packages. A missing user package must not
// start a global npm/pnpm probe or load a different installation.
DefaultPackageManager.prototype['getLegacyGlobalNpmInstallPath'] = () => undefined;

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

export async function runPiCli(args: string[], options: MainOptions = {}) {
  const input = resolvePiCliInput(args);
  // Explicitly untrusted project settings cannot configure this session.
  // Startup migrations still inspect commands regardless of trust.
  assertCurrentPiDirectories(process.cwd(), input.agentDir ?? resolveAgentDir(),
    parsePiArgs(input.args).projectTrustOverride !== false);
  const [{ setupCli }, { main }] = await preparePiCli();
  setupCli();
  // Use the same model overlay and context windows as the Provider/Auth host.
  const create = ModelRuntime.create;
  const restoreQueueIdentity = installQueueIdentity();
  ModelRuntime.create = createPiNModelRuntime;
  try {
    await main(args, { ...options, extensionFactories: [executionRetryPolicy, ...(options.extensionFactories ?? [])] });
  } finally {
    ModelRuntime.create = create;
    restoreQueueIdentity();
  }
}
