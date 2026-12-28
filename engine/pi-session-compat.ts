// Only the host composition root imports this binding at runtime. Keep all
// hooks on the admitted session, never on the SDK's shared prototypes.
import { overrideMethods, restoreSlot } from './contracts/instance-methods.ts';
import { stageCustomTurn } from './pi-history-compat.ts';
import { runToolCall, type AgentToolCallOutcome } from '../pi/packages/agent/src/index.ts';
import type {
  ToolExecutionStartEvent, ToolExecutionUpdateEvent, ToolExecutionEndEvent,
} from '../pi/packages/coding-agent/src/index.ts';
import {
  NestedCallRecorder, contentText, type AgentSession, type AgentSessionEvent, type AgentToolCall,
  type ExtensionToolContext, type LoadoutOptions,
} from './pi-compat.ts';

type ChildEvent = (ToolExecutionStartEvent | ToolExecutionUpdateEvent | ToolExecutionEndEvent) & { parentToolCallId: string };

// Bind the original runner once. The host owns ordinals and delayed results,
// not SDK method replacement, tool lookup or the session's event publisher.
export function piNestedTools(session: AgentSession) {
  const { extensionRunner: runner, agent } = session;
  const { runtime } = session.resourceLoader.getExtensions();
  return {
    recorder: () => new NestedCallRecorder(),
    contentText,
    appendUsage(record: Parameters<typeof runtime.appendUsage>[0]) {
      runtime.assertActive();
      runtime.appendUsage(record);
    },
    async emit(event: ChildEvent) {
      await runner.emit(event);
      session['_emit'](event);
    },
    sequential(ctx: ExtensionToolContext, name: string) {
      return agent.toolExecution === 'sequential' || ctx.tools.find(tool => tool.name === name)?.executionMode === 'sequential';
    },
    async execute(ctx: ExtensionToolContext, toolCall: AgentToolCall, parentToolCallId: string,
      { onPrepared, ...options }: Pick<Parameters<typeof runToolCall>[1], 'signal' | 'afterToolCall' | 'onUpdate'> & {
        onPrepared?: (call: Parameters<NonNullable<typeof agent.beforeToolCall>>[0]) => void;
      }): Promise<AgentToolCallOutcome> {
      const { messages, tools } = agent.state;
      const assistantMessage = messages.findLast(message => message.role === 'assistant');
      if (!assistantMessage) return {
        toolCall, isError: true,
        result: { content: [{ type: 'text', text: 'No assistant message issued this call' }], details: {} },
      };
      return runToolCall(toolCall, {
        ...options, assistantMessage, context: { messages, tools }, tools: ctx.tools,
        async beforeToolCall(call, signal) {
          const verdict = await runner.emitToolCall({
            type: 'tool_call', toolName: toolCall.name, toolCallId: toolCall.id, parentToolCallId,
            input: call.args as Record<string, unknown>,
          });
          if (!verdict?.block && !signal?.aborted) onPrepared?.(call);
          return verdict;
        },
      });
    },
    bindContext(bind: (ctx: ExtensionToolContext, id: string, signal?: AbortSignal) => ExtensionToolContext['executeTool'] | undefined) {
      const create = runner.createToolContext;
      const context: typeof create = (id, signal) => {
        const ctx = create.call(runner, id, signal);
        const execute = bind(ctx, id, signal);
        if (!execute) return ctx;
        // Preserve Pi's non-enumerable live tools getter and spreadable fields.
        const fields = Object.getOwnPropertyDescriptors(ctx);
        fields.executeTool.value = execute;
        return Object.create(Object.getPrototypeOf(ctx), fields);
      };
      runner.createToolContext = context;
      return () => { if (runner.createToolContext === context) runner.createToolContext = create; };
    },
  };
}

export type PiNestedTools = ReturnType<typeof piNestedTools>;

export interface LoadoutHooks {
  project(options: LoadoutOptions): void;
  applied(base: Partial<Pick<LoadoutOptions, 'selectedTools' | 'hiddenTools'>>, options: LoadoutOptions): void;
}

