import type { AgentSession } from './pi-compat.ts';
import type { CallBinding, ToolCallIds } from './tool-call-identity.ts';
import { inToolPhase, type Finalize, type Promote } from './tool-result-policy.ts';

type Prepared = Parameters<Promote>[1];

export interface Handoff {
  readonly binding: CallBinding;
  readonly steered: boolean;
  promote(): Finalize;
}

/** One admission per model invocation. Pi's before/after hooks share the
 * original tool call; the tool executor can resolve only its current dispatch
 * slot. Neither input objects nor a provider's reusable ID are lifecycle keys. */
export function bindSteerTools(session: AgentSession, owner: { ids: ToolCallIds; promote: Promote; applies(): boolean }) {
  const { agent } = session;
  const { ids, promote } = owner;
  const before = agent.beforeToolCall;
  const prepared = new WeakMap<CallBinding, Prepared>();
  const steered = new WeakSet<CallBinding>();
  const prepare: NonNullable<typeof before> = async (context, signal) => {
    if (!owner.applies()) return before?.(context, signal);
    const { name, id } = context.toolCall;
    const binding = ids.binding(id);
    const verdict = await before?.(context, signal);
    if (!verdict?.block && !signal?.aborted && (name === 'bash' || name === 'codemode')) {
      prepared.set(binding, context);
    }
    return verdict;
  };
  agent.beforeToolCall = prepare;
  return {
    steer() {
      // Includes calls still waiting for permission inside beforeToolCall.
      for (const id of agent.state.pendingToolCalls) steered.add(ids.binding(id));
    },
    dispose() {
      if (agent.beforeToolCall === prepare) agent.beforeToolCall = before;
    },
    claim(name: 'bash' | 'codemode', id: string): Handoff | undefined {
      if (inToolPhase() || !agent.state.pendingToolCalls.has(id)) return;
      const binding = ids.binding(id);
      const context = prepared.get(binding);
      if (!context || context.toolCall.name !== name) return;
      prepared.delete(binding);
      return { binding, steered: steered.has(binding), promote: () => promote(binding, context) };
    },
  };
}
