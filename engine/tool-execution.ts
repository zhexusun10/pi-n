import { toolTruncation } from './contracts/tool-truncation.ts';
import type { AgentSession, AgentSessionEvent } from './pi-compat.ts';
import type { PiNestedTools } from './pi-session-compat.ts';
import { sharedStartup } from './session-startup.ts';
import { ToolCallIds } from './tool-call-identity.ts';
import { loopApplies, modelDispatch, nestedBinding, runToolLoop, type ToolChannel } from './tool-scope.ts';
import { isJobNotice } from './job-events.ts';
import { bindNestedExecution } from './nested-execution.ts';
import { bindToolResults, editToolMessage, hasEditedBody } from './tool-result-policy.ts';

type Agent = AgentSession['agent'];
type Mode = Parameters<AgentSession['bindExtensions']>[0]['mode'];
type RunnerBinding = ReturnType<typeof bindRunner>;
interface SessionHooks {
  nestedTools(): PiNestedTools;
  release(disposing?: boolean): void;
  stopStartupJobs(): Promise<void> | undefined;
}

function bindRunner(session: AgentSession, ids: ToolCallIds, applies: () => boolean, close: () => void,
  nestedTools: SessionHooks['nestedTools']) {
  const runner = session.extensionRunner;
  const registry = runner.getModelRegistry();
  const binding = ids.binding.bind(ids);
  const results = bindToolResults(session, applies, id => nestedBinding(registry) ?? binding(id));
  let nested: ReturnType<typeof bindNestedExecution>;
  try { nested = bindNestedExecution(nestedTools(), ids, results, applies); }
  catch (error) {
    // A partially rebuilt loader must not leave Agent hooks on the retry.
    results.dispose();
    throw error;
  }
  const { emit, emitMessageEnd } = runner;
  const forward = emit.bind(runner);
  const observe: typeof emit = event => {
    // Shutdown handlers drain detached calls under their original policy.
    if (event.type === 'session_shutdown' && event.reason !== 'reload') return forward(event).finally(close);
    if (!applies()) return forward(event);
    if (event.type === 'message_start') {
      if (event.message.role === 'toolResult') nested.commit(event.message);
      if ((event.message.role === 'toolResult' || isJobNotice(event.message)) && runner.hasHandlers(event.type)) {
        return forward({ ...event, message: structuredClone(event.message) });
      }
    }
    if (event.type === 'message_start' || event.type === 'message_update') {
      const stream = ids.stream(event, false);
      if (stream !== event) return forward({ ...event, ...stream });
    }
    if (event.type === 'tool_execution_update' && event.toolName === 'bash'
        && toolTruncation(event.partialResult?.details) === true) {
      results.bashLimited(event.toolCallId);
    }
    if (event.type === 'tool_execution_end') {
      results.finish(event);
      if (runner.hasHandlers(event.type)) return forward({ ...event, result: structuredClone(event.result) });
    }
    return forward(event);
  };
  const dispatch: typeof emitMessageEnd = async event => {
    const { message } = event;
    if (!applies()) return emitMessageEnd.call(runner, event);
    if ((message.role === 'toolResult' || isJobNotice(message)) && runner.hasHandlers('message_end')) {
      const custom = message.role === 'toolResult' && results.replaced(message.toolName);
      return editToolMessage(message, emitMessageEnd.bind(runner), custom);
    }
    if (message?.role !== 'assistant') return emitMessageEnd.call(runner, event);

    // Repair before the first handler and check the actual output after the
    // last. Pi applies the replacement before dispatch and persistence.
    const prepared = ids.prepareReply(message);
    const replacement = await emitMessageEnd.call(runner, prepared ? { ...event, message: prepared } : event);
    const final = replacement ?? prepared ?? message;
    if (final.role !== 'assistant') return replacement;
    const repaired = ids.finalizeReply(final);
    const piNToolIds = ids.aliases();
    if (piNToolIds.length) return { ...(repaired ?? final), piNToolIds };
    return repaired ?? replacement ?? prepared;
  };
  runner.emit = observe;
  runner.emitMessageEnd = dispatch;
  const channel: ToolChannel = { active: { binding, uis: new WeakMap() } };
  return {
    runner, registry, channel,
    promote: results.promote,
    lookup: {
      binding, snapshot: nested.snapshot, bashLimited: results.bashLimited, dispatch: () => modelDispatch(registry, channel),
      claimNestedBash: (id: string) => loopApplies(registry, channel) ? nested.claimBash(id) : undefined,
    },
    project(event: AgentSessionEvent) {
      const projected = ids.project(event, nestedBinding(registry));
      if (projected.type === 'message_end' && projected.message.role === 'toolResult' && hasEditedBody(projected.message)) {
        return { ...projected, message: { ...projected.message, piNResultBody: true } };
      }
      if (event.type === 'tool_execution_end' && event.isError && results.fileMutationApplied(event.result, event.toolCallId)) {
        return { ...projected, piNFileMutationApplied: true };
      }
      return projected;
    },
    dispose() {
      channel.active = undefined;
      if (runner.emit === observe) runner.emit = emit;
      if (runner.emitMessageEnd === dispatch) runner.emitMessageEnd = emitMessageEnd;
      nested.dispose();
      results.dispose();
    },
  };
}

