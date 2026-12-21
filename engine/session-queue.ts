// One admission order and one receipt table per session. No access to jobs,
// tool runners or retries. The session owner supplies their lifecycle callbacks.
import { AsyncLocalStorage } from 'node:async_hooks';
import { bindInputAdmission, bindQueuePolling, contentText, queueDisplay, type AgentSession } from './pi-compat.ts';
import { decodeMailboxFrame, type MailboxAction, type MailboxInput } from './rpc-prompt.ts';
import { bundledGoalRail, goalTask } from './goal.ts';
import type { InputAdmission } from './session-startup.ts';

type Agent = AgentSession['agent'];
type AgentMessage = Parameters<Agent['steer']>[0];
type UserMessage = Extract<AgentMessage, { role: 'user' }>;
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
export type Transport = 'rpc' | 'mailbox';
interface QueuePolicy {
  admission: InputAdmission;
  transport(): Transport | undefined;
  run(work: () => Promise<void>): Promise<void>;
  isRpc(): boolean;
  steered(message?: object): void;
}

// Pi's public peek returns one lane, preferring steering. Lift just that
// lane synchronously and restore the modes before invoking any callbacks.
function takeSteering(agent: AgentSession['agent']) {
  const { steeringMode, followUpMode } = agent;
  try {
    agent.steeringMode = agent.followUpMode = 'all';
    const first = agent.peekQueuedMessages();
    agent.clearSteeringQueue();
    const followUp = agent.peekQueuedMessages();
    const same = first.length === followUp.length && first.every((item, i) => item === followUp[i]);
    return { steering: same ? [] : first, followUp };
  } finally {
    agent.steeringMode = steeringMode;
    agent.followUpMode = followUpMode;
  }
}

// The display includes turns already drained into prepareNextTurn. Only
// objects still in the Agent queues can be withdrawn or sent immediately.
export function clearUnreadQueue(agent: AgentSession['agent'], clearDisplayQueue: () => unknown, identities?: WeakMap<object, QueueIdentity>) {
  const { steering, followUp } = takeSteering(agent);
  clearDisplayQueue();
  // Alt+Q recalls user input, not extension-owned control/context messages.
  for (const message of steering) if (message.role !== 'user') agent.steer(message);
  for (const message of followUp) if (message.role !== 'user') agent.followUp(message);
  const text = (messages: typeof steering) => messages.filter(message => message.role === 'user')
    .map(message => contentText(message.content, ''));
  const result = { steering: text(steering), followUp: text(followUp) };
  if (!identities) return result;
  return { ...result, messages: [...steering, ...followUp].filter(message => message.role === 'user').map(message => ({
    requestId: identities.get(message)?.requestId, text: contentText(message.content, ''),
    images: Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : [],
  })) };
}

function takeUnreadQueueItem(agent: AgentSession['agent'], matches: (message: object) => boolean) {
  const { steering, followUp } = takeSteering(agent);
  const find = (lane: typeof steering) => lane.find(message => message.role === 'user' && matches(message));
  const steer = find(steering);
  const message = steer ?? find(followUp);
  for (const queued of steering) if (queued !== message) agent.steer(queued);
  if (message && !steer) {
    agent.clearFollowUpQueue();
    for (const queued of followUp) if (queued !== message) agent.followUp(queued);
  }
  if (message?.role !== 'user') return;
  // Unrendered turns can precede this lane in Pi's display. Count from
  // the unread tail to disambiguate equal labels after input transforms.
  const lane = steer ? steering : followUp;
  const later = lane.slice(lane.indexOf(message) + 1).filter(item => item.role === 'user').length;
  return { message, steering: !!steer, later };
}

// Pair the queued disposition with the exact user object, even with concurrent
// input hooks, rewritten text or no queue identity adapter installed.
type SteerInput = { agent: AgentSession['agent']; message?: object };
const steerInput = new AsyncLocalStorage<SteerInput | undefined>();

