// Pi's CLI calls these factories through the host-only module binding.
// A launch owns the exact service objects it creates, including on switches.
import { join } from 'node:path';
import { sessionOpening, isExtensionCommand } from './command-opening.ts';
import { resolveAgentDir } from './agent-dir.mjs';
import {
  createAgentSessionFromServices as createSession, getAgentDir, prepareSelectedTransport, SettingsManager as PiSettings,
  type AgentSession, type InlineExtension,
  type MainOptions, type AgentSessionServices, type CreateAgentSessionServicesOptions,
  type CreateAgentSessionFromServicesOptions,
} from './pi-compat.ts';
import { assertCurrentPiDirectories, createCliSettings, linkPiCli, resolvePiCliInput } from './pi-cli-compat.ts';
import { claimDraft, getHostSessionManager, retireSessionWriter } from './pi-history-compat.ts';
import { createPiNModelRuntime, createProviderRuntime } from './pi-provider-compat.ts';
import { withCodemodeFreeform } from './codemode-freeform.ts';
import { CodexBranchAffinity } from './codex-branch-affinity.ts';
import { bindHostSession, type HostBinding } from './host-session.ts';
import { applyBundledFlagDefaults, type CliDiscovery } from './global-extensions.ts';
import { executionRetryPolicy } from './retry-policy.ts';
import { decodeMailboxFrame, isHomeControl } from './rpc-prompt.ts';
import { editorRequest, editorSubmitted, tuiRequest } from './session-editor.ts';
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
const serviceOwners = new WeakMap<AgentSessionServices, { host: CliOwner; affinity: CodexBranchAffinity }>();
export async function createAgentSessionFromServices(options: CreateAgentSessionFromServicesOptions) {
  const owner = serviceOwners.get(options.services);
  if (!owner) throw new Error('Missing Pi CLI session owner');
  const { host, affinity } = owner;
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
  affinity.bind(created.session.sessionManager.getHeader());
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
  const affinity = new CodexBranchAffinity();
  const modelRuntime = options.modelRuntime ?? await createPiNModelRuntime({
    authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), signal: options.modelRuntimeSignal,
  }, send => withCodemodeFreeform(affinity.wrap(send)));
  const services = await createServices({
    ...options, settingsManager, modelRuntime,
    resourceLoaderOptions: !additions ? loader : {
      ...loader, noExtensions: true, noSkills: true,
      additionalExtensionPaths: extensions, additionalSkillPaths: skills,
      extensionFactories: [...(loader?.extensionFactories ?? []), ...additions.extensionFactories],
      extensionsOverride(base) {
        applyBundledFlagDefaults(base);
        return loader?.extensionsOverride?.(base) ?? base;
      },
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
  serviceOwners.set(services, { host: launch.host, affinity });
  return services;
}

export async function runPiCli(args: string[], {
  discover, transport = 'rpc', bindCommands, draftDirectory, initiallyParked, ...options
}: MainOptions & Pick<CliOwner, 'transport' | 'bindCommands' | 'draftDirectory' | 'initiallyParked'> & { discover?: CliDiscovery } = {}) {
  const input = resolvePiCliInput(args);
  // The CLI migrates global files and command directories before selecting
  // the session. Check project settings only for the selected, trusted cwd.
  assertCurrentPiDirectories(process.cwd(), input.agentDir ?? resolveAgentDir(), false);
  const [{ setupCli }, { main }] = await preparePiCli();
  setupCli();
  const policy = { ...executionRetryPolicy };
  const host: CliOwner = { transport, retries: true, bindCommands, draftDirectory, initiallyParked,
    retireWriter: transport === 'mailbox' ? retireSessionWriter : undefined };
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
  let detachInputs: (() => void) | undefined;
  const guard: InlineExtension = { name: 'pi-n-command-session', hidden: true, factory(pi) {
    if (home) {
      // A claimed bootstrap skips idle preloading. Import only the selected
      // transport while the composer is open, never await it on get_state.
      pi.on('session_start', (_, ctx) => { if (!live) prepareSelectedTransport(ctx.model?.api); });
      pi.on('model_select', ({ model }) => { if (!live) prepareSelectedTransport(model.api); });
    }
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
    // Home extensions may use the configured provider directly, just as
    // in Pi. Auxiliary requests do not create a conversation turn.
    const opening = home && sessionOpening(session);
    if (!home) restore.push(overrideMethods(session.modelRuntime, {
      stream: blocked, streamSimple: blocked, classify: blocked, generateImages: blocked,
    }));
    const { sendCustomMessage, prompt } = session;
    const restoreInputs = overrideMethods(session, {
      async sendCustomMessage(message, options) {
        if (live && opening?.native) return sendCustomMessage.call(session, message, options);
        if (options?.triggerTurn && options.deliverAs !== 'nextTurn') {
          if (!opening) return blocked();
          return opening.input(() => sendCustomMessage.call(session, message, options));
        }
        return sendCustomMessage.call(session, message, options);
      },
      async prompt(this: AgentSession, text, promptOptions) {
        const action = promptOptions?.source === 'rpc' && process.env.PI_N_EXECUTION_CONTRACT
          ? decodeMailboxFrame(text) : undefined;
        if (action?.kind === 'editor' || action?.kind === 'tui') {
          if (action.kind === 'tui') tuiRequest(session, action.request);
          else editorRequest(session, action.id, action.request);
          promptOptions?.preflightResult?.('handled');
          return;
        }
        if (live && opening?.native) return prompt.call(this, text, promptOptions);
        if (home && opening && isHomeControl(action)) {
          if (live || !promptOptions?.preflightResult || promptOptions.streamingBehavior || promptOptions.images?.length ||
              !this.isIdle || this.sessionManager !== manager ||
              this.messages.some(message => message.role === 'user' || message.role === 'assistant')) {
            throw new Error('Expected an idle Home session');
          }
          switch (action.kind) {
            case 'refresh':
              await opening.refresh(async () => { if (await home.refresh()) await this.reload(); });
              break;
            case 'reserveInput':
              opening.reserve(action.reservationId, action.opening);
              break;
            case 'rollbackInput':
              opening.rollback(action.reservationId);
              break;
            case 'promoteInput':
              opening.seal(action.reservationId);
              try {
                await home.promote(action.binding, this);
                claimDraft(manager);
                live = true;
                release();
              } catch (error) {
                // Binding can already have changed the process environment.
                // A failed promotion is terminal, never a reversible claim.
                opening.cancel(true);
                throw error;
              }
              break;
          }
          promptOptions.preflightResult('handled');
          return;
        }
        if (live && opening && promptOptions?.source === 'rpc') {
          // Promotion grants writer access, not the right to run another
          // input. Keep the gate across the gap up to real Pi preflight.
          if (promptOptions.streamingBehavior && (action?.kind === 'queue' ||
              (action?.kind === 'plannerRework' && action.requestId !== null))) {
            return opening.input(() => prompt.call(this, text, promptOptions));
          }
          const report = promptOptions.preflightResult;
          if (!report) throw new Error('Expected a Pi input receipt');
          const options: typeof promptOptions = { ...promptOptions, preflightResult(disposition) {
            restoreInputs();
            detachInputs = undefined;
            report(disposition);
          } };
          if (action?.kind === 'residentOpening' && action.accept && !options.images?.length) {
            return opening.resume(options, { kind: 'prepared', turnId: action.turnId ?? undefined });
          }
          if (action && action.kind !== 'nodeTurn' && action.kind !== 'text' &&
              !(action.kind === 'plannerRework' && action.requestId === null)) {
            throw new Error('Expected the admitted Pi input');
          }
          return opening.resume(options, { kind: 'prompt', submit: input => prompt.call(this, text, input) });
        }
        const registered = isExtensionCommand(this, text, promptOptions);
        if (opening && promptOptions?.source === 'extension' && !registered) {
          return opening.input(() => prompt.call(session, text, promptOptions));
        }
        if (!registered) throw new Error('Only registered extension commands can run without a conversation.');
        if (promptOptions?.source === 'rpc') editorSubmitted(session);
        const invoke = () => prompt.call(this, text, promptOptions);
        return opening ? opening.command(invoke) : invoke();
      },
    });
    // The input gate outlives the file guard during promotion, but not the CLI.
    detachInputs = () => {
      opening?.cancel();
      restoreInputs();
    };
  }
  try {
    await runPiCli(args, {
      discover, transport: home ? 'mailbox' : 'rpc', draftDirectory: home?.directory, bindCommands: bind, extensionFactories: [guard],
    });
  } finally {
    detachInputs?.();
    release();
  }
}
