// Only a host-created session enters this composition point. Its queues,
// tool loops, retries and subscribers share the lifetime of the same session.
import { openingAdmission } from './execution-host.ts';
import { contentText, getPromptCacheTtlMs, writeRawStdout, type AgentSession, type AssistantMessage } from './pi-compat.ts';
import { bindPiQueue, interceptLoadout, piNestedTools } from './pi-session-compat.ts';
import { reasoningDrop } from './contracts/reasoning-notice.ts';
import { createSessionOwner } from './session-owner.ts';
import { createSessionStartup } from './session-startup.ts';
import { bindStartupUi } from './session-startup-ui.ts';
import { bindEditor, closeEditor } from './session-editor.ts';
import { bindTransport } from './session-transport.ts';
import { createExecutionRetries } from './retry-policy.ts';
import { overrideMethods } from './contracts/instance-methods.ts';
import { bindSessionQueue, type Transport } from './session-queue.ts';
import { SessionJobs } from './session-jobs.ts';
import { bindToolExecution, boundToolExecution, runToolExecution, toolExecution } from './tool-execution.ts';

// A launch owns exactly the sessions made from its service objects. Their
// transport can close while previously admitted prompts are still draining.
export type HostBinding = {
  transport?: Transport;
  initiallyParked?: boolean;
  retries?: boolean;
  bindCommands?: (session: AgentSession) => void;
  retireWriter?: (manager: AgentSession['sessionManager']) => void;
};
const scopedSessions = new WeakSet<AgentSession>();

// A settlement hint can veto eviction, never authorize it. Extensions
// can start servers later, including from a parked command or timer.
function sourceHost() {
  return process.env.PI_N_EXECUTION_KIND === 'source' &&
    (process.env.PI_N_MODE === 'planner' || process.env.PI_N_AGENT_KIND === 'node' || process.env.PI_N_AGENT_KIND === 'serial');
}

function canEvictAgent() {
  if (!sourceHost()) return false;
  try {
    return !process.getActiveResourcesInfo().some(name =>
      /^(?:TCPServerWrap|PipeServerWrap|UDPWrap|FSEventWrap|StatWatcher)$/.test(name));
  } catch { return false; }
}

// Keep the synchronous inspection local: no DNS lookups, environment
// snapshot or change to the extension's own diagnostic settings.
function serviceInventory() {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const { excludeEnv, excludeNetwork } = report;
  try {
    report.excludeEnv = report.excludeNetwork = true;
    return report.getReport() as {
      libuv: { type: string; is_active: boolean; is_referenced?: boolean;
        localEndpoint?: unknown; remoteEndpoint?: unknown }[];
      workers: unknown[];
    };
  } finally {
    report.excludeNetwork = excludeNetwork;
    report.excludeEnv = excludeEnv;
  }
}

// The lightweight settlement hint omits unref'ed listeners. At an actual
// eviction or retired-parent probe, inspect libuv and workers as well.
// Neither the report nor any environment or handle metadata leaves Pi.
function confirmNoServices() {
  if (!canEvictAgent()) return false;
  try {
    const { libuv, workers } = serviceInventory();
    if (!Array.isArray(libuv) || !libuv.some(h => h.type === 'loop') ||
        !Array.isArray(workers) || workers.length) return false;
    for (const handle of libuv) {
      if (typeof handle.is_active !== 'boolean') return false;
      if (!handle.is_active) continue;
      if (handle.type === 'pipe' && handle.localEndpoint === null) continue; // RPC stdio
      // An unreferenced HTTP pool connection has a peer. A listening
      // handle never does, even if the extension called server.unref().
      if (handle.type === 'tcp' && handle.remoteEndpoint && handle.is_referenced === false) continue;
      if (!['async', 'timer', 'check', 'idle', 'prepare', 'signal', 'loop'].includes(handle.type)) return false;
    }
    return true;
  } catch { return false; }
}

// Only for a fenced source writer with no descendants. Never close
// stdin or force exit: referenced timers, jobs and I/O still keep Node alive.
function releaseRetired() {
  if (!confirmNoServices()) return false;
  try {
    const input = process.stdin;
    if (!('unref' in input) || typeof input.unref !== 'function') return false;
    input.unref();
    return true;
  } catch { return false; }
}

