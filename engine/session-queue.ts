// One admission order and one receipt table per session. No access to jobs,
// tool runners or retries. The session owner supplies their lifecycle callbacks.
import { AsyncLocalStorage } from 'node:async_hooks';
import { bindInputAdmission, bindQueuePolling, contentText, queueDisplay, type AgentSession } from './pi-compat.ts';
import { decodeMailboxFrame, type MailboxAction, type MailboxInput } from './rpc-prompt.ts';
import { bindQueueAccess, setRpcQueueMode, type UserMessage } from './queue-access.ts';
import { bundledGoalRail, goalTask } from './goal.ts';
import type { InputAdmission } from './session-startup.ts';

type Agent = AgentSession['agent'];
type AgentMessage = Parameters<Agent['steer']>[0];
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
export type Transport = 'rpc' | 'mailbox';
interface QueuePolicy {
  admission: InputAdmission;
  transport(): Transport | undefined;
  run(work: () => Promise<void>): Promise<void>;
  isRpc(): boolean;
  steered(message?: object): void;
}

type QueueIdentity = { requestId: string; planner: boolean };
type QueueInput = {
  agent: Agent;
  identity?: QueueIdentity;
  message?: UserMessage;
  direct?: boolean;
  opening?: boolean;
  prioritize?: (label: string) => void;
};
const queueInput = new AsyncLocalStorage<QueueInput | undefined>();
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