interface Execution {
  owns(session: AgentSession): boolean;
  readonly promote: RunnerBinding['promote'];
  readonly channel: ToolChannel;
  readonly lookup: RunnerBinding['lookup'];
  readonly project: RunnerBinding['project'];
  accepting: boolean;
  applies(): boolean;
  retain(): () => void;
  claim: ReturnType<typeof sharedStartup>;
  rebind(rpc: boolean): void;
  refresh(): void;
  dispose(): void;
}

const executions = new WeakMap<Agent, Execution>();

// Mode changes affect admission, not callbacks already captured by Pi.
// Detached work holds its own lease on this binding until delivery.
export async function runToolExecution(session: AgentSession, run: () => Promise<void>) {
  const execution = boundToolExecution(session);
  const owner = execution?.accepting ? execution : undefined;
  const runner = session.extensionRunner;
  const ui = owner && runner.createContext().ui;
  const release = owner?.retain();
  try { await runToolLoop(runner.getModelRegistry(), owner?.channel, ui, run); }
  finally { release?.(); }
}

// Session startup configures the next loop, even when an old loop called
// bindExtensions. Runtime callbacks instead use the original loop's policy.
export function boundToolExecution(session: AgentSession) {
  const execution = executions.get(session.agent);
  return execution?.owns(session) ? execution : undefined;
}

export function toolExecution(session: AgentSession) {
  const execution = boundToolExecution(session);
  return execution?.applies() ? execution : undefined;
}

export function bindToolExecution(session: AgentSession, mode: Mode,
  { release: onRelease, stopStartupJobs, nestedTools }: SessionHooks) {
  const { agent } = session;
  const current = executions.get(agent);
  // Pi retains the previous mode on a partial rebind, even after failed startup.
  const rpc = (mode ?? session.extensionRunner.createContext().mode) === 'rpc';
  if (current) {
    if (!current.owns(session)) throw new Error('An Agent cannot own two live RPC sessions.');
    if (current.accepting !== rpc) current.rebind(rpc);
    current.refresh();
    return rpc ? current.claim() : undefined;
  }
  if (!rpc) return;

  // A bind inside an existing print/JSON turn must not abort its caller.
  const alreadyRunning = session.isStreaming || agent.state.isStreaming;
  const ids = new ToolCallIds(session.sessionManager);
  let leases = 0;
  function applies() {
    return loopApplies(bound.registry, bound.channel) ?? execution.accepting;
  }
  function retireIfIdle() {
    if (!execution.accepting && !leases) close();
  }
  function retain() {
    leases++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      leases--;
      retireIfIdle();
    };
  }
  let bound = bindRunner(session, ids, applies, close, nestedTools);
  function refresh() {
    if (executions.get(agent) !== execution) return;
    if (session.extensionRunner === bound.runner) {
      // Pi can reject a busy reload before shutdown, or fail loading resources
      // after invalidation. Only the latter revokes the old loop channels.
      // getModelRegistry() itself is unguarded; the public context is live.
      try { void bound.runner.createContext().modelRegistry; }
      catch { bound.channel.active = undefined; }
      return;
    }
    onRelease();
    bound.dispose();
    bound = bindRunner(session, ids, applies, close, nestedTools);
  }
  function rebind(accepting: boolean) {
    execution.accepting = accepting;
    retireIfIdle();
  }
  function close(disposing = false) {
    if (executions.get(agent) !== execution) return;
    executions.delete(agent);
    execution.accepting = false;
    try { onRelease(disposing); }
    finally { bound.dispose(); }
  }
  const claim = sharedStartup(async unclaimed => {
    if (executions.get(agent) !== execution) return;
    // before_agent_start can own a run before the Agent takes a lease.
    const running = (!alreadyRunning && session.isStreaming) || (leases > 0 && agent.state.isStreaming);
    try {
      const cleanup = await Promise.allSettled([
        running ? session.abort() : undefined,
        running ? agent.waitForIdle() : undefined,
        stopStartupJobs(),
      ]);
      for (const task of cleanup) {
        if (task.status === 'rejected') console.warn('Could not stop startup jobs', task.reason);
      }
    } finally {
      if (unclaimed()) close();
    }
  });
  const execution: Execution = {
    owns: candidate => candidate === session,
    accepting: true, applies, retain, rebind, dispose: () => close(true),
    claim, refresh,
    get promote() { return bound.promote; },
    get channel() { return bound.channel; },
    get lookup() { return bound.lookup; },
    get project() { return bound.project; },
  };
  executions.set(agent, execution);
  return claim();
}