// Install before the CLI can subscribe or start extensions. A separate session
// created by an extension never enters this factory, even in the same process.
export function bindHostSession(session: AgentSession, host: HostBinding = {}) {
  if (scopedSessions.has(session)) return;
  const { bindExtensions, reload, subscribe, dispose } = session;
  const startup = createSessionStartup();
  const retries = createExecutionRetries(session.settingsManager);
  const jobs = SessionJobs.forSession(session, () => boundToolExecution(session));
  const queue = bindSessionQueue(session, { bindPiQueue, contentText }, {
    admission: startup.admission,
    initiallyParked: host.initiallyParked,
    residentRole: process.env.PI_N_MODE === 'planner' || process.env.PI_N_AGENT_KIND === 'node'
      ? 'attempt' : process.env.PI_N_AGENT_KIND === 'serial' ? 'direct' : undefined,
    canEvictAgent: confirmNoServices,
    releaseRetired,
    retireWriter() {
      if (!host.retireWriter || !sourceHost()) throw new Error('Expected a source host');
      // Revoke both durable writes and future model admissions synchronously
      // before the receipt. Do not dispose the extension's running services.
      host.retireWriter(session.sessionManager);
      startup.dispose();
    },
    opening: openingAdmission(process.env.PI_N_MODE, process.env.PI_N_NODE_EXECUTION_ID,
      process.env.PI_N_CONTINUE_INTERRUPTED === 'true'),
    transport: () => host.transport,
    run: work => runToolExecution(session, work),
    isRpc: () => !!toolExecution(session),
    steered: jobs.steered,
  });
  const owner = createSessionOwner(session, {
    setRpcMode: queue.setRpcMode, releaseRetries: retries.release, jobs,
    interceptLoadout: hooks => interceptLoadout(session, hooks),
  });

  // Pi starts extensions immediately on bind, but only after replacing the
  // runner on reload (and not at all if it has never been bound). Join the
  // same resources at that boundary, not while shutting down the old runner.
  // Resolve after Pi installs the runner on bind or reload. Detached calls
  // keep the original capability object, never a getter for its successor.
  const hooks = {
    release: jobs.release, stopStartupJobs: jobs.stopStartupJobs, nestedTools: () => piNestedTools(session),
  };
  type Prepare = (mode?: Parameters<typeof bindExtensions>[0]['mode']) => void;
  type Attach = (config: NonNullable<typeof editor>) => ReturnType<typeof bindEditor>;
  let transportMode: Parameters<Prepare>[0];
  async function start(run: (prepare: Prepare, attach: Attach) => Promise<void>) {
    let attached: ReturnType<typeof bindEditor> | undefined;
    const attach: Attach = config => attached = bindEditor(session, config.source, config.embedded);
    let finishRetries: ReturnType<typeof retries.bind>;
    let finishTools: ReturnType<typeof bindToolExecution>;
    const prepare: Prepare = mode => {
      startup.check();
      owner.bind();
      if (host.retries) finishRetries = retries.bind();
      transportMode = mode ?? transportMode ?? session.extensionRunner.createContext().mode;
      bindTransport(session.extensionRunner.getModelRegistry(), transportMode);
      finishTools = bindToolExecution(session, transportMode, hooks);
    };
    let success = false;
    try {
      await startup.attempt(async () => {
        await run(prepare, attach);
        attached?.ready();
      });
      success = true;
    } catch (error) {
      attached?.release();
      throw error;
    } finally {
      // Revoke input first. A failed initial RPC owner drains its jobs
      // before giving up the settings they were launched with.
      try { if (finishTools) await finishTools(success); }
      finally { if (finishRetries) await finishRetries(success); }
    }
  }
  let initialRpc = true;
  // Like Pi itself, retain omitted bindings. Keep the original RPC methods
  // separate from each runner's copy, including on partial rebind and reload.
  let sourceUi: Parameters<typeof bindExtensions>[0]['uiContext'];
  let editor: { source: NonNullable<typeof sourceUi>; embedded: boolean } | undefined;
  const bind: typeof bindExtensions = bindings => start(async (prepare, attach) => {
    if (bindings.mode === 'rpc') host.bindCommands?.(session);
    prepare(bindings.mode);
    sourceUi = bindings.uiContext ?? sourceUi;
    const source = transportMode === 'rpc' && process.env.PI_N_EXECUTION_CONTRACT && sourceUi;
    const role = process.env.PI_N_MODE;
    const embedded = !!source && host.transport === 'mailbox' && (role === 'node' || role === 'planner');
    editor = source && (embedded || host.bindCommands) ? { source, embedded } : undefined;
    if (!editor) closeEditor(session);
    const active = editor && attach(editor);
    const ui = active?.context ?? source;
    const bindPi = (context = ui || sourceUi) => bindExtensions.call(session, {
      ...bindings, uiContext: context, mode: embedded ? 'tui' : bindings.mode,
    });
    const started = initialRpc && embedded && host.bindCommands && process.env.PI_N_RUNTIME_TRACE === '1'
      ? performance.now() : undefined;
    if (initialRpc && ui && !process.stdin.listenerCount('data')) {
      await bindStartupUi(ui, bindPi, active?.terminal, active?.retired);
    } else {
      await bindPi();
    }
    if (started !== undefined) {
      const elapsed = (from: string, to: string) => {
        const begin = performance.getEntriesByName('pi-n:' + from, 'mark')[0];
        const end = performance.getEntriesByName('pi-n:' + to, 'mark')[0];
        return begin && end ? Math.round((end.startTime - begin.startTime) * 1000) : undefined;
      };
      writeRawStdout(JSON.stringify({ type: 'pi_n_trace', phase: 'bind_extensions',
        nodeBeforeBindUs: Math.round(started * 1000), us: Math.round((performance.now() - started) * 1000),
        verifyUs: elapsed('entry', 'verified'), importsUs: elapsed('import', 'loaded'),
        prepareUs: elapsed('loaded', 'prepared'), flushUs: elapsed('prepared', 'flushed') }) + '\n');
    }
    if (ui && !active?.retired.aborted) initialRpc = false;
  });
  const hostReload: typeof reload = options => start(async (prepare, attach) => {
    try {
      await reload.call(session, {
        ...options,
        async beforeSessionStart() {
          prepare();
          if (editor) {
            const active = attach(editor);
            session.extensionRunner.setUIContext(active.context, editor.embedded ? 'tui' : 'rpc');
          }
          await options?.beforeSessionStart?.();
          startup.check();
        },
      });
    } finally {
      // Pi can throw between replacing the runner and calling our observer.
      // A concurrent bind or disposal may have changed the owner as well.
      owner.retireReplaced();
      boundToolExecution(session)?.refresh();
    }
  });
  let restoreReload: () => void;

  // Direct SDK disposal skips session_shutdown. A single host hook keeps
  // disposal independent of RPC rebinds, failed startup and retry policy.
  const close: typeof dispose = () => {
    closeEditor(session);
    startup.dispose();
    restoreReload();
    try {
      try { boundToolExecution(session)?.dispose(); }
      finally { owner.dispose(); }
    } finally {
      try { retries.release(); }
      finally { dispose.call(session); }
    }
  };

  // Subscribers can predate the first RPC binding or outlive a mode switch.
  const observe: typeof subscribe = listener => {
    const deliver = projectEvents(session, host, listener);
    return subscribe.call(session, event => deliver(toolExecution(session)?.project(event) ?? event));
  };

  // Hooks are prepared without mutating the SDK. Publish ownership only
  // when the host and both input lanes have been installed successfully.
  restoreReload = overrideMethods(session, { reload: hostReload });
  try {
    const undo = overrideMethods(session, { bindExtensions: bind, subscribe: observe, dispose: close });
    try { queue.install(); }
    catch (error) { undo(); throw error; }
  } catch (error) {
    restoreReload();
    throw error;
  }
  scopedSessions.add(session);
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

type Listener = Parameters<AgentSession['subscribe']>[0];
function projectEvents(session: AgentSession, host: HostBinding, listener: Listener): Listener {
  let streamingAssistant = false;
  return event => {
    if (!host.transport) {
      streamingAssistant = false;
      return listener(event);
    }
    // An extension can serve localhost from inside the agent itself. OS job
    // and process-group checks alone cannot distinguish that from an idle host.
    if (event.type === 'agent_settled' && sourceHost()) {
      return listener({ ...event, piNAllowLru: canEvictAgent() } as typeof event);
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
