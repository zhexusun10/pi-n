// Pi's NestedToolCallRunner.takeRecord() deletes the caller's scope (including
// its next ordinal). RPC needs both a receipt snapshot and a live recorder for
// detached descendants. Use Pi's recorder and runToolCall, not a second ledger.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  contentText, NestedCallRecorder, nestedEventPublisher, runToolCall,
  type AgentSession, type AgentSessionEvent, type AgentToolCall, type AgentToolCallOutcome, type ExtensionToolContext,
} from './pi-compat.ts';
import type { CallBinding, ToolCallIds } from './tool-call-identity.ts';
import { nestedBinding, nestedExecution, type bindToolResults } from './tool-result-policy.ts';
import { appendToolUsage, type UsageAPI } from './tool-usage.ts';

type ResultMessage = Extract<Extract<AgentSessionEvent, { type: 'message_start' }>['message'], { role: 'toolResult' }>;
export type CallSnapshot = NestedCallRecorder['snapshot'];

type Ledger = { binding: CallBinding; recorder: NestedCallRecorder; committed?: 'codemode' | 'nested' };
type Parent = { id: string; ledger: Ledger; next: number; permit?: { held: boolean } };

// A session has one FIFO for exclusive child tools. Descendants of the
// current holder inherit the permit instead of waiting on their own parent.
export function bindNestedExecution(session: AgentSession, ids: ToolCallIds,
  results: ReturnType<typeof bindToolResults>, applies: () => boolean) {
  const { extensionRunner: runner, agent } = session;
  const create = runner.createToolContext;
  const emit = nestedEventPublisher(session);
  // Capture this runner's public extension actions. A late result must never
  // look up a replacement session or bypass Pi's entry_appended event.
  const { runtime } = session.resourceLoader.getExtensions();
  const api: UsageAPI = { appendUsage(record) {
    runtime.assertActive();
    runtime.appendUsage(record);
  } };
  const roots = new WeakMap<CallBinding, Parent>();
  const scope = new AsyncLocalStorage<Parent>();
  let queue = Promise.resolve();
  function root(binding: CallBinding) {
    let parent = roots.get(binding);
    if (!parent) {
      parent = { id: binding.raw, next: 1, ledger: { binding, recorder: new NestedCallRecorder() } };
      roots.set(binding, parent);
    }
    return parent;
  }

  function children(ctx: ExtensionToolContext, parent: Parent, parentSignal?: AbortSignal): ExtensionToolContext['executeTool'] {
    const { ledger, id: parentToolCallId } = parent;
    // Like Pi's executeTool, capture options at invocation, but read the live
    // guarded context so a stale caller fails before publishing a child event.
    return async (name, args, { signal, onUpdate } = {}) => nestedExecution({
      manager: ctx.sessionManager, binding: ledger.binding,
    }, async () => {
      const id = parentToolCallId + '/' + parent.next++;
      const toolCall: AgentToolCall = { type: 'toolCall', id, name, arguments: (args ?? {}) as AgentToolCall['arguments'] };
      const record = ledger.recorder.start(toolCall);
      const identity = { toolCallId: id, toolName: name, parentToolCallId };
      await emit({ type: 'tool_execution_start', ...identity, args: toolCall.arguments });
      const child = { id, ledger, next: 1, permit: parent.permit };
      let release: (() => void) | undefined;
      if (!child.permit?.held && (agent.toolExecution === 'sequential' ||
          ctx.tools.find(tool => tool.name === name)?.executionMode === 'sequential')) {
        const previous = queue;
        const gate = Promise.withResolvers<void>();
        queue = gate.promise;
        await previous;
        // A retained context can outlive the permit it inherited.
        const permit = { held: true };
        child.permit = permit;
        release = () => { permit.held = false; gate.resolve(); };
      }
      const execute = async (): Promise<AgentToolCallOutcome> => {
        const { messages, tools } = agent.state;
        const assistantMessage = messages.findLast(message => message.role === 'assistant');
        if (!assistantMessage) return {
          toolCall, isError: true,
          result: { content: [{ type: 'text', text: 'No assistant message issued this call' }], details: {} },
        };
        return runToolCall(toolCall, {
          assistantMessage, context: { messages, tools }, tools: ctx.tools,
          signal: signal ?? parentSignal,
          beforeToolCall: ({ args }) => runner.emitToolCall({ type: 'tool_call', ...identity, input: args as Record<string, unknown> }),
          afterToolCall: results.nested(name, parentToolCallId),
          onUpdate: partialResult => {
            onUpdate?.(partialResult);
            return emit({ type: 'tool_execution_update', ...identity, args: toolCall.arguments, partialResult });
          },
        });
      };
      const outcome = await scope.run(child, execute).finally(release);
      results.finish(outcome);
      const { toolCall: _, ...end } = outcome;
      ledger.recorder.finish(record, end.isError, end.isError ? contentText(end.result.content) : '');
      if (end.result.usage) {
        // Pi retains the first subtotal by reference. The extension owns the returned copy.
        const usage = structuredClone(end.result.usage);
        if (ledger.committed) appendToolUsage(api, usage, ledger.committed);
        else ledger.recorder.addUsage(usage);
      }
      await emit({ type: 'tool_execution_end', ...identity, ...end });
      return outcome;
    });
  }

  const context: typeof create = (id, signal) => {
    const ctx = create.call(runner, id, signal);
    if (!applies()) return ctx;
    const active = scope.getStore();
    const parent = active?.id === id && active.ledger.binding === nestedBinding(session.sessionManager)
      ? active : root(ids.binding(id));
    // Keep enumerable fields own for workspace adapters that spread the
    // context, and preserve the non-enumerable live tools getter.
    const fields = Object.getOwnPropertyDescriptors(ctx);
    fields.executeTool.value = children(ctx, parent, signal);
    return Object.create(Object.getPrototypeOf(ctx), fields);
  };
  runner.createToolContext = context;
  return {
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
    snapshot(binding: CallBinding): CallSnapshot {
      const { recorder } = root(binding).ledger;
      return () => recorder.snapshot();
    },
    dispose() {
      if (runner.createToolContext === context) runner.createToolContext = create;
      scope.disable();
    },
  };
}
