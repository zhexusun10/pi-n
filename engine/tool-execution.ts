import { AsyncLocalStorage } from 'node:async_hooks';
import { restoreQueueReceipt, type AgentSession, type ExtensionContext } from './pi-compat.ts';
import { ToolCallIds } from './tool-call-identity.ts';
import { isJobNotice } from './job-events.ts';
import { bindNestedExecution } from './nested-execution.ts';
import { bindToolResults, editToolMessage } from './tool-result-policy.ts';

type Agent = AgentSession['agent'];
type Mode = Parameters<AgentSession['bindExtensions']>[0]['mode'];
type RunnerBinding = ReturnType<typeof bindRunner>;

function bindRunner(session: AgentSession, ids: ToolCallIds, applies: () => boolean, close: () => void) {
  const runner = session.extensionRunner;
  const results = bindToolResults(session, applies);
  const nested = bindNestedExecution(session, ids, results, applies);
  const { emit, emitMessageEnd } = runner;
  const forward = emit.bind(runner);
  const observe: typeof emit = event => {
    // Shutdown handlers drain detached calls under their original policy.
    if (event.type === 'session_shutdown' && event.reason !== 'reload') return forward(event).finally(close);
    if (!applies()) return forward(event);
    if (event.type === 'message_start') {
      if (event.message.role === 'user') {
        const { message } = event;
        return forward(event).finally(() => { restoreQueueReceipt(session, message); });
      }
      if (event.message.role === 'toolResult') nested.commit(event.message);
      if ((event.message.role === 'toolResult' || isJobNotice(event.message)) && runner.hasHandlers(event.type)) {
        return forward({ ...event, message: structuredClone(event.message) });
      }
    }
    if (event.type === 'message_start' || event.type === 'message_update') {
      const stream = ids.stream(event, false);
      if (stream !== event) return forward({ ...event, ...stream });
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
    if (message.role === 'user') {
      const replacement = await emitMessageEnd.call(runner, event);
      return restoreQueueReceipt(session, message, replacement?.role === 'user' ? replacement : undefined);
    }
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
  return {
    runner,
    promote: results.promote,
    snapshot: nested.snapshot,
    fileMutationApplied: results.fileMutationApplied,
    dispose() {
      if (runner.emit === observe) runner.emit = emit;
      if (runner.emitMessageEnd === dispatch) runner.emitMessageEnd = emitMessageEnd;
      nested.dispose();
      results.dispose();
    },
  };
}

interface Execution {
  readonly session: AgentSession;
  readonly ids: ToolCallIds;
  readonly promote: RunnerBinding['promote'];
  readonly snapshot: RunnerBinding['snapshot'];
  readonly fileMutationApplied: RunnerBinding['fileMutationApplied'];
  accepting: boolean;
  applies(): boolean;
  retain(): () => void;
  rebind(rpc: boolean): void;
}

// Extensions receive the manager, not its session. This mapping is shared
// by loadout selection and job ownership, even before the first Agent loop.
export const sessionsByManager = new WeakMap<object, AgentSession>();
const executions = new WeakMap<Agent, Execution>();
// Input/auth hooks can outlive a failed bind without having started a Pi run.
const startups = new AsyncLocalStorage<{ cancelled?: Agent }>();
const loops = new AsyncLocalStorage<{ agent: Agent; owner?: Execution; ui?: ExtensionContext['ui'] }>();

// A detached callback retains its original loop, even if a later native
// loop uses the same provider ID without RPC aliases.
export function toolLoopScope(): object | undefined {
  return loops.getStore();
}

// ExtensionContext.ui and .mode are live getters. An observation opened by
// one RPC loop must not finish via a replacement UI or a print-mode prompt.
export function toolRpcUI(ctx: ExtensionContext) {
  const loop = loops.getStore();
  const session = loop && (loop.owner ?? executions.get(loop.agent))?.session;
  if (session && session.sessionManager === ctx.sessionManager) return loop?.ui;
  return ctx.mode === 'rpc' ? ctx.ui : undefined;
}

// Mode changes affect admission, not the callbacks already captured by Pi.
// A detached operation inherits the loop's owner and retains it independently.
export async function runToolExecution(agent: Agent, run: () => Promise<void>) {
  if (startups.getStore()?.cancelled === agent) return;
  const execution = executions.get(agent);
  const owner = execution?.accepting ? execution : undefined;
  const ui = owner?.session.extensionRunner.createContext().ui;
  const release = owner?.retain();
  try { await loops.run({ agent, owner, ui }, run); }
  finally { release?.(); }
}

// Session startup configures the next loop, even when an old loop called
// bindExtensions. Runtime callbacks instead use the original loop's policy.
export function boundToolExecution(session: AgentSession) {
  const execution = executions.get(session.agent);
  return execution?.session === session ? execution : undefined;
}

export function toolExecution(session: AgentSession | undefined) {
  const execution = session && boundToolExecution(session);
  return execution?.applies() ? execution : undefined;
}

export function bindToolExecution(session: AgentSession, mode: Mode,
  onRelease: (session: AgentSession, disposing?: boolean) => void) {
  const { agent } = session;
  const current = executions.get(agent);
  // Pi retains the previous mode on a partial rebind, even after failed startup.
  const rpc = (mode ?? session.extensionRunner.createContext().mode) === 'rpc';
  if (current) {
    if (current.session !== session) throw new Error('An Agent cannot own two live RPC sessions.');
    current.rebind(rpc);
    return;
  }
  if (!rpc) return;

  // A bind inside an existing print/JSON turn must not abort its caller.
  const alreadyRunning = session.isStreaming || agent.state.isStreaming;
  const ids = new ToolCallIds(session.sessionManager);
  let leases = 0;
  let reused = false;
  function applies() {
    const loop = loops.getStore();
    return loop?.agent === agent ? loop.owner === execution : execution.accepting;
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
  let bound = bindRunner(session, ids, applies, close);
  const { reload, dispose } = session;
  function refresh() {
    if (executions.get(agent) !== execution || session.extensionRunner === bound.runner) return;
    reused = true;
    onRelease(session);
    bound.dispose();
    bound = bindRunner(session, ids, applies, close);
  }
  function rebind(accepting: boolean) {
    reused = true;
    execution.accepting = accepting;
    if (accepting) refresh();
    else retireIfIdle();
  }
  const reloadWithTools: typeof reload = async options => {
    try {
      await reload.call(session, {
        ...options,
        beforeSessionStart() {
          // The old runner's awaited shutdown precedes the new session_start.
          refresh();
          return options?.beforeSessionStart?.();
        },
      });
    } finally {
      // Reload can fail before or after replacing the runner.
      refresh();
    }
  };
  function close(disposing = false) {
    if (executions.get(agent) !== execution) return;
    executions.delete(agent);
    execution.accepting = false;
    if (session.reload === reloadWithTools) session.reload = reload;
    if (session.dispose === disposeWithTools) session.dispose = dispose;
    try { onRelease(session, disposing); }
    finally { bound.dispose(); }
  }
  function disposeWithTools() {
    try { close(true); }
    finally { dispose.call(session); }
  }
  const execution: Execution = {
    session, ids, accepting: true, applies, retain, rebind,
    get promote() { return bound.promote; },
    get snapshot() { return bound.snapshot; },
    get fileMutationApplied() { return bound.fileMutationApplied; },
  };
  executions.set(agent, execution);
  session.reload = reloadWithTools;
  session.dispose = disposeWithTools;
  return async (bind: () => Promise<void>, stopJobs: () => Promise<void> | undefined) => {
    const startup: { cancelled?: Agent } = {};
    try {
      await startups.run(startup, bind);
    } catch (error) {
      if (!reused && executions.get(agent) === execution) {
        startup.cancelled = agent;
        // before_agent_start is already a session run, but has no Agent
        // lease yet. Keep the hooks until both it and its jobs have drained.
        const running = (!alreadyRunning && session.isStreaming) || (leases > 0 && agent.state.isStreaming);
        try {
          const cleanup = await Promise.allSettled([
            running ? session.abort() : undefined,
            running ? agent.waitForIdle() : undefined,
            stopJobs(),
          ]);
          for (const task of cleanup) {
            if (task.status === 'rejected') console.warn('Could not stop startup jobs', task.reason);
          }
        } finally {
          if (!reused) close();
        }
      }
      throw error;
    }
  };
}
