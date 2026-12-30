// The timeout plugin supplies foreground policy and commands. Pi runs the
// shell; only the session can admit a Bash or Code Mode wait for handoff.
import { join } from 'node:path';
import { bundled } from './extension-manifest.mjs';
import {
  extensionLoaderModules, writeRawStdout, type createBashToolDefinition, type BashToolOptions, type ExtensionAPI,
  type ExtensionContext, type ToolDefinition,
} from './pi-compat.ts';
import { canAdaptBash, piBashOptions, registerWorkspaceAdapters, scriptToolOwner } from './tool-registry.ts';
import { mountSessionJobs, backgroundCommand, type SessionJobBridge } from './session-jobs.ts';
import { inScript } from './tool-scope.ts';
import { bashExecution, runBash, type BashDetails } from './bash-jobs.ts';
import type { SteerLog } from './bash-capture.ts';
import { createSessionTimeout } from './bash-timeout-session.ts';

// Keep the plugin boundary explicit: declaration emit must not reference
// the TypeBox installation nested inside the pinned Pi checkout.
interface TimeoutModules {
  timeout: typeof import('../node_modules/pi-simple-timeout/lib/bash-timeout.ts');
  output: typeof import('../node_modules/pi-simple-timeout/lib/bash-output.ts');
  config: typeof import('../node_modules/pi-simple-timeout/lib/config.ts');
  commands: typeof import('../node_modules/pi-simple-timeout/lib/timeout-command.ts');
  backgroundOutputSchema: typeof import('../node_modules/pi-simple-timeout/lib/background.ts').backgroundOutputSchema;
  Type: typeof import('typebox').Type;
}
type BashSettings = { cwd: string; baseOptions: BashToolOptions; getDefaultTimeoutSeconds(): number | null };
type TimeoutTool = ToolDefinition<ReturnType<TimeoutModules['timeout']['createBashTimeoutSchema']>, BashDetails | undefined>;

export type BashTimeoutPolicy = (workspace?: BashToolOptions, view?: (text: string) => string) => TimeoutTool;

export interface BashTimeoutBridge extends SessionJobBridge {
  hasBashHost(): boolean;
  setBashHost(host: (policy?: BashTimeoutPolicy) => void): void;
  getPolicy(): BashTimeoutPolicy | undefined;
  setPolicy(policy?: BashTimeoutPolicy): void;
}

