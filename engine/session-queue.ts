// One admission order per session. No access to the lanes, jobs,
// tool runners or retries. The session owner supplies their lifecycle callbacks.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession } from './pi-compat.ts';
import { continuationMessage, type openingAdmission } from './execution-host.ts';
import { decodeMailboxFrame, type MailboxAction, type MailboxInput } from './rpc-prompt.ts';
import { bindQueueAccess, type PiQueue, type QueueIdentity, type UserMessage } from './queue-access.ts';
import { bundledGoalRail, goalTask } from './goal.ts';
import type { InputAdmission } from './session-startup.ts';

type Agent = AgentSession['agent'];
type AgentMessage = Parameters<Agent['steer']>[0];
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
export type Transport = 'rpc' | 'literal-rpc' | 'mailbox';
interface QueuePolicy {
  admission: InputAdmission;
  opening: ReturnType<typeof openingAdmission>;
  transport(): Transport | undefined;
  run(work: () => Promise<void>): Promise<void>;
  isRpc(): boolean;
  steered(message?: object): void;
}

type QueueInput = {
  agent: Agent;
  identity?: QueueIdentity;
  // Only Pi's unread lane should keep a steer alive until acknowledgement.
  message?: WeakRef<UserMessage>;
  opening?: boolean;
  priority?: (user: UserMessage) => void;
};
const queueInput = new AsyncLocalStorage<QueueInput | undefined>();

// Either Pi posts a new label or it prepares an opening. Once handed off,
// even a callback retaining this input scope cannot issue another receipt.
function claimIdentity(input: QueueInput) {
  const { identity } = input;
  delete input.identity;
  return identity;
}

type Goal = { session: AgentSession; original: string; task: string; started: () => void; run?: Promise<void> };
const goals = new AsyncLocalStorage<Goal>();

// Order just the RPC input checks. Once Pi accepts an input the next one can
// proceed while the model is still running. Controls and native RPC steers
// wait for earlier checks without taking a slot of their own.
function orderRpcInputs(admission: InputAdmission) {
  let tail: Promise<boolean> | undefined;
  return async (order: 'opening' | 'queued' | 'waitOnly', submit: (accepted: () => void) => Promise<void>) => {
    const previous = tail;
    let slot = order === 'waitOnly' ? undefined : Promise.withResolvers<boolean>();
    if (slot) tail = slot.promise;
    const ready = previous ? await previous : true;
    const opening = order === 'opening';
    let unclaim: (() => void) | undefined;
    function finish(allowNext: boolean) {
      if (!slot) return;
      unclaim?.();
      if (tail === slot.promise) tail = undefined;
      slot.resolve(allowNext);
      slot = undefined;
    }
    const accept = () => finish(true);
    const reject = () => finish(ready && !opening);
    try {
      // Only the head can release its slot. A cancelled waiter must not
      // let anyone jump ahead of a still-valid input.
      unclaim = admission.claim(slot && reject);
      // Steers depend on their opening. A new opening only needs to wait
      // for its predecessor to finish, even if that predecessor failed.
      if (!opening && !ready) throw new Error('Pi rejected the initial prompt');
      await submit(accept);
      // A successful return without a receipt means Pi deferred the input
      // during agent_settled. It owns delivery order and the eventual receipt.
      accept();
    } catch (error) {
      reject();
      throw error;
    }
  };
}

