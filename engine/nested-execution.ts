// Pi's NestedToolCallRunner.takeRecord() deletes the caller's scope (including
// its next ordinal). RPC needs both a receipt snapshot and a live recorder for
// detached descendants. Use Pi's recorder and runToolCall, not a second ledger.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSessionEvent, AgentToolCall, ExtensionToolContext } from './pi-compat.ts';
import type { PiNestedTools } from './pi-session-compat.ts';
import { bindDescendant, type CallBinding, type ToolCallIds } from './tool-call-identity.ts';
import type { bindToolResults, Promote } from './tool-result-policy.ts';
import { bindNestedCall, nestedBinding } from './tool-scope.ts';
import { appendToolUsage } from './tool-usage.ts';

type ResultMessage = Extract<Extract<AgentSessionEvent, { type: 'message_start' }>['message'], { role: 'toolResult' }>;

type Ledger = { binding: CallBinding; recorder: ReturnType<PiNestedTools['recorder']>; committed?: 'codemode' | 'nested' };
type Parent = { id: string; ledger: Ledger; next: number; permit?: { held: boolean } };
type Child = Parent & { bash?: { context: Parameters<Promote>[1]; parent: string } };

// A session has one FIFO for exclusive child tools. Descendants of the
// current holder inherit the permit instead of waiting on their own parent.
export function bindNestedExecution(pi: PiNestedTools, ids: ToolCallIds,
  results: Pick<ReturnType<typeof bindToolResults>, 'nested' | 'finish'>, applies: () => boolean) {
  const { emit } = pi;
  const roots = new WeakMap<CallBinding, Parent>();
  const scope = new AsyncLocalStorage<Child>();
  let queue = Promise.resolve();
  function root(binding: CallBinding) {
    let parent = roots.get(binding);
    if (!parent) {
      parent = { id: binding.raw, next: 1, ledger: { binding, recorder: pi.recorder() } };
      roots.set(binding, parent);
    }
    return parent;
  }

  function children(ctx: ExtensionToolContext, parent: Parent, parentSignal?: AbortSignal): ExtensionToolContext['executeTool'] {
    const { ledger, id: parentToolCallId } = parent;
    // Bind the original dispatch now, but capture options at invocation like Pi.
    const runChild = bindNestedCall(ctx, ledger.binding, parentToolCallId);
    return async (name, args, { signal, onUpdate } = {}) => runChild(async () => {
      const id = parentToolCallId + '/' + parent.next++;
      const toolCall: AgentToolCall = { type: 'toolCall', id, name, arguments: (args ?? {}) as AgentToolCall['arguments'] };
      const record = ledger.recorder.start(toolCall);
      const identity = { toolCallId: id, toolName: name, parentToolCallId };
      await emit({ type: 'tool_execution_start', ...identity, args: toolCall.arguments });
      const child: Child = { id, ledger, next: 1, permit: parent.permit };
      let release: (() => void) | undefined;
      if (!child.permit?.held && pi.sequential(ctx, name)) {
        const previous = queue;
        const gate = Promise.withResolvers<void>();
        queue = gate.promise;
        await previous;
        // A retained context can outlive the permit it inherited.
        const permit = { held: true };
        child.permit = permit;
        release = () => { permit.held = false; gate.resolve(); };
      }
      const execute = () => pi.execute(ctx, toolCall, parentToolCallId, {
        signal: signal ?? parentSignal,
        onPrepared: name === 'bash' ? context => {
          const { args } = context;
          if (args && typeof args === 'object' && 'background' in args && args.background === true) {
            child.bash = { context, parent: parentToolCallId };
          }
        } : undefined,
        afterToolCall: results.nested(name, parentToolCallId),
        onUpdate: partialResult => {
          onUpdate?.(partialResult);
          return emit({ type: 'tool_execution_update', ...identity, args: toolCall.arguments, partialResult });
        },
      });
      const outcome = await scope.run(child, execute).finally(() => {
        child.bash = undefined;
        release?.();
      });
      results.finish(outcome);
      const { toolCall: _, ...end } = outcome;
      ledger.recorder.finish(record, end.isError, end.isError ? pi.contentText(end.result.content) : '');
      if (end.result.usage) {
        // Pi retains the first subtotal by reference. The extension owns the returned copy.
        const usage = structuredClone(end.result.usage);
        if (ledger.committed) appendToolUsage(pi, usage, ledger.committed);
        else ledger.recorder.addUsage(usage);
      }
      await emit({ type: 'tool_execution_end', ...identity, ...end });
      return outcome;
    });
  }

  const releaseContext = pi.bindContext((ctx, id, signal) => {
    if (!applies()) return;
    const active = scope.getStore();
    const parent = active?.id === id && active.ledger.binding === nestedBinding(ctx.modelRegistry)
      ? active : root(ids.binding(id));
    return children(ctx, parent, signal);
  });
  return {
    // Child calls never occupy Pi's pending model slots. Only their own
    // validated dispatch can transfer the wait, under the original root ID.
    claimBash(id: string) {
      const child = scope.getStore();
      if (!child?.bash || child.id !== id) return;
      const slot = child.bash;
      child.bash = undefined;
      return { ...slot, binding: { raw: id, id: bindDescendant(child.ledger.binding, id) } };
    },
    commit(message: ResultMessage) {
      const ledger = roots.get(ids.binding(message.toolCallId))?.ledger;
      if (!ledger || ledger.committed) return;
      ledger.committed = message.toolName === 'codemode' ? 'codemode' : 'nested';
      const { recorder } = ledger;
      const calls = recorder.snapshot();
      if (calls) message.nestedCalls = calls;
      // Close the subtotal once. Later charges go to independent Pi entries.
      if (recorder.totalUsage) {
        if (message.usage) recorder.addUsage(message.usage);
        message.usage = recorder.totalUsage;
      }
    },
    snapshot(binding: CallBinding) {
      const { recorder } = root(binding).ledger;
      return () => recorder.snapshot();
    },
    dispose() {
      releaseContext();
      scope.disable();
    },
  };
}
