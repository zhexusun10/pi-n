import type { AgentSession, NestedToolCalls } from './pi-compat.ts';
import { someUnreadSteer } from './queue-access.ts';
import type { CallBinding } from './tool-call-identity.ts';
import type { Finalize, Promote } from './tool-result-policy.ts';

type Prepared = Parameters<Promote>[1];
type Snapshot = () => NestedToolCalls | undefined;

export interface Handoff {
  readonly binding: CallBinding;
  readonly steered: boolean;
  readonly liveBashOutput?: boolean;
  bashLimited?(): void;
  readonly snapshot?: Snapshot;
  promote(): Finalize;
}

export interface SteerExecution {
  lookup: {
    binding(id: string): CallBinding;
    bashLimited(id: string): void;
    snapshot(binding: CallBinding): Snapshot;
    dispatch(): object | undefined;
    claimNestedBash(id: string): { binding: CallBinding; context: Prepared; parent: string } | undefined;
  };
  promote: Promote;
}

/** One admission per model invocation. Pi's before/after hooks share the
 * original tool call; the tool executor can resolve only its current dispatch
 * slot. Neither input objects nor a provider's reusable ID are lifecycle keys. */
export function bindSteerTools(agent: AgentSession['agent'], { lookup, promote }: SteerExecution,
  runner: AgentSession['extensionRunner']) {
  const before = agent.beforeToolCall;
  const prepared = new WeakMap<CallBinding, { loop: object; context: Prepared }>();
  let generating = false;
  let targets: WeakMap<object, 'reply' | WeakSet<CallBinding>> | undefined;

  const prepare: NonNullable<typeof before> = async (context, signal) => {
    const loop = lookup.dispatch();
    if (!loop) return before?.(context, signal);
    const { name, id } = context.toolCall;
    const binding = lookup.binding(id);
    const verdict = await before?.(context, signal);
    if (!verdict?.block && !signal?.aborted && (name === 'bash' || name === 'codemode')) {
      prepared.set(binding, { loop, context });
    }
    return verdict;
  };
  function claimModel(name: string, id: string) {
    if (!agent.state.pendingToolCalls.has(id)) return;
    const binding = lookup.binding(id);
    const slot = prepared.get(binding);
    if (!slot || slot.loop !== lookup.dispatch() || slot.context.toolCall.name !== name) return;
    prepared.delete(binding);
    return { binding, context: slot.context, parent: undefined };
  }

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
      if (!someUnreadSteer(agent, queued => queued === message)) return;
      // Before dispatch there are no bindings yet. After that, scope each
      // steer to the calls pending when it was accepted, not later siblings.
      targets ??= new WeakMap();
      const calls = pending.size ? new WeakSet(Array.from(pending, id => lookup.binding(id))) : undefined;
      targets.set(message, calls ?? 'reply');
      return calls;
    },
    dispose() {
      if (agent.beforeToolCall === prepare) agent.beforeToolCall = before;
    },
    claim(name: 'bash' | 'codemode', id: string, explicit: boolean): Handoff | undefined {
      // A nested command opts in explicitly. A steer must never detach it.
      const child = explicit && name === 'bash' && lookup.claimNestedBash(id);
      const slot = child || claimModel(name, id);
      if (!slot) return;
      const { binding, context, parent } = slot;
      // Only the successful claim receives this call's continuing recorder.
      const snapshot = name === 'codemode' ? lookup.snapshot(binding) : undefined;
      return {
        binding, snapshot,
        bashLimited: () => lookup.bashLimited(id),
        // A raw stream cannot be recalled after a result handler redacts it.
        liveBashOutput: !runner.hasHandlers('tool_result'),
        // A script can outlive a withdrawal during its launch window. Check
        // the original targets at handoff, not just when the call was claimed.
        get steered() {
          return parent === undefined && !!targets && someUnreadSteer(agent, message => {
            const target = targets?.get(message);
            return target === 'reply' || !!target?.has(binding);
          });
        },
        promote: () => promote(binding, context, parent),
      };
    },
  };
}
