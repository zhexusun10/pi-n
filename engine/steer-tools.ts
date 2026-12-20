import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentToolResult } from './pi-compat.ts';
import type { CallBinding, ToolCallIds } from './tool-call-identity.ts';

type Agent = AgentSession['agent'];
type Prepared = Parameters<NonNullable<Agent['beforeToolCall']>>[0];
type Result = AgentToolResult<unknown>;
export type Finalize = (result: Result, signal: AbortSignal) => Promise<{ result: Result; failed: boolean }>;
export interface Handoff {
  readonly binding: CallBinding;
  readonly steered: boolean;
  promote(): Finalize;
}

// This scope describes only an active Pi callback. It does not grant ownership
// of a job. A nested call and a new agent loop are separate result pipelines.
type Completion = { manager: object; binding?: CallBinding; failed: boolean };
const phase = new AsyncLocalStorage<Completion | 'nested'>();
export const nestedExecution = <T>(run: () => T) => phase.run('nested', run);
export const newAgentExecution = <T>(run: () => T) => phase.exit(run);

export function promotedBinding(manager: object | undefined, id: string) {
  const current = phase.getStore();
  if (current && current !== 'nested' && current.manager === manager && current.binding?.raw === id) {
    return current.binding;
  }
}

// Pi reports a thrown extension handler through onError, then continues with
// the previous (possibly unfiltered) content. Correlate the error with this
// exact invocation, not every concurrent filter on the same extension runner.
async function checkedResult<T>(runner: AgentSession['extensionRunner'], manager: object,
  binding: CallBinding | undefined, process: () => T): Promise<Awaited<T>> {
  const completion: Completion = { manager, binding, failed: false };
  const unsubscribe = runner.onError(error => {
    if (error.event === 'tool_result' && phase.getStore() === completion) completion.failed = true;
  });
  try {
    const result = await phase.run(completion, process);
    if (completion.failed) throw new Error('Tool result processing failed');
    return result;
  } finally {
    unsubscribe();
  }
}

function finalizer(session: AgentSession, binding: CallBinding, context: Prepared, after: Agent['afterToolCall']): Finalize {
  const manager = session.sessionManager;
  const runner = session.extensionRunner;
  async function filter(result: Result, signal: AbortSignal): Promise<Result> {
    if (session.extensionRunner !== runner) throw new Error('Tool result owner was reloaded');
    const patch = await checkedResult(runner, manager, binding,
      () => after?.({ ...context, result, isError: !!result.isError }, signal));
    if (!patch) return result;
    return {
      ...result,
      content: patch.content ?? result.content,
      structuredContent: patch.structuredContent ?? (patch.content ? undefined : result.structuredContent),
      details: patch.details ?? result.details,
      usage: patch.usage ?? result.usage,
      isError: patch.isError ?? result.isError,
    };
  }
  return async (result, signal) => {
    try {
      return { result: await filter(result, signal), failed: false };
    } catch {
      // The only output allowed past a failed filter is this replacement.
      // Keep the charge, never original text, images, metadata or error text.
      return {
        failed: true,
        result: {
          content: [{ type: 'text', text: 'Could not process the background tool result.' }],
          details: { calls: [] }, isError: true, usage: result.usage,
        },
      };
    }
  };
}

/** One admission per model invocation. Pi's before/after hooks share the
 * original tool call; the tool executor can resolve only its current dispatch
 * slot. Neither input objects nor a provider's reusable ID are lifecycle keys. */
export function bindSteerTools(session: AgentSession, ids: ToolCallIds, inScript: () => boolean) {
  const { agent, extensionRunner: runner } = session;
  // Nested calls bypass Agent.afterToolCall. Replace a failed filter's output
  // before Pi emits tool_execution_end or passes the result to the sandbox.
  const emit = runner.emitToolResult;
  const guarded: typeof emit = async event => {
    if (!event.parentToolCallId || !inScript()) return emit.call(runner, event);
    try {
      return await checkedResult(runner, session.sessionManager, undefined, () => emit.call(runner, event));
    } catch {
      return { content: [{ type: 'text', text: 'Could not process the nested tool result.' }],
        details: {}, isError: true, usage: event.usage };
    }
  };
  runner.emitToolResult = guarded;
  const before = agent.beforeToolCall;
  const after = agent.afterToolCall;
  const prepared = new WeakMap<CallBinding, Prepared>();
  const steered = new WeakSet<CallBinding>();
  const promoted = new WeakSet<Prepared['toolCall']>();
  const prepare: NonNullable<Agent['beforeToolCall']> = async (context, signal) => {
    const { name, id } = context.toolCall;
    const binding = ids.binding(id);
    const verdict = await before?.(context, signal);
    if (!verdict?.block && !signal?.aborted && (name === 'bash' || name === 'codemode')) {
      prepared.set(binding, context);
    }
    return verdict;
  };
  const complete: NonNullable<Agent['afterToolCall']> = async (context, signal) => {
    prepared.delete(ids.binding(context.toolCall.id));
    // Only the protocol receipt skips normal result processing.
    if (promoted.delete(context.toolCall)) return undefined;
    return after?.(context, signal);
  };
  agent.beforeToolCall = prepare;
  agent.afterToolCall = complete;
  return {
    steer() {
      // Includes calls still waiting for permission inside beforeToolCall.
      for (const id of agent.state.pendingToolCalls) steered.add(ids.binding(id));
    },
    dispose() {
      if (runner.emitToolResult === guarded) runner.emitToolResult = emit;
      if (agent.beforeToolCall === prepare) agent.beforeToolCall = before;
      if (agent.afterToolCall === complete) agent.afterToolCall = after;
    },
    claim(name: 'bash' | 'codemode', id: string): Handoff | undefined {
      if (phase.getStore()) return;
      const binding = ids.binding(id);
      const context = prepared.get(binding);
      if (!context || context.toolCall.name !== name) return;
      prepared.delete(binding);
      const finalize = finalizer(session, binding, context, after);
      return {
        binding, steered: steered.has(binding),
        promote() {
          promoted.add(context.toolCall);
          return finalize;
        },
      };
    },
  };
}
