// Pi's CLI calls these factories through the host-only module binding.
// A launch owns the exact service objects it creates, including on switches.
import { join } from 'node:path';
import { resolveAgentDir } from './agent-dir.mjs';
import {
  assertCurrentPiDirectories, createAgentSessionFromServices as createSession, createCliSettings,
  getAgentDir, persistDraft, linkPiCli, resolvePiCliInput, type AgentSession, type InlineExtension,
  type MainOptions, type SettingsManager as PiSettings, type createAgentSessionServices as createServices,
} from './pi-compat.ts';
import { createPiNModelRuntime } from './pi-provider-compat.ts';
import { bindHostSession, type HostBinding } from './host-session.ts';
import { executionRetryPolicy } from './retry-policy.ts';
import { decodeMailboxFrame } from './rpc-prompt.ts';

export const ModelRuntime = { create: createPiNModelRuntime };
export const SettingsManager = { create: createCliSettings };

let preparedCli: ReturnType<typeof linkPiCli> | undefined;
export function preparePiCli() {
  return preparedCli ??= linkPiCli(import.meta.url).catch(error => {
    preparedCli = undefined;
    throw error;
  });
}

const serviceOwners = new WeakMap<Awaited<ReturnType<typeof createServices>>, HostBinding>();
export async function createAgentSessionFromServices(options: Parameters<typeof createSession>[0]) {
  const host = serviceOwners.get(options.services);
  if (!host) throw new Error('Missing Pi CLI session owner');
  const created = await createSession(options);
  bindHostSession(created.session, host);
  return created;
}

// Pi chooses the session directory and trust before requesting services.
// Merge only host policy into public SDK options. Pi constructs and reloads
// its own loader, resolves built-in replacements and applies CLI exclusions.
export type CliResourceContext = { cwd: string; settingsManager: PiSettings };
type CliDiscovery = (context: CliResourceContext) => Promise<{ extensions: string[]; skills: string[]; extensionFactories: InlineExtension[] }>;
const launches = new WeakMap<InlineExtension, {
  discover?: CliDiscovery;
  host: HostBinding;
}>();

export async function createAgentSessionServices(options: Parameters<typeof createServices>[0]) {
  const { cwd, agentDir = getAgentDir(), resourceLoaderOptions: loader } = options;
  const owner = loader?.extensionFactories?.find(input => launches.has(input));
  const launch = owner && launches.get(owner);
  if (!launch || !options.settingsManager) throw new Error('Missing Pi CLI service owner');
  const { settingsManager } = options;
  const context = { cwd, settingsManager };
  const { discover } = launch;
  const additions = await discover?.(context);
  // Pi keeps these SDK option arrays for the lifetime of this loader.
  // Explicit command-line resources retain their order on every refresh.
  const explicitExtensions = loader?.additionalExtensionPaths ?? [];
  const explicitSkills = loader?.additionalSkillPaths ?? [];
  const extensions = [...explicitExtensions, ...(additions?.extensions ?? [])];
  const skills = [...explicitSkills, ...(additions?.skills ?? [])];
  async function refreshPaths() {
    if (!discover) return;
    const next = await discover(context);
    extensions.splice(explicitExtensions.length, extensions.length, ...next.extensions);
    skills.splice(explicitSkills.length, skills.length, ...next.skills);
  }

  const reloadOptions = options.resourceLoaderReloadOptions;
  const resolveTrust = reloadOptions?.resolveProjectTrust;
  const [, { createServices }] = await preparePiCli();
  const services = await createServices({
    ...options, settingsManager,
    modelRuntime: options.modelRuntime ?? await createPiNModelRuntime({
      authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), signal: options.modelRuntimeSignal,
    }),
    resourceLoaderOptions: !additions ? loader : {
      ...loader, noExtensions: true, noSkills: true,
      additionalExtensionPaths: extensions, additionalSkillPaths: skills,
      extensionFactories: [...(loader?.extensionFactories ?? []), ...additions.extensionFactories],
    },
    resourceLoaderReloadOptions: !resolveTrust ? reloadOptions : {
      ...reloadOptions,
      async resolveProjectTrust(input) {
        // Pi runs the pre-trust pass without project code. Re-evaluate paths
        // only after Pi has allowed this project and before its final pass.
        const approved = await resolveTrust(input);
        if (approved) {
          settingsManager.setProjectTrusted(true);
          await refreshPaths();
        }
        return approved;
      },
    },
  });
  if (discover) {
    // Decorate the SDK's public ResourceLoader, keeping the native instance,
    // its event bus and all SDK methods intact. Only paths change on reload.
    const source = services.resourceLoader;
    services.resourceLoader = {
      getExtensions: () => source.getExtensions(),
      getSkills: () => source.getSkills(),
      getPrompts: () => source.getPrompts(),
      getThemes: () => source.getThemes(),
      getAgentsFiles: () => source.getAgentsFiles(),
      getSystemPrompt: () => source.getSystemPrompt(),
      getSystemPromptSource: () => source.getSystemPromptSource(),
      getAppendSystemPrompt: () => source.getAppendSystemPrompt(),
      getAppendSystemPromptSources: () => source.getAppendSystemPromptSources(),
      extendResources: paths => source.extendResources(paths),
      async reload(options) {
        await refreshPaths();
        await source.reload(options);
      },
    };
  }
  serviceOwners.set(services, launch.host);
  return services;
}

