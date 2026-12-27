// Pi's CLI calls these factories through the host-only module binding.
// A launch owns the exact service objects it creates, including on switches.
import { join } from 'node:path';
import { resolveAgentDir } from './agent-dir.mjs';
import {
  createAgentSessionFromServices as createSession, getAgentDir, SettingsManager as PiSettings, type AgentSession, type InlineExtension,
  type MainOptions, type AgentSessionServices, type CreateAgentSessionServicesOptions,
  type CreateAgentSessionFromServicesOptions,
} from './pi-compat.ts';
import { assertCurrentPiDirectories, createCliSettings, linkPiCli, resolvePiCliInput } from './pi-cli-compat.ts';
import { claimDraft, getHostSessionManager } from './pi-history-compat.ts';
import { createPiNModelRuntime, createProviderRuntime } from './pi-provider-compat.ts';
import { withCodemodeFreeform } from './codemode-freeform.ts';
import { bindHostSession, type HostBinding } from './host-session.ts';
import type { CliDiscovery } from './global-extensions.ts';
import { executionRetryPolicy } from './retry-policy.ts';
import { decodeMailboxFrame } from './rpc-prompt.ts';
import { overrideMethods } from './contracts/instance-methods.ts';

// Bare CLI factories are for auth and package commands. Only a session's
// services need execution policies and the request-time cache setting.
export const ModelRuntime = { create: createProviderRuntime };
export const SettingsManager = { create: createCliSettings, inMemory: PiSettings.inMemory };

let preparedCli: ReturnType<typeof linkPiCli> | undefined;
export function preparePiCli() {
  return preparedCli ??= linkPiCli(import.meta.url).catch(error => {
    preparedCli = undefined;
    throw error;
  });
}

type CliOwner = HostBinding & { draftDirectory?: string };
const serviceOwners = new WeakMap<AgentSessionServices, CliOwner>();
export async function createAgentSessionFromServices(options: CreateAgentSessionFromServicesOptions) {
  const host = serviceOwners.get(options.services);
  if (!host) throw new Error('Missing Pi CLI session owner');
  if (host.draftDirectory) {
    // --no-session keeps the CLI from looking up or resuming a transcript.
    // Supply the final manager before Pi creates the first AgentSession.
    const initial = options.sessionManager;
    if (initial.isPersisted() || initial.getEntryCount() || options.sessionStartEvent) {
      throw new Error('Expected a fresh home session');
    }
    const SessionManager = await getHostSessionManager();
    const sessionManager = SessionManager.create(initial.getCwd(), host.draftDirectory, { id: initial.getSessionId() });
    delete host.draftDirectory;
    options = { ...options, sessionManager };
  }
  const created = await createSession(options);
  bindHostSession(created.session, host);
  return created;
}

// Pi chooses the session directory and trust before requesting services.
// Merge only host policy into public SDK options. Pi constructs and reloads
// its own loader, resolves built-in replacements and applies CLI exclusions.
const launches = new WeakMap<InlineExtension, {
  discover?: CliDiscovery;
  host: CliOwner;
}>();

export async function createAgentSessionServices(options: CreateAgentSessionServicesOptions): Promise<AgentSessionServices> {
  const { cwd, agentDir = getAgentDir(), resourceLoaderOptions: loader } = options;
  const owner = loader?.extensionFactories?.find(input => launches.has(input));
  const launch = owner && launches.get(owner);
  if (!launch || !options.settingsManager) throw new Error('Missing Pi CLI service owner');
  const { settingsManager } = options;
  const context = { cwd, settingsManager };
  const additions = await launch.discover?.(context);
  // Pi keeps these SDK option arrays for the lifetime of this loader.
  // Explicit command-line resources retain their order on every refresh.
  const requested = loader?.additionalExtensionPaths ?? [];
  const explicitExtensions = additions?.filterExplicit(requested) ?? requested;
  const explicitSkills = loader?.additionalSkillPaths ?? [];
  const extensions = [...explicitExtensions, ...(additions?.extensions ?? [])];
  const skills = [...explicitSkills, ...(additions?.skills ?? [])];
  async function refreshPaths() {
    if (!additions) return;
    const next = await additions.refreshPaths(context);
    extensions.splice(explicitExtensions.length, extensions.length, ...next.extensions);
    skills.splice(explicitSkills.length, skills.length, ...next.skills);
  }

  const reloadOptions = options.resourceLoaderReloadOptions;
  const resolveTrust = reloadOptions?.resolveProjectTrust;
  const [, { createServices }] = await preparePiCli();
  const modelRuntime = options.modelRuntime ?? await createPiNModelRuntime({
    authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), signal: options.modelRuntimeSignal,
  }, withCodemodeFreeform);
  const services = await createServices({
    ...options, settingsManager, modelRuntime,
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
  }).catch(async error => {
    // On success Pi owns session replacement. A failed construction hands
    // off nothing, and an injected runtime still belongs to its caller.
    if (!options.modelRuntime) await modelRuntime.dispose();
    throw error;
  });
  if (additions) {
    // Keep the loader and its full public API. Only the host-created
    // instance needs a fresh list of paths before Pi performs a reload.
    const source = services.resourceLoader;
    const reload = source.reload.bind(source);
    source.reload = async options => {
      await refreshPaths();
      return reload(options);
    };
  }
  serviceOwners.set(services, launch.host);
  return services;
}

