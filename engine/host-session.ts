// Only a host-created session enters this composition point. Its queues,
// tool loops, retries and subscribers share the lifetime of the same session.
import { getPromptCacheTtlMs, type AgentSession, type AssistantMessage } from './pi-compat.ts';
import { reasoningDrop } from './contracts/reasoning-notice.ts';
import { indexSession } from './session-owner.ts';
import { createSessionStartup } from './session-startup.ts';
import { bindWithExecutionRetries, releaseExecutionRetries } from './retry-policy.ts';
import { bindSessionQueue, type Transport } from './session-queue.ts';
import { detachSessionJobs, steerForeground, stopStartupJobs } from './session-jobs.ts';
import { outsideToolCall } from './tool-context.ts';
import { bindToolExecution, disposeToolExecution, runToolExecution, toolExecution } from './tool-execution.ts';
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
  const { bindExtensions, subscribe, dispose } = session;
  const startup = createSessionStartup();
  const queue = bindSessionQueue(session, {
    admission: startup.admission,
    transport: () => host.transport,
    run: work => outsideToolCall(() => runToolExecution(session.agent, work)),
    isRpc: () => !!toolExecution(session),
    steered: message => steerForeground(session, message),
  });
  scopedSessions.add(session);
  const unindex = indexSession(session);
  // Direct SDK disposal skips session_shutdown. A single host hook keeps
  // disposal independent of RPC rebinds, failed startup and retry policy.
  session.dispose = () => {
    startup.dispose();
    try { disposeToolExecution(session); }
    finally {
      unindex();
      try { releaseExecutionRetries(session); }
      finally { dispose.call(session); }
    }
  };
  session.bindExtensions = async bindings => {
    if (!startup.admission.allowed()) throw new Error('Cannot bind a closed session');
    if (bindings.mode === 'rpc') host.bindCommands?.(session);
    const start = () => bindToolExecution(session, bindings.mode, {
      release: detachSessionJobs, stopStartupJobs, restoreUser: queue.restore,
    }, () => startup.attempt(() => bindExtensions.call(session, bindings)));
    return host.retries ? bindWithExecutionRetries(session, start) : start();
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