export function bindSessionQueue(session: AgentSession, policy: QueuePolicy) {
  const display = queueDisplay(session);
  let replacements = 0;
  const identities = new WeakMap<object, QueueIdentity>();
  // During agent_settled Pi re-enters the public method with the options
  // it received. Give each submission a private copy, even if the caller
  // reuses an options object or supplies none.
  const deferredInputs = new WeakMap<object, { submit: InputAdmission['submit']; input?: QueueInput }>();
  function handoff<T extends object>(options: T, input?: QueueInput): T {
    const copy = { ...options };
    deferredInputs.set(copy, { submit: policy.admission.capture(), input });
    return copy;
  }

  // Pi applies message_end replacements in place before persistence. Keep
  // extension edits to the body and restore only the receipt owned by the
  // original queued object. The transport ID never belongs in a Pi message.
  function restore(original: UserMessage, replacement?: UserMessage) {
    const identity = identities.get(original);
    if (!policy.transport() && !identity) return replacement;
    const expected = identity?.planner ? identity.requestId : undefined;
    const message = replacement ?? original;
    if (!('piNRequestId' in message) && ('piNPlannerSteerId' in message
      ? message.piNPlannerSteerId === expected && expected !== undefined : expected === undefined)) return replacement;
    // A handler may mutate the original or return a frozen replacement.
    const target = replacement ? { ...replacement } : original;
    Reflect.deleteProperty(target, 'piNRequestId');
    if (expected) Object.assign(target, { piNPlannerSteerId: expected });
    else Reflect.deleteProperty(target, 'piNPlannerSteerId');
    return replacement ? target : undefined;
  }

  const { agent } = session;
  const queue = bindQueueAccess(agent);
  const { prompt, continue: resume } = agent;
  const { admission } = policy;
  function identify(input: QueueInput, message: UserMessage) {
    input.message = message;
    const identity = input.identity;
    if (!identity) return;
    identities.set(message, identity);
    if (identity.planner) Object.assign(message, { piNPlannerSteerId: identity.requestId });
  }

  bindInputAdmission(session, {
    allowed: admission.allowed,
    commit: work => admission.commit(() => {
      const input = queueInput.getStore();
      if (input?.agent !== agent || (!input.direct && !session.isStreaming)) return work();
      const { task, item, cleared } = queue.post(work);
      if (item) {
        identify(input, item.message);
        if (cleared) {
          display.restore(item.steering, contentText(item.message.content, ''));
          display.publish();
        }
      }
      return task;
    }),
  });
  // before_agent_start can outlive a rejected bind, even after Pi committed
  // to a run. Unwind it through Pi's finally block so a later queued message
  // cannot keep a cancelled loop polling indefinitely.
  function run(work: () => Promise<void>) {
    return admission.commit(() => policy.run(work));
  }
  const promptAgent = prompt.bind(agent);
  agent.prompt = (input: string | AgentMessage | AgentMessage[], images?: Parameters<Agent['prompt']>[1]) => run(() => {
    if (typeof input === 'string') return promptAgent(input, images);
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
      identify(scope, user);
      scope.prioritize?.(contentText(user.content, ''));
    }
    return promptAgent(input);
  });
  agent.continue = () => run(() => resume.call(agent));

  bindQueuePolling(agent, {
    isRpc: policy.isRpc, replacing: () => replacements > 0,
    skipInitialSteer() {
      const scope = queueInput.getStore();
      if (scope?.agent !== agent || !scope.prioritize || !scope.message) return false;
      delete scope.prioritize;
      return true;
    },
  });
  const { prompt: submit, steer, followUp: later, clearQueue, sendCustomMessage } = session;
  session.followUp = (...args) => admission.submit(
    () => queueInput.run({ agent, direct: true }, () => later.call(session, ...args)), () => 'handled' as const);
  session.steer = (text, images, options) => admission.submit(async () => {
    const input: QueueInput = { agent, direct: true };
    const disposition = await queueInput.run(input, () => steer.call(session, text, images, options));
    if (options?.source === 'rpc' && disposition === 'queued') policy.steered(input.message);
    return disposition;
  }, () => 'handled' as const);
  session.sendCustomMessage = (message, options) => {
    const deferred = options && deferredInputs.get(options);
    return (deferred?.submit ?? admission.submit)(
      () => queueInput.run(undefined, () => sendCustomMessage.call(session, message, handoff(options ?? {}))), () => undefined);
  };
  session.clearQueue = () => {
    if (!admission.allowed()) return { steering: [], followUp: [], messages: [] };
    if (!policy.transport()) return clearQueue.call(session);
    const { steering, followUp, hasCustom } = queue.clearUsers();
    if (!hasCustom) clearQueue.call(session);
    else {
      // Pi's whole-session clear would drop extension context. Update the
      // display only, with the original custom messages already in place.
      for (const early of [true, false]) {
        const labels = early ? session.getSteeringMessages() : session.getFollowUpMessages();
        for (let i = labels.length - 1; i >= 0; i--) display.remove(early, 0, labels[i]);
      }
      display.publish();
    }
    const users = (lane: UserMessage[]) => lane.map(message => ({
      requestId: identities.get(message)?.requestId, text: contentText(message.content, ''),
      images: Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : [],
    }));
    const first = users(steering), later = users(followUp);
    return { steering: first.map(item => item.text), followUp: later.map(item => item.text), messages: [...first, ...later] };
  };
  session.prompt = async (text, options) => {
    // Replay Pi's already prepared options under the original attempt, even
    // if the transport or literal slash source changed during settlement.
    const deferred = options && deferredInputs.get(options);
    const cancelled = () => options?.preflightResult?.('handled');
    if (deferred) return deferred.submit(
      () => queueInput.run(deferred.input, () => submit.call(session, text, options)), cancelled);

    const transport = policy.transport();
    let input: MailboxInput | undefined;
    if (transport === 'mailbox' && options?.source === 'rpc') {
      const frame = decodeMailboxFrame(text);
      if (frame?.kind === 'refresh' || frame?.kind === 'promote') throw new Error('Expected a home draft');
      if (frame?.kind === 'text' || frame?.kind === 'queue') input = frame;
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
    const identity = frame?.kind === 'queue' ? { requestId: frame.requestId, planner: frame.planner } : undefined;
    const input: QueueInput | undefined = identity || options?.streamingBehavior ? { agent, identity } : undefined;
    const prepared: PromptOptions = handoff(options ?? {}, input);
    if (input) {
      const steer = prepared.source === 'rpc' && prepared.streamingBehavior === 'steer';
      const report = prepared.preflightResult;
      prepared.preflightResult = disposition => {
        if (steer && disposition === 'queued') policy.steered(input.message);
        report?.(disposition);
        input.opening = disposition === 'started';
      };
    }
    if (frame?.literal) {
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
      const task = input?.literal ? undefined : goalTask(text, process.env.PI_N_MODE === 'planner');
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

  function select(matches: (item: UserMessage) => boolean, remove: boolean) {
    const next = !remove && queue.peekUser(matches);
    if (next) return next;
    let message: UserMessage | undefined;
    const { steering, followUp } = queue.editUsers(item => {
      if (message || !matches(item)) return false;
      message = item;
      return remove;
    });
    if (!message) throw new Error('This message is no longer queued');
    if (remove) {
      // Drained turns can precede these users in Pi's display. Count from
      // the unread tail to disambiguate equal labels after input transforms.
      const lane = steering.includes(message) ? steering : followUp;
      display.remove(lane === steering, lane.length - 1 - lane.indexOf(message), contentText(message.content, ''));
    }
    return message;
  }

  async function applyAction(action: MailboxAction, options: PromptOptions) {
    const withdraw = action.kind === 'withdraw';
    const message = select(item => identities.get(item)?.requestId === action.requestId, withdraw);
    if (withdraw) {
      display.publish();
      options.preflightResult?.('handled');
      return;
    }
    // Abort and Pi's asynchronous run preparation can fail or outlive this
    // attempt. Leave the original in Pi until the new Agent.prompt commits:
    // no rollback can reorder siblings, overwrite their IDs or undo a recall.
    replacements++;
    try { await session.abort(); }
    finally { replacements--; }
    admission.claim();
    if (session.isStreaming || agent.state.isStreaming) throw new Error('Another prompt has already started');
    // Do not run before_agent_start for a turn withdrawn during abort.
    const selected = (item: UserMessage) => item === message;
    select(selected, false);
    const images = Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : undefined;
    const scope: QueueInput = {
      agent, identity: identities.get(message),
      prioritize(label) {
        select(selected, true);
        // Pi removes the first matching label, steering first. Give this
        // opening its own normalized label, even if a sibling has equal text.
        display.prioritize(label);
        options.preflightResult?.('started');
      },
    };
    const trigger = { messageType: 'user' as const, prompt: contentText(message.content, ''), images };
    await queueInput.run(scope, () => display.start(trigger, () => { scope.opening = true; }));
  }

  return {
    restore, requestId: (message: object) => identities.get(message)?.requestId,
    setRpcMode: (rpc: boolean) => setRpcQueueMode(session, rpc),
  };
}