export async function runPiCli(args: string[], {
  discover, transport = 'rpc', bindCommands, draftDirectory, ...options
}: MainOptions & Pick<CliOwner, 'transport' | 'bindCommands' | 'draftDirectory'> & { discover?: CliDiscovery } = {}) {
  const input = resolvePiCliInput(args);
  // The CLI migrates global files and command directories before selecting
  // the session. Check project settings only for the selected, trusted cwd.
  assertCurrentPiDirectories(process.cwd(), input.agentDir ?? resolveAgentDir(), false);
  const [{ setupCli }, { main }] = await preparePiCli();
  setupCli();
  const policy = { ...executionRetryPolicy };
  const host: CliOwner = { transport, retries: true, bindCommands, draftDirectory };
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
    directory: string;
    promote: (binding: unknown, session: AgentSession) => Promise<void>;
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
    const manager = session.sessionManager;
    if (home) {
      if (!manager.isPersisted() || manager.getSessionDir() !== home.directory) throw new Error('Unexpected draft storage');
      // Pi holds setup entries in memory until a user or assistant message.
      // Keep the draft's public view fileless and block that first write.
      // Extensions can keep bound methods across the first send. Those
      // references must observe promotion just like fresh lookups do.
      const append = manager.appendMessage.bind(manager);
      const file = manager.getSessionFile.bind(manager);
      const directory = manager.getSessionDir.bind(manager);
      restore.push(overrideMethods(manager, {
        appendMessage(message) {
          if (!live && (message.role === 'user' || message.role === 'assistant')) return blocked();
          return append(message);
        },
        getSessionFile: () => live ? file() : undefined,
        getSessionDir: () => live ? directory() : '',
      }));
    }
    // complete and completeSimple delegate to the corresponding stream.
    restore.push(overrideMethods(session.modelRuntime, {
      stream: blocked, streamSimple: blocked, classify: blocked, generateImages: blocked,
    }));
    const { sendCustomMessage, prompt } = session;
    restore.push(overrideMethods(session, {
      async sendCustomMessage(message, options) {
        if (options?.triggerTurn && options.deliverAs !== 'nextTurn') blocked();
        return sendCustomMessage.call(session, message, options);
      },
      async prompt(this: AgentSession, text, promptOptions) {
        const action = home && promptOptions?.source === 'rpc' ? decodeMailboxFrame(text) : undefined;
        if (home && (action?.kind === 'promote' || action?.kind === 'refresh')) {
          if (!this.isIdle || this.sessionManager !== manager ||
              this.messages.some(message => message.role === 'user' || message.role === 'assistant')) {
            throw new Error('Expected an idle draft');
          }
          if (action.kind === 'refresh') {
            if (await home.refresh()) await this.reload();
            promptOptions?.preflightResult?.('handled');
            return;
          }
          await home.promote(action.binding, this);
          claimDraft(manager);
          live = true;
          release();
          promptOptions?.preflightResult?.('handled');
          return;
        }
        // Pi only dispatches slash commands with expansion enabled and a literal
        // space separator. A slash-shaped sendUserMessage is otherwise a prompt.
        const name = text.startsWith('/') && promptOptions?.expandPromptTemplates !== false ? text.slice(1).split(' ', 1)[0] : undefined;
        if (!name || !this.extensionRunner.getCommand(name)) throw new Error('Only registered extension commands can run without a conversation.');
        return prompt.call(this, text, promptOptions);
      },
    }));
  }
  try {
    await runPiCli(args, {
      discover, transport: home ? 'mailbox' : 'rpc', draftDirectory: home?.directory, bindCommands: bind, extensionFactories: [guard],
    });
  } finally { release(); }
}