export function createBashTimeoutBridge(role = 'node'): BashTimeoutBridge {
  let host: ((policy?: BashTimeoutPolicy) => void) | undefined;
  let currentPolicy: BashTimeoutPolicy | undefined;
  return {
    allowBackground: role === 'planner' || role === 'direct' || role === 'node',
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

// The plugin offers its Bash background switch in both /bg and the /timeout menu.
function timeoutCommands(pi: ExtensionAPI, allowBackground: boolean, inCodeMode: () => boolean,
  config: TimeoutModules['config']): ExtensionAPI['registerCommand'] {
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

async function timeoutLoader() {
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  const loader = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true });
  return { loader, Type: (VIRTUAL_MODULES.typebox as typeof import('typebox')).Type };
}

// Only the stateless formatter is shared. A text-producing tool can use Bash's
// preview policy without activating the shell, timeout commands or job registry.
let formatter: TimeoutModules['output'] | undefined;
function loadOutput(loader: Awaited<ReturnType<typeof timeoutLoader>>['loader']) {
  return formatter ??= loader(join(bundled.timeout.directory, 'lib/bash-output.ts')) as TimeoutModules['output'];
}

export async function bashOutputFormat(): Promise<TimeoutModules['output']> {
  return formatter ?? loadOutput((await timeoutLoader()).loader);
}

export async function timeoutModules(): Promise<TimeoutModules> {
  const { loader, Type } = await timeoutLoader();
  const bashTimeoutPath = join(bundled.timeout.directory, 'lib/bash-timeout.ts');
  const configPath = join(bundled.timeout.directory, 'lib/config.ts');
  const commandPath = join(bundled.timeout.directory, 'lib/timeout-command.ts');
  return {
    output: loadOutput(loader),
    timeout: loader(bashTimeoutPath),
    backgroundOutputSchema: loader(join(bundled.timeout.directory, 'lib/background.ts')).backgroundOutputSchema,
    config: loader(configPath),
    commands: loader(commandPath),
    Type,
  };
}

export async function loadBundledSimpleTimeout(bridge: BashTimeoutBridge) {
  const { output, timeout: { createDefaultTimeoutBashToolDefinition, prefixDefaultTimeoutMessage },
    config, commands, Type, backgroundOutputSchema } = await timeoutModules();
  const { runForeground, BASH_MAX_BYTES } = output;
  // A steered command can still transfer its wait if the log reservation fails.
  const receipt = Type.Object({ ...backgroundOutputSchema.properties, full_output_path: Type.Optional(Type.String()) });

  function renderBash(tool: Pick<ReturnType<typeof createBashToolDefinition>, 'renderResult'>): TimeoutTool['renderResult'] {
    const render = tool.renderResult;
    if (!render) return;
    return ({ details, ...result }, options, theme, context) => {
      if (details?.jobId) return render({ content: [], details: undefined }, options, theme, context);
      return render({ ...result, details }, options, theme, context);
    };
  }

  // Use the plugin's declaration, not its standalone job registry. The
  // session owns RPC handoff, filtering and the shared /bg command.
  function managedBash({ cwd, baseOptions, getDefaultTimeoutSeconds }: BashSettings, codeMode: boolean,
    registry: SessionJobBridge['jobs'], scriptsActive: () => boolean, view?: (text: string) => string): TimeoutTool {
    const bash = bashExecution(cwd, baseOptions, BASH_MAX_BYTES);
    const { native } = bash;
    const jobs = codeMode ? undefined : registry;
    const declaration = createDefaultTimeoutBashToolDefinition({
      cwd, baseOptions, getDefaultTimeoutSeconds, createBaseDefinition: () => native, backgroundEnabled: !!jobs,
    });
    return {
      ...native, defaultActive: false,
      description: codeMode ? native.description : declaration.description,
      parameters: declaration.parameters,
      outputSchema: jobs && native.outputSchema ? Type.Union([native.outputSchema, receipt]) : native.outputSchema,
      renderResult: renderBash(native),
      async execute(toolCallId, params, signal, update, ctx) {
        // A detached script can outlive the loadout that started it.
        const script = codeMode || inScript(ctx?.modelRegistry);
        const { command, timeout } = params;
        const background = 'background' in params && params.background === true;
        if (background) {
          // A retained definition can outlive a change in the active tools.
          if (!jobs || script || scriptsActive()) throw new Error('Background bash jobs are disabled for this session.');
          if (timeout !== undefined && !config.isValidTimeoutSeconds(timeout)) throw new Error('Invalid timeout');
        }
        const owner = script ? undefined : jobs?.admit(ctx, 'bash', toolCallId, background);
        if (background && owner?.kind === 'inline') {
          if (owner.foreign) throw new Error('Background Bash requires the owning RPC session.');
          throw new Error('Background Bash requires a pending model call.');
        }

        // An explicit background request never inherits the foreground timer.
        const seconds = !background && timeout === undefined ? getDefaultTimeoutSeconds() : null;
        const input = { command, timeout: seconds ?? timeout };
        const run = async (jobSignal: AbortSignal | undefined, onUpdate: Parameters<typeof native.execute>[3],
          capture?: SteerLog, onExit?: () => void) => {
          try {
            if (script) return await native.execute(toolCallId, input, jobSignal, onUpdate, ctx);
            return await runForeground(progress => bash.foreground(toolCallId, input, jobSignal, progress, ctx, capture, onExit), onUpdate);
          } catch (error) {
            if (seconds !== null && error instanceof Error) {
              const message = prefixDefaultTimeoutMessage(error.message);
              if (message !== error.message) throw new Error(message, { cause: error });
            }
            throw error;
          }
        };
        return owner?.kind === 'job' ? runBash(owner.foreground, {
          toolCallId, command, timeout, background, signal, view, handoff: owner.handoff, update, execute: run, format: output,
        }) : run(signal, update);
      },
    };
  }

  return (pi: ExtensionAPI) => {
    const timeout = createSessionTimeout(pi, config);
    const jobs = mountSessionJobs(pi, bridge, writeRawStdout);
    let syncBash: ((codeMode?: boolean) => void) | undefined;
    const controller = {
      ...timeout,
      setTimeoutSeconds(seconds: number | null) {
        const saved = timeout.setTimeoutSeconds(seconds);
        syncBash?.();
        return saved;
      },
      getBackgroundDefault: () => config.readTimeoutSettings().backgroundEnabled,
      setBackgroundDefault: (enabled: boolean) => config.writeTimeoutSettings({ ...config.readTimeoutSettings(), backgroundEnabled: enabled }),
    };
    let backgroundEnabled = bridge.allowBackground && controller.getBackgroundDefault();
    // A command may change activation or replace the script tool between
    // prompts. Menus and completions must not consult the last Bash schema.
    let registry: ExtensionContext['modelRegistry'] | undefined;
    const scriptsActive = () => !!registry && scriptToolOwner(registry) === 'workspace' &&
      pi.getActiveTools().includes('codemode');

    function register(ctx: ExtensionContext, baseOptions: BashToolOptions, active: boolean) {
      const { cwd, modelRegistry } = ctx;
      let codeMode = active;
      let declaredSeconds: number | null | undefined;
      // Both /timeout and an idle worker can change the session default.
      syncBash = (enabled = codeMode) => {
        const seconds = timeout.currentSeconds();
        if (enabled === codeMode && seconds === declaredSeconds) return;
        if (!canAdaptBash(pi, modelRegistry)) return;
        codeMode = enabled;
        declaredSeconds = seconds;
        const policy: BashTimeoutPolicy = (workspace, view) => managedBash({
          cwd, baseOptions: { ...baseOptions, ...workspace }, getDefaultTimeoutSeconds: timeout.currentSeconds,
        }, enabled, backgroundEnabled ? jobs : undefined, scriptsActive, view);
        if (bridge.hasBashHost()) bridge.setPolicy(policy);
        else registerWorkspaceAdapters(pi, policy());
      };
      bridge.setCodeMode = syncBash;
      syncBash();
    }

    pi.on('session_start', (_, ctx) => {
      if (bridge.allowBackground) jobs.bind(ctx);
      const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'custom' &&
        entry.customType === 'pi-timeout:background' && typeof entry.data === 'boolean');
      backgroundEnabled = bridge.allowBackground && (entry?.type === 'custom' ? entry.data === true : controller.getBackgroundDefault());
      if (!entry) pi.appendEntry('pi-timeout:background', backgroundEnabled);
      registry = ctx.modelRegistry;
      register(ctx, piBashOptions(pi), scriptsActive());
    });
    pi.on('before_agent_start', () => syncBash?.(scriptsActive()));
    pi.on('session_shutdown', () => { registry = undefined; syncBash = undefined; });
    const registerCommand = timeoutCommands(pi, bridge.allowBackground, scriptsActive, config);
    commands.registerTimeoutCommand({ ...pi, registerCommand }, controller);
    registerCommand('bg', backgroundCommand(bridge, {
      current: () => scriptsActive() ? undefined : backgroundEnabled,
      next: controller.getBackgroundDefault,
      set: (enabled, ctx) => commands.applyBackground(enabled, controller, ctx),
    }));
  };
}