export function interceptLoadout(session: AgentSession, hooks: LoadoutHooks) {
  const prepare = session['_preparePromptAndToolLoadout'];
  if (typeof prepare !== 'function') throw new Error('Unsupported Pi Code Mode loadout boundary');
  const context = session.extensionRunner.createCommandContext();
  const intercept: typeof prepare = (options, ...rest) => {
    hooks.project(options);
    const update = prepare.call(session, options, ...rest);
    // The command context returns this runner's live base, not the per-run copy.
    hooks.applied(context.getSystemPromptOptions(), options);
    return update;
  };
  session['_preparePromptAndToolLoadout'] = intercept;
  return () => {
    if (session['_preparePromptAndToolLoadout'] === intercept) session['_preparePromptAndToolLoadout'] = prepare;
  };
}

type QueueBatch = ReturnType<AgentSession['agent']['peekQueuedMessages']>;
export type QueueUpdate = Extract<AgentSessionEvent, { type: 'queue_update' }>;

// Public preflight runs *after* Pi chooses a lane (possibly after awaiting
// auth) and publishes it. Guard all three commit points on this session only.
export function bindPiQueue(session: AgentSession, hooks: {
  start(trigger: Parameters<AgentSession['_startRun']>[0], run: (accepted?: () => void, customTurnId?: string) => Promise<void>): Promise<void>;
  commit(work: () => Promise<void>): Promise<void>;
  allowed(): boolean;
  post(lane: 'steering' | 'followUp', work: () => Promise<void>): Promise<void>;
  drain(lane: 'steering' | 'followUp', poll: () => Promise<QueueBatch>): Promise<QueueBatch>;
  receipt(message: Extract<QueueBatch[number], { role: 'user' }>, end: boolean): string | undefined;
  publish(emit: (event: QueueUpdate) => void, native?: QueueUpdate): void;
  prepared(messages: QueueBatch): QueueBatch;
  ended(): void;
  skipInitialSteer(): boolean;
  isRpc(): boolean;
  replacing(): boolean;
}) {
  const start = session['_startRun'];
  const steer = session['_queueSteer'];
  const followUp = session['_queueFollowUp'];
  const { agent } = session;
  const createLoopConfig = agent['createLoopConfig'];
  const notify = session['_emit'];
  // Validate the pinned surface before replacing the first hook.
  if (![start, steer, followUp, createLoopConfig, notify].every(method => typeof method === 'function') ||
      !Array.isArray(session['_steeringMessages']) || !Array.isArray(session['_followUpMessages'])) {
    throw new Error('Unsupported Pi session input boundary');
  }
  // An attempt may be cancelled while before_agent_start is awaiting.
  const customTurns = new WeakMap<object, string>();
  const startRun: typeof start = (trigger, started) => hooks.start(trigger, (accepted, customTurnId) =>
    hooks.commit(() => {
      // Match by object identity, never by display text or plugin details.
      const message = trigger.messageType === 'custom' ? trigger.message : undefined;
      if (customTurnId) {
        if (!message) throw new Error('Expected a prepared Pi custom trigger');
        customTurns.set(message, customTurnId);
      }
      const run = start.call(session, trigger, () => {
        if (hooks.allowed()) { started?.(); accepted?.(); }
      });
      return message && customTurnId ? run.finally(() => customTurns.delete(message)) : run;
    }));
  const queueSteer: typeof steer = (...args) => hooks.commit(() => hooks.post('steering', () => steer.call(session, ...args)));
  const queueFollowUp: typeof followUp = (...args) => hooks.commit(() => hooks.post('followUp', () => followUp.call(session, ...args)));

  // Pi applies extension edits in place, publishes synchronously and then
  // persists the same user object. Project once, before *any* subscriber.
  const emit = notify.bind(session);
  const publish: typeof notify = event => {
    if (event.type === 'queue_update') return hooks.publish(emit, event);
    if (event.type === 'agent_end') hooks.ended(); // Also retire a batch interrupted by a throwing listener.
    if ((event.type === 'message_start' || event.type === 'message_end') && event.message.role === 'user') {
      const piNRequestId = hooks.receipt(event.message, event.type === 'message_end');
      if (piNRequestId) {
        const envelope = { ...event, piNRequestId };
        return emit(envelope);
      }
    }
    emit(event);
    if (event.type === 'message_end' && event.message.role === 'custom') {
      const id = customTurns.get(event.message);
      if (id) {
        customTurns.delete(event.message);
        stageCustomTurn(session.sessionManager, event.message, id);
      }
    }
  };

  // No public interrupt-without-drain or priority poll. Pi can poll again
  // after an interrupted tool settles. Native loops retain Pi's behavior.
  const prepareLoop: typeof createLoopConfig = options => {
    if (hooks.skipInitialSteer()) options = { ...options, skipInitialSteeringPoll: true };
    const config = createLoopConfig.call(agent, options);
    const signal = agent.signal;
    const rpc = hooks.isRpc();
    // Turn updates can prepend arbitrary Agent messages to the drained
    // batch. Project only that prefix; the context is existing history.
    const prepare = config.prepareNextTurn;
    if (prepare) config.prepareNextTurn = async context => {
      const next = await prepare(context);
      if (!next?.messages?.length) return next;
      const messages = hooks.prepared(next.messages);
      return messages === next.messages ? next : { ...next, messages };
    };
    let skip = options?.skipInitialSteeringPoll;
    for (const key of ['getSteeringMessages', 'getFollowUpMessages'] as const) {
      const poll = config[key];
      const lane = key === 'getSteeringMessages' ? 'steering' : 'followUp';
      if (poll) config[key] = () => {
        if (signal?.aborted && (rpc || hooks.replacing())) return Promise.resolve([]);
        if (lane === 'steering' && skip) {
          skip = false;
          return poll(); // Pi's empty first poll does not consume a label.
        }
        return hooks.drain(lane, poll);
      };
    }
    return config;
  };

  // The public display views are read-only. A selected opening gets its
  // own label for Pi to consume (steering first) and publish at message_start.
  type Label = { lane: 'steering' | 'followUp'; text: string };
  return {
    // All SDK method writes are local to this adapter. Compile the policy
    // first. If Pi refuses a late hook, unwind already installed methods
    // synchronously before another binder or subscriber can observe them.
    install(input: Pick<AgentSession, 'steer' | 'followUp' | 'sendCustomMessage' | 'prompt' | 'clearQueue'>,
      loop: Pick<AgentSession['agent'], 'prompt' | 'continue' | 'steer' | 'followUp' | 'clearSteeringQueue' | 'clearFollowUpQueue'>) {
      const rollback: Array<() => void> = [];
      try {
        rollback.push(overrideMethods(session, input));
        rollback.push(overrideMethods(agent, loop));
        // Private slots must remain explicit typed assignments. A reflective
        // private patch would hide a renamed SDK method from the compiler.
        rollback.push(restoreSlot(session, '_startRun', startRun));
        session['_startRun'] = startRun;
        rollback.push(restoreSlot(session, '_queueSteer', queueSteer));
        session['_queueSteer'] = queueSteer;
        rollback.push(restoreSlot(session, '_queueFollowUp', queueFollowUp));
        session['_queueFollowUp'] = queueFollowUp;
        rollback.push(restoreSlot(session, '_emit', publish));
        session['_emit'] = publish;
        rollback.push(restoreSlot(agent, 'createLoopConfig', prepareLoop));
        agent['createLoopConfig'] = prepareLoop;
      } catch (error) {
        for (const restore of rollback.reverse()) restore();
        throw error;
      }
    },
    sync(change: 'clear' | Label | (Label & { index: number; opening?: string }) |
      { lane: Label['lane']; rejected: readonly string[] } | { lane: Label['lane']; update: QueueUpdate; unread: string[] }) {
      if (change === 'clear') {
        session['_steeringMessages'] = [];
        session['_followUpMessages'] = [];
      } else {
        const labels = change.lane === 'steering' ? session['_steeringMessages'] : session['_followUpMessages'];
        if ('rejected' in change) {
          // Undo the failed append only if no clear replaced that view.
          // Don't call the throwing listener again.
          if (labels === change.rejected) labels.pop();
          return;
        }
        if ('update' in change) {
          // Amend Pi's in-flight snapshot rather than emitting another update.
          labels.splice(0, labels.length, ...change.unread);
          change.update[change.lane] = change.unread;
          return;
        }
        if ('index' in change) {
          if (labels[change.index] === change.text) labels.splice(change.index, 1);
          if (change.opening !== undefined) {
            session['_steeringMessages'].unshift(change.opening);
            return;
          }
        } else labels.push(change.text);
      }
      // Host edits publish a public snapshot through the same pre-fan-out
      // projection as native posts. Never expose the mutable label arrays.
      hooks.publish(emit);
    },
    // Public prompt would expand already transformed input and rerun hooks.
    startUser(prompt: string, images: Parameters<AgentSession['steer']>[1], started: () => void) {
      return session['_startRun']({ messageType: 'user', prompt, images }, started);
    },
  };
}