type QueueIdentity = { requestId: string; planner: boolean };
type QueueInput = QueueIdentity & {
  agent: AgentSession['agent']; identities: WeakMap<object, QueueIdentity>;
  claimed: boolean; active: boolean; prioritize?: (label: string) => void;
};
const queueInput = new AsyncLocalStorage<QueueInput | undefined>();
type Goal = { session: AgentSession; original: string; task: string; started: () => void; run?: Promise<void> };
const goals = new AsyncLocalStorage<Goal>();

function identify(agent: Agent, message: AgentMessage) {
  const scope = queueInput.getStore();
  if (scope?.active && !scope.claimed && scope.agent === agent && message.role === 'user') {
    scope.identities.set(message, { requestId: scope.requestId, planner: scope.planner });
    // Planner history also replays the saved Pi user message without the
    // RPC event envelope. Never derive its identity from rendered text.
    if (scope.planner) Object.assign(message, { piNPlannerSteerId: scope.requestId });
    scope.claimed = true;
  }
}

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
  const deferredInputs = new WeakMap<object, { submit: InputAdmission['submit']; frame?: MailboxInput }>();
  function handoff<T extends object>(options: T, frame?: MailboxInput): T {
    const copy = { ...options };
    deferredInputs.set(copy, { submit: policy.admission.capture(), frame });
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

  // A queued RPC steer transfers the current waits whether or not the host
  // uses queue identity tags. Pi can defer prompt() and replay the same callback.
  const watching = new WeakSet<NonNullable<PromptOptions['preflightResult']>>();
  function watchSteer(options?: PromptOptions): PromptOptions | undefined {
    if (options?.source !== 'rpc' || options.streamingBehavior !== 'steer') return options;
    const report = options.preflightResult;
    if (report && watching.has(report)) return options;
    const preflightResult: NonNullable<PromptOptions['preflightResult']> = disposition => {
      if (disposition === 'queued') policy.steered(steerInput.getStore()?.message);
      report?.(disposition);
    };
    watching.add(preflightResult);
    return { ...options, preflightResult };
  }

  const agent = session.agent;
  const { prompt, continue: resume, followUp, steer: enqueue } = agent;
  const { admission } = policy;
  bindInputAdmission(session, admission);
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
    if (scope?.active && scope.agent === agent && user) {
      identify(agent, user);
      scope.prioritize?.(contentText(user.content, ''));
    }
    return promptAgent(input);
  });
  agent.continue = () => run(() => resume.call(agent));

  bindQueuePolling(agent, {
    isRpc: policy.isRpc, replacing: () => replacements > 0,
    skipInitialSteer() {
      const scope = queueInput.getStore();
      if (!scope?.active || scope.agent !== agent || !scope.prioritize || !scope.claimed) return false;
      delete scope.prioritize;
      return true;
    },
  });
  agent.followUp = message => {
    identify(agent, message);
    followUp.call(agent, message);
  };
  agent.steer = message => {
    identify(agent, message);
    enqueue.call(agent, message);
    const input = steerInput.getStore();
    if (input?.agent === agent && message.role === 'user') input.message = message;
  };
  const { prompt: submit, steer, followUp: later, clearQueue, sendCustomMessage } = session;
  // Direct SDK submissions have no mailbox receipt, including nested
  // submissions made by an input hook while handling a tagged prompt.
  session.followUp = (...args) => admission.submit(
    () => queueInput.run(undefined, () => later.call(session, ...args)), () => 'handled' as const);
  session.sendCustomMessage = (message, options) => {
    const deferred = options && deferredInputs.get(options);
    return (deferred?.submit ?? admission.submit)(
      () => sendCustomMessage.call(session, message, handoff(options ?? {})), () => undefined);
  };
  session.clearQueue = () => policy.transport() ? clearUnreadQueue(agent, () => clearQueue.call(session), identities) : clearQueue.call(session);
  session.prompt = async (text, options) => {
    // Pi replays literal slash input as extension text after agent_settled.
    // The preflight callback still belongs to the original RPC steer.
    const input = options?.streamingBehavior === 'steer'
      && (options.source === 'rpc' || (options.preflightResult && watching.has(options.preflightResult)))
      ? { agent } : undefined;
    const deferred = options && deferredInputs.get(options);
    // Pi replays a prepared input. Only the original caller goes through
    // transport decoding, command selection and ordering.
    return (deferred?.submit ?? admission.submit)(
      () => steerInput.run(input, () => deferred || !policy.transport()
        ? markedPrompt(text, options, deferred?.frame) : dispatch(text, options)),
      () => options?.preflightResult?.('handled'));
  };
  session.steer = (text, images, options) => admission.submit(async () => {
    const input: SteerInput | undefined = options?.source === 'rpc' ? { agent } : undefined;
    const disposition = await steerInput.run(input, () =>
      queueInput.run(undefined, () => steer.call(session, text, images, options)));
    if (input && disposition === 'queued') policy.steered(input.message);
    return disposition;
  }, () => 'handled' as const);

  async function markedPrompt(text: string, options?: PromptOptions, frame?: MailboxInput) {
    options = handoff(watchSteer(options) ?? {}, frame);
    if (frame?.literal) {
      options.expandPromptTemplates = false;
      options.source = 'extension';
    }
    const scope = frame?.kind === 'queue' ? {
      agent: session.agent, identities, requestId: frame.requestId, planner: frame.planner, claimed: false, active: true,
    } : undefined;
    try {
      await queueInput.run(scope, () => submit.call(session, text, options));
    } finally {
      if (scope) scope.active = false;
    }
  }
  const inOrder = orderRpcInputs(admission);

  // pi-goal-rail launches a nested, fire-and-forget sendUserMessage. Bind the
  // RPC receipt to that actual turn, including auth errors and queue ordering.
  async function dispatch(text: string, options?: PromptOptions) {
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
    const frame = policy.transport() === 'mailbox' ? decodeMailboxFrame(text) : undefined;
    if (frame?.kind === 'refresh' || frame?.kind === 'promote') throw new Error('Expected a home draft');
    const input = frame?.kind === 'text' || frame?.kind === 'queue' ? frame : undefined;
    if (input) text = input.text;
    const action = frame?.kind === 'send' || frame?.kind === 'withdraw' ? frame : undefined;
    const order = !action && options.streamingBehavior === undefined ? 'opening'
      : input?.kind === 'queue' ? 'queued' : 'waitOnly';
    return inOrder(order, async release => {
      if (action) return applyAction(action, options);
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

  async function applyAction(action: MailboxAction, options: PromptOptions) {
    const { requestId } = action;
    const picked = takeUnreadQueueItem(session.agent, message => identities.get(message)?.requestId === requestId);
    if (!picked) throw new Error('This message is no longer queued');
    const { message, steering, later } = picked;
    const promptText = contentText(message.content, '');
    display.remove(steering, later, promptText);
    if (action.kind === 'withdraw') {
      display.publish();
      options.preflightResult?.('handled');
      return;
    }
    let started = false;
    try {
      replacements++;
      try { await session.abort(); }
      finally { replacements--; }
      // The input has already passed hooks/templates. Start it as the opening
      // turn after abort, retaining its original identity and the other queues.
      const images = Array.isArray(message.content) ? message.content.filter(part => part.type === 'image') : undefined;
      const scope: QueueInput = {
        agent: session.agent, identities, requestId, claimed: false, active: true,
        planner: identities.get(message)!.planner,
        // Pi consumes the first equal display label at message_start, steering
        // first. Give the selected turn its own normalized label so delivery
        // cannot remove a different pending message with identical text.
        prioritize: display.prioritize,
      };
      try {
        await queueInput.run(scope, () => display.start({ messageType: 'user', prompt: promptText, images }, () => {
          started = true;
          options.preflightResult?.('started');
        }));
      } finally { scope.active = false; }
    } catch (error) {
      if (!started) {
        if (steering) session.agent.steer(message);
        else session.agent.followUp(message);
        display.restore(steering, promptText);
        display.publish();
      }
      throw error;
    }
  }

  return { restore, requestId: (message: object) => identities.get(message)?.requestId };
}
