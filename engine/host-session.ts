// Only a host-created session enters this composition point. Its queues,
// tool loops, retries and subscribers share the lifetime of the same session.
import { getPromptCacheTtlMs, type AgentSession, type AssistantMessage } from './pi-compat.ts';
import { reasoningDrop } from './contracts/reasoning-notice.ts';
import { createSessionOwner } from './session-owner.ts';
import { createSessionStartup } from './session-startup.ts';
import { createExecutionRetries } from './retry-policy.ts';
import { bindSessionQueue, type Transport } from './session-queue.ts';
import { SessionJobs } from './session-jobs.ts';
import { outsideToolCall } from './tool-context.ts';
import { bindToolExecution, boundToolExecution, runToolExecution, toolExecution } from './tool-execution.ts';
import { hasEditedBody, nestedBinding } from './tool-result-policy.ts';

// A launch owns exactly the sessions made from its service objects. Their
// transport can close while previously admitted prompts are still draining.
export type HostBinding = {
  transport?: Transport;
  retries?: boolean;
  bindCommands?: (session: AgentSession) => void;
};
const scopedSessions = new WeakSet<AgentSession>();

// Install before the CLI can subscribe or start extensions. A separate session
// created by an extension never enters this factory, even in the same process.
export function bindHostSession(session: AgentSession, host: HostBinding = {}) {
  if (scopedSessions.has(session)) return;
  const { bindExtensions, reload, subscribe, dispose } = session;
  const originalReload = Object.getOwnPropertyDescriptor(session, 'reload');
  const startup = createSessionStartup();
  const retries = createExecutionRetries(session.settingsManager);
  const jobs = SessionJobs.forSession(session);
  const queue = bindSessionQueue(session, {
    admission: startup.admission,
    transport: () => host.transport,
    run: work => outsideToolCall(() => runToolExecution(session.agent, work)),
    isRpc: () => !!toolExecution(session),
    steered: jobs.steered,
  });
  scopedSessions.add(session);
  const owner = createSessionOwner(session, { setRpcMode: queue.setRpcMode, releaseRetries: retries.release, jobs });

  // Pi starts extensions immediately on bind, but only after replacing the
  // runner on reload (and not at all if it has never been bound). Join the
  // same resources at that boundary, not while shutting down the old runner.
  const hooks = { release: jobs.release, stopStartupJobs: jobs.stopStartupJobs, restoreUser: queue.restore };
  type Prepare = (mode?: Parameters<typeof bindExtensions>[0]['mode']) => void;
  async function start(run: (prepare: Prepare) => Promise<void>) {
    let finishRetries: ReturnType<typeof retries.bind>;
    let finishTools: ReturnType<typeof bindToolExecution>;
    const prepare: Prepare = mode => {
      startup.check();
      owner.bind();
      if (host.retries) finishRetries = retries.bind();
      finishTools = bindToolExecution(session, mode, hooks);
    };
    let success = false;
    try {
      await startup.attempt(() => run(prepare));
      success = true;
    } finally {
      // Revoke input first. A failed initial RPC owner drains its jobs
      // before giving up the settings they were launched with.
      try { if (finishTools) await finishTools(success); }
      finally { if (finishRetries) await finishRetries(success); }
    }
  }
  session.bindExtensions = bindings => start(prepare => {
    if (bindings.mode === 'rpc') host.bindCommands?.(session);
    prepare(bindings.mode);
    return bindExtensions.call(session, bindings);
  });
  const hostReload: typeof reload = options => start(async prepare => {
    try {
      await reload.call(session, {
        ...options,
        async beforeSessionStart() {
          prepare();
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
  session.reload = hostReload;

  // Direct SDK disposal skips session_shutdown. A single host hook keeps
  // disposal independent of RPC rebinds, failed startup and retry policy.
  session.dispose = () => {
    startup.dispose();
    if (session.reload === hostReload) {
      if (originalReload) Object.defineProperty(session, 'reload', originalReload);
      else Reflect.deleteProperty(session, 'reload');
    }
    try {
      try { boundToolExecution(session)?.dispose(); }
      finally { owner.dispose(); }
    } finally {
      try { retries.release(); }
      finally { dispose.call(session); }
    }
  };

  // Subscribers can predate the first RPC binding or outlive a mode switch.
  session.subscribe = listener => {
    const deliver = projectEvents(session, host, queue, listener);
    return subscribe.call(session, event => {
      const execution = toolExecution(session);
      const projected = execution?.ids.project(event, nestedBinding(session.sessionManager)) ?? event;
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
function projectEvents(session: AgentSession, host: HostBinding, queue: ReturnType<typeof bindSessionQueue>, listener: Listener): Listener {
  let streamingAssistant = false;
  return event => {
    // Uninstalling the adapter stops new admissions. An already accepted
    // turn still carries its identity for every subscriber until delivery.
    if ((event.type === 'message_start' || event.type === 'message_end') && event.message?.role === 'user') {
      const requestId = queue.requestId(event.message);
      if (requestId) {
        const receipt = { ...event, piNRequestId: requestId };
        return listener(receipt);
      }
    }
    if (!host.transport) {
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
