// The timeout plugin supplies the executor and configuration. Pi owns Bash
// settings and the session's job registry owns foreground handoff.
import { fileURLToPath } from 'node:url';
import {
  createBashToolDefinition, extensionLoaderModules, writeRawStdout, type BashToolOptions, type ExtensionAPI,
  type ExtensionContext,
} from './pi-compat.ts';
import { canAdaptBash, piBashOptions, registerWorkspaceAdapter, scriptToolOwner } from './tool-registry.ts';
import { SessionJobs, backgroundCommand, claimForeground, type SessionJobBridge } from './session-jobs.ts';
import { inToolPhase } from './tool-result-policy.ts';
import { sessionScript } from './tool-context.ts';
import { createSessionTimeout } from './bash-timeout-session.ts';

type TimeoutModule = typeof import('../node_modules/pi-simple-timeout/lib/bash-timeout.ts');
type TimeoutFactory = TimeoutModule['createDefaultTimeoutBashToolDefinition'];
export type TimeoutTool = ReturnType<TimeoutFactory>;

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
    // A command may change activation or replace the script tool between
    // prompts. Menus and completions must not consult the last Bash schema.
    let boundManager: ExtensionContext['sessionManager'] | undefined;
    const scriptsActive = () => !!boundManager && scriptToolOwner(boundManager) === 'workspace' &&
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
        else registerWorkspaceAdapter(pi, policy());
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
      boundManager = ctx.sessionManager;
      register(ctx, piBashOptions(pi), scriptsActive());
    });
    pi.on('before_agent_start', () => bridge.setCodeMode?.(scriptsActive()));
    pi.on('session_shutdown', async () => {
      boundManager = undefined;
      await jobs.shutdown();
      if (bridge.jobs === jobs) bridge.reset();
    });
    const registerCommand = timeoutCommands(pi, bridge.allowBackground, scriptsActive, config);
    commands.registerTimeoutCommand({ ...pi, registerCommand }, controller);
    registerCommand('bg', backgroundCommand(bridge, {
      current: () => scriptsActive() ? undefined : backgroundEnabled,
      next: controller.getBackgroundDefault,
      set: (enabled, ctx) => commands.applyBackground(enabled, controller, ctx),
    }));
  };
}