export async function runPiCli(args: string[], {
  discover, mailbox = false, bindCommands, ...options
}: MainOptions & { discover?: CliDiscovery; mailbox?: boolean; bindCommands?: HostBinding['bindCommands'] } = {}) {
  const input = resolvePiCliInput(args);
  // The CLI migrates global files and command directories before selecting
  // the session. Check project settings only for the selected, trusted cwd.
  assertCurrentPiDirectories(process.cwd(), input.agentDir ?? resolveAgentDir(), false);
  const [{ setupCli }, { main }] = await preparePiCli();
  setupCli();
  const policy = { ...executionRetryPolicy };
  const host: HostBinding = { transport: mailbox ? 'mailbox' : 'rpc', retries: true, bindCommands };
  launches.set(policy, { discover, host });
  try {
    await main(args, { ...options, extensionFactories: [policy, ...(options.extensionFactories ?? [])] });
  } finally {
    launches.delete(policy);
    delete host.transport;
    delete host.bindCommands;
  }
}

// Only the Rust-owned home RPC can promote a draft. The ordinary standalone
// command host never receives this capability.
export async function runPiCommandCli(args: string[], discover: CliDiscovery,
  home?: {
    promote: (binding: unknown, session: AgentSession) => Promise<string>;
    refresh: () => Promise<boolean>;
  }) {
  // The RPC host handles new/switch/fork on AgentSessionRuntime. Let Pi
  // cancel those actions at its public boundary, including on /reload.
  let live = false;
  const cancel = () => live ? undefined : { cancel: true };
  const restore: (() => void)[] = [];
  const release = () => { for (const reset of restore.splice(0)) reset(); };
  const guard: InlineExtension = { name: 'pi-n-command-session', hidden: true, factory(pi) {
    pi.on('session_before_switch', cancel);
    pi.on('session_before_fork', cancel);
    pi.on('session_before_tree', cancel);
    pi.on('session_before_compact', cancel);
  } };
  function bind(session: AgentSession) {
    // A reload retains the same session. Promotion permanently drops the guard.
    if (live || restore.length) return;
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
      const action = home && promptOptions?.source === 'rpc' ? decodeMailboxFrame(text) : undefined;
      if (home && (action?.kind === 'promote' || action?.kind === 'refresh')) {
        const manager = this.sessionManager;
        if (!this.isIdle || manager.isPersisted() || this.messages.some(message => message.role === 'user' || message.role === 'assistant')) {
          throw new Error('Expected an idle draft');
        }
        if (action.kind === 'refresh') {
          if (await home.refresh()) await this.reload();
          promptOptions?.preflightResult?.('handled');
          return;
        }
        const directory = await home.promote(action.binding, this);
        persistDraft(manager, directory);
        release();
        live = true;
        promptOptions?.preflightResult?.('handled');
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
    await runPiCli(args, {
      discover, mailbox: !!home, bindCommands: bind, extensionFactories: [guard],
    });
  } finally { release(); }
}
