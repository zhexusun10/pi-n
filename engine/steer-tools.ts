import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentToolResult } from './pi-compat.ts';

type Agent = AgentSession['agent'];
type Prepared = Parameters<NonNullable<Agent['beforeToolCall']>>[0];
type Result = AgentToolResult<unknown>;
export type Finalize = (result: Result, signal: AbortSignal) => Promise<Result>;

// The RPC owner closes the original file observation. A detached result must
// not consume a later same-ID tool's observation or workspace exit code.
const completing = new AsyncLocalStorage<string>();
export const isPromotedResult = (id: string) => completing.getStore() === id;

/** Only the model's tool pipeline passes through these two Agent hooks.
 * ctx.executeTool() has its own pipeline and must always await its result.
 * Keep the validated input and the original result middleware together, even
 * if another assistant reply reuses the provider's ID after the handoff. */
export function bindSteerTools(agent: Pick<Agent, 'beforeToolCall' | 'afterToolCall'>) {
  const before = agent.beforeToolCall;
  const after = agent.afterToolCall;
  const prepared = new Map<string, Prepared>();
  const promoted = new WeakSet<Prepared['toolCall']>();
  const prepare: NonNullable<Agent['beforeToolCall']> = async (context, signal) => {
    const verdict = await before?.(context, signal);
    const { id, name } = context.toolCall;
    if (!verdict?.block && !signal?.aborted && (name === 'bash' || name === 'codemode')) prepared.set(id, context);
    return verdict;
  };
  const complete: NonNullable<Agent['afterToolCall']> = async (context, signal) => {
    prepared.delete(context.toolCall.id);
    // A promoted call still needs its protocol receipt, but extensions should
    // observe the actual result exactly once, not filter the receipt instead.
    if (promoted.delete(context.toolCall)) return undefined;
    return after?.(context, signal);
  };
  agent.beforeToolCall = prepare;
  agent.afterToolCall = complete;
  return {
    clear: () => prepared.clear(),
    dispose() {
      prepared.clear();
      if (agent.beforeToolCall === prepare) agent.beforeToolCall = before;
      if (agent.afterToolCall === complete) agent.afterToolCall = after;
    },
    owns: (id: string) => prepared.has(id),
    promote(id: string): Finalize {
      const context = prepared.get(id)!;
      promoted.add(context.toolCall);
      return async (result, signal) => {
        const patch = await completing.run(id, () => after?.({ ...context, result, isError: !!result.isError }, signal));
        if (!patch) return result;
        return {
          ...result,
          content: patch.content ?? result.content,
          structuredContent: patch.structuredContent ?? (patch.content ? undefined : result.structuredContent),
          details: patch.details ?? result.details,
          usage: patch.usage ?? result.usage,
          isError: patch.isError ?? result.isError,
        };
      };
    },
  };
}