export function bindSessionQueue(session: AgentSession, pi: PiQueue, policy: QueuePolicy) {
  // During agent_settled Pi re-enters the public method with the options
  // it received. Give each submission a private copy, even if the caller
  // reuses an options object or supplies none.
  const deferredInputs = new WeakMap<object, { submit: InputAdmission['submit']; input?: QueueInput }>();
  function handoff<T extends object>(options: T, input?: QueueInput): T {
    const copy = { ...options };
    deferredInputs.set(copy, { submit: policy.admission.capture(), input });
    return copy;
  }

  const { agent } = session;
  const { admission } = policy;
  const queue = bindQueueAccess(session, pi, {
    admission, enabled: () => !!policy.transport(), isRpc: policy.isRpc,
    posted(message) {
      const input = queueInput.getStore();
      if (input?.agent !== agent) return;
      input.message = new WeakRef(message);
      return claimIdentity(input);
    },
    skipInitialSteer() {
      const scope = queueInput.getStore();
      if (scope?.agent !== agent || !scope.priority || scope.opening) return false;
      delete scope.priority;
      return true;
    },
  });
  // before_agent_start can outlive a rejected bind, even after Pi committed
  // to a run. Unwind it through Pi's finally block so a later queued message
  // cannot keep a cancelled loop polling indefinitely.
  function run(work: () => Promise<void>) {
    return admission.commit(() => policy.run(work));
  }
  const promptAgent = agent.prompt.bind(agent);
  const prompt: Agent['prompt'] = (input: string | AgentMessage | AgentMessage[], images?: Parameters<Agent['prompt']>[1]) => run(() => {
    if (typeof input === 'string') return promptAgent(input, images);
    if (agent.state.isStreaming) return promptAgent(input); // Pi rejects before touching the active batch.
    input = queue.promptInput(input);
    const user = Array.isArray(input) ? input.find(message => message.role === 'user')
      : input.role === 'user' ? input : undefined;
    // Preserve the original /goal command for history. Only the task goes
    // into the provider context, including on later turns.
    const goal = goals.getStore();
    if (goal?.original && goal.session === session && Array.isArray(input)) {
      if (user && Array.isArray(user.content) && user.content[0]?.type === 'text' && user.content[0].text === goal.task) {
        user.content[0].text = goal.original;
        Object.assign(user, { piNGoal: true });
      }
      goal.original = '';
    }
    const scope = queueInput.getStore();
    // Only Pi's prepared opening can inherit a receipt. A raw Agent call
    // from an input hook or a failed preparation cannot claim it.
    if (scope?.agent === agent && scope.opening && user) {
      scope.opening = false;
      if (scope.priority) scope.priority(user);
      else queue.open(user, claimIdentity(scope));
    }
    return promptAgent(input);
  });


  const { prompt: submit, steer, followUp: later, sendCustomMessage } = session;
  const followUp: AgentSession['followUp'] = (...args) => admission.submit(
    () => queueInput.run(undefined, () => later.call(session, ...args)), () => 'handled' as const);
  const postSteer: AgentSession['steer'] = (text, images, options) => admission.submit(async () => {
    const input: QueueInput = { agent };
    const disposition = await queueInput.run(input, () => steer.call(session, text, images, options));
    if (options?.source === 'rpc' && disposition === 'queued') policy.steered(input.message?.deref());
    return disposition;
  }, () => 'handled' as const);
  const postCustom: AgentSession['sendCustomMessage'] = (message, options) => {
    const deferred = options && deferredInputs.get(options);
    return (deferred?.submit ?? admission.submit)(
      () => queueInput.run(undefined, () => sendCustomMessage.call(session, message, handoff(options ?? {}))), () => undefined);
  };
  const postPrompt: AgentSession['prompt'] = async (text, options) => {
    // Replay Pi's already prepared options under the original attempt, even
    // if the transport or literal slash source changed during settlement.
    const deferred = options && deferredInputs.get(options);
    const cancelled = () => options?.preflightResult?.('handled');
    if (deferred) return deferred.submit(
      () => queueInput.run(deferred.input, () => submit.call(session, text, options)), cancelled);

    const transport = policy.transport();
    let input: MailboxInput | undefined;
    if (transport === 'literal-rpc' && options?.source === 'rpc') {
      // The host supplies the literal flag. Never decode peer text as a mailbox frame.
      input = { kind: 'text', text, literal: true };
    } else if (transport === 'mailbox' && options?.source === 'rpc') {
      const frame = decodeMailboxFrame(text);
      if (frame?.kind === 'refresh' || frame?.kind === 'promote') throw new Error('Expected a home draft');
      if (frame?.kind === 'continue') {
        const role = policy.opening.resume(!!options.streamingBehavior, !!options.images?.length);
        return admission.commit(() => inOrder('opening', async release => {
          if (!session.isIdle) throw new Error('Expected an idle session for continuation');
          const message = continuationMessage(role);
          // Acknowledge the actual run, not just receipt of the control.
          let started = false;
          const unsubscribe = session.subscribe(event => {
            if (event.type !== 'agent_start' || started) return;
            started = true;
            options.preflightResult?.('started');
            release();
          });
          try {
            await session.sendCustomMessage(message, { triggerTurn: true });
            if (!started) throw new Error('Continuation did not start');
          } finally { unsubscribe(); }
        }));
      }
      if (!frame || 'text' in frame) {
        policy.opening.prompt(frame?.kind === 'feedback' ? frame.deliveryId : undefined, !!options.streamingBehavior);
      }
      if (frame?.kind === 'text' || frame?.kind === 'queue' || frame?.kind === 'feedback') input = frame;
      else if (frame) {
        // For a withdrawal, 'handled' certifies actual removal. Propagate
        // cancellation to Pi's RPC error path, even while awaiting preflight.
        return admission.commit(() => queueInput.run(undefined, () =>
          inOrder('waitOnly', () => applyAction(frame, options))));
      }
    }
    return admission.submit(() => queueInput.run(undefined, () =>
      transport ? dispatch(text, options, input) : markedPrompt(text, options)), cancelled);
  };

  function markedPrompt(text: string, options?: PromptOptions, frame?: MailboxInput) {
    const identity = frame?.kind === 'queue' ? { requestId: frame.requestId, planner: frame.planner }
      : frame?.kind === 'feedback' ? { feedbackId: frame.deliveryId } : undefined;
    const input: QueueInput | undefined = identity || options?.streamingBehavior ? { agent, identity } : undefined;
    const prepared: PromptOptions = handoff(options ?? {}, input);
    if (input) {
      const steer = prepared.source === 'rpc' && prepared.streamingBehavior === 'steer';
      const report = prepared.preflightResult;
      prepared.preflightResult = disposition => {
        if (steer && disposition === 'queued') policy.steered(input.message?.deref());
        report?.(disposition);
        input.opening = disposition === 'started';
      };
    }
    if (frame?.kind === 'feedback' || frame?.literal) {
      prepared.expandPromptTemplates = false;
      prepared.source = 'extension';
    }
    return queueInput.run(input, () => submit.call(session, text, prepared));
  }
  const inOrder = orderRpcInputs(admission);

  // pi-goal-rail launches a nested, fire-and-forget sendUserMessage. Bind the
  // RPC receipt to that actual turn, including auth errors and queue ordering.
  async function dispatch(text: string, options?: PromptOptions, input?: MailboxInput) {
    const goal = goals.getStore();
    if (goal?.session === session && !goal.run && options?.source === 'extension' && text === goal.task) {
      goal.run = markedPrompt(text, { ...options, preflightResult(disposition) {
        if (disposition !== 'started') throw new Error('Goal did not start');
        goal.started();
      } });
      // The outer RPC owns this promise; don't also emit a send_user_message error.
      return;
    }
    if (options?.source !== 'rpc') return markedPrompt(text, options);
    if (input) text = input.text;
    const order = options.streamingBehavior === undefined ? 'opening' : input?.kind === 'queue' ? 'queued' : 'waitOnly';
    return inOrder(order, async release => {
      if (order === 'waitOnly') return markedPrompt(text, options, input);
      const preflightResult: NonNullable<PromptOptions['preflightResult']> = disposition => {
        options.preflightResult?.(disposition);
        release();
      };
      const task = input?.kind === 'feedback' || input?.literal ? undefined : goalTask(text, process.env.PI_N_MODE === 'planner');
      const command = task === undefined ? undefined : session.extensionRunner.getCommand('goal');
      if (command?.sourceInfo.path !== bundledGoalRail) return markedPrompt(text, { ...options, preflightResult }, input);
      if (order !== 'opening' || !task) throw new Error('Use /goal <task> in an idle conversation');
      if (options.images?.length) throw new Error('Goal commands cannot include attachments');
      const launch: Goal = { session, original: text, task, started: () => preflightResult('started') };
      await goals.run(launch, () => command.handler(task, session.extensionRunner.createCommandContext()));
      if (!launch.run) throw new Error('Goal did not start');
      await launch.run;
    });
  }

  async function applyAction(action: MailboxAction, options: PromptOptions) {
    if (action.kind === 'withdraw') {
      queue.withdraw(action.requestId);
      options.preflightResult?.('handled');
      return;
    }
    const input: QueueInput = { agent };
    await queueInput.run(input, () => queue.send(action.requestId, commit => {
      input.opening = true;
      input.priority = user => {
        commit(user);
        options.preflightResult?.('started');
      };
    }));
  }

  return {
    setRpcMode: queue.setRpcMode,
    install: () => queue.install(
      { followUp, steer: postSteer, sendCustomMessage: postCustom, prompt: postPrompt },
      { prompt, continue: () => run(queue.resume) },
    ),
  };
}
