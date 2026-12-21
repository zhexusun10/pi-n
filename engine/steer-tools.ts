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
  let generating = false;
  let targets: WeakMap<object, 'reply' | WeakSet<CallBinding>> | undefined;

  // A steer can be recalled during generation or permission checks. Test
  // the exact queued message at launch, including behind another steer.
  function unread() {
    const mode = agent.steeringMode;
    try {
      agent.steeringMode = 'all';
      return agent.peekQueuedMessages();
    } finally {
      agent.steeringMode = mode;
    }
  }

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
    startTurn() {
      generating = true;
      targets = undefined;
    },
    beginDispatch() {
      generating = false;
    },
    steer(message: object | undefined) {
      if (!message) return;
      const pending = agent.state.pendingToolCalls;
      if (!generating && !pending.size) return;
      // Pi may yield between enqueue and acknowledgement. A recalled or
      // consumed message no longer owns a handoff, even for running tools.
      if (!unread().some(queued => queued === message)) return;
      // Before dispatch there are no bindings yet. After that, scope each
      // steer to the calls pending when it was accepted, not later siblings.
      targets ??= new WeakMap();
      const calls = pending.size ? new WeakSet(Array.from(pending, id => ids.binding(id))) : undefined;
      targets.set(message, calls ?? 'reply');
      return calls;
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
      const steered = !!targets && unread().some(message => {
        const target = targets?.get(message);
        return target === 'reply' || target?.has(binding);
      });
      return { binding, steered, promote: () => promote(binding, context) };
    },
  };
}
