// RPC child dispatch. Pi owns tool selection, validation, permission hooks and
// normalization. A dispatch binding, not an agent turn, owns the child ledger.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  combineUsage, contentText, NestedCallRecorder, publishNestedEvent, runToolCall,
  type AgentSession, type AgentSessionEvent, type ExtensionToolContext, type NestedToolExecutionEvent,
} from './pi-compat.ts';
import type { CallBinding, ToolCallIds } from './tool-call-identity.ts';
import { inToolPhase, nestedExecution, type bindToolResults } from './tool-result-policy.ts';
import { appendToolUsage, type UsageAPI } from './tool-usage.ts';

type Usage = Parameters<NestedCallRecorder['addUsage']>[0];
type ResultMessage = Extract<Extract<AgentSessionEvent, { type: 'message_start' }>['message'], { role: 'toolResult' }>;

export type CallSnapshot = NestedCallRecorder['snapshot'];

class Ledger {
  readonly recorder = new NestedCallRecorder();
  readonly binding: CallBinding;
  private readonly api: UsageAPI;
  private committed?: 'codemode' | 'nested';

  constructor(api: UsageAPI, binding: CallBinding) {
    this.api = api;
    this.binding = binding;
  }

  // The result message is the only commit point, even when the job finishes
  // before its receipt reaches subscribers. Later charges never touch history.
  commit(message: ResultMessage) {
    if (this.committed) return;
    this.committed = message.toolName === 'codemode' ? 'codemode' : 'nested';
    const calls = this.recorder.snapshot();
    if (calls) message.nestedCalls = calls;
    const usage = this.recorder.totalUsage;
    if (usage) message.usage = message.usage ? combineUsage(message.usage, usage) : usage;
  }

  charge(usage: Usage) {
    if (this.committed) appendToolUsage(this.api, usage, this.committed);
    else this.recorder.addUsage(usage);
  }
}

type Parent = { id: string; ledger: Ledger; exclusive: boolean; next: number };

// A session has one FIFO for exclusive child tools. Descendants of the
// current holder inherit the permit instead of waiting on their own parent.
export function bindNestedExecution(session: AgentSession, ids: ToolCallIds,
  results: ReturnType<typeof bindToolResults>, applies: () => boolean) {
  const runner = session.extensionRunner;
  const create = runner.createToolContext;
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
      parent = { id: binding.raw, next: 1, exclusive: false, ledger: new Ledger(api, binding) };
      roots.set(binding, parent);
    }
    return parent;
  }

  async function emit(event: NestedToolExecutionEvent) {
    await runner.emit(event);
    publishNestedEvent(session, event);
  }

  function children(ctx: ExtensionToolContext, parent: Parent, signal?: AbortSignal): ExtensionToolContext['executeTool'] {
    // Read Pi's guarded context on each invocation. A retained context
    // from before reload must fail before publishing a child event.
    return async (name, args, options = {}) => nestedExecution({
      manager: ctx.sessionManager, binding: parent.ledger.binding,
    }, async () => {
      const id = parent.id + '/' + parent.next++;
      const parentToolCallId = parent.id;
      const toolCall = { type: 'toolCall' as const, id, name, arguments: (args ?? {}) as Parameters<typeof runToolCall>[0]['arguments'] };
      const { ledger } = parent;
      const record = ledger.recorder.start(toolCall);
      const identity = { toolCallId: id, toolName: name, parentToolCallId };
      await emit({ type: 'tool_execution_start', ...identity, args: toolCall.arguments });
      const exclusive = !parent.exclusive && (session.agent.toolExecution === 'sequential' ||
        ctx.tools.find(tool => tool.name === name)?.executionMode === 'sequential');
      let permit: PromiseWithResolvers<void> | undefined;
      if (exclusive) {
        const previous = queue;
        permit = Promise.withResolvers<void>();
        queue = permit.promise;
        await previous;
      }
      const child = { id, ledger, next: 1, exclusive: parent.exclusive || exclusive };
      const execute = async () => {
        const { messages, tools } = session.agent.state;
        const assistantMessage = messages.findLast(message => message.role === 'assistant');
        if (!assistantMessage) return {
          toolCall, isError: true, durationMs: undefined,
          result: { content: [{ type: 'text' as const, text: 'No assistant message issued this call' }], details: {}, usage: undefined },
        };
        return runToolCall(toolCall, {
          assistantMessage, context: { messages, tools }, tools: ctx.tools,
          signal: options.signal ?? signal,
          beforeToolCall: ({ args }) => runner.emitToolCall({ type: 'tool_call', ...identity, input: args as Record<string, unknown> }),
          afterToolCall: results.nested(name, parentToolCallId),
          onUpdate: partialResult => {
            options.onUpdate?.(partialResult);
            return emit({ type: 'tool_execution_update', ...identity, args: toolCall.arguments, partialResult });
          },
        });
      };
      const outcome = await scope.run(child, execute).finally(() => permit?.resolve());
      const { result, isError, durationMs } = outcome;
      results.finish(outcome);
      ledger.recorder.finish(record, isError, isError ? contentText(result.content) : '');
      if (result.usage) ledger.charge(structuredClone(result.usage));
      await emit({ type: 'tool_execution_end', ...identity, result, isError, durationMs });
      return outcome;
    });
  }

  const context: typeof create = (id, signal) => {
    const ctx = create.call(runner, id, signal);
    if (!applies()) return ctx;
    const active = inToolPhase() ? scope.getStore() : undefined;
    const parent = active?.id === id ? active : root(ids.binding(id));
    // Keep enumerable fields own for workspace adapters that spread the
    // context, and preserve the non-enumerable live tools getter.
    const fields = Object.getOwnPropertyDescriptors(ctx);
    fields.executeTool.value = children(ctx, parent, signal);
    return Object.create(Object.getPrototypeOf(ctx), fields);
  };
  runner.createToolContext = context;
  return {
    commit(message: ResultMessage) {
      roots.get(ids.binding(message.toolCallId))?.ledger.commit(message);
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
