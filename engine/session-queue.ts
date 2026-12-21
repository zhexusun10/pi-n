// One admission order and one receipt table per session. No access to jobs,
// tool runners or retries. The session owner supplies their lifecycle callbacks.
import { AsyncLocalStorage } from 'node:async_hooks';
import { bindInputAdmission, bindQueuePolling, contentText, queueDisplay, type AgentSession } from './pi-compat.ts';
import { decodeMailboxFrame, type MailboxInput } from './rpc-prompt.ts';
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

export function bindSessionQueue(session: AgentSession, policy: QueuePolicy) {
  const display = queueDisplay(session);
  let replacements = 0;
  const identities = new WeakMap<object, QueueIdentity>();
  const deferredInputs = new WeakMap<PromptOptions, MailboxInput>();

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
  const { prompt: submit, steer, followUp: later, clearQueue } = session;
  // Direct SDK submissions have no mailbox receipt, including nested
  // submissions made by an input hook while handling a tagged prompt.
  session.followUp = (...args) => admission.submit(
    () => queueInput.run(undefined, () => later.call(session, ...args)), () => 'handled' as const);
  session.clearQueue = () => policy.transport() ? clearUnreadQueue(agent, () => clearQueue.call(session), identities) : clearQueue.call(session);
  session.prompt = async (text, options) => {
    const enabled = !!policy.transport();
    // Pi replays literal slash input as extension text after agent_settled.
    // The preflight callback still belongs to the original RPC steer.
    const input = options?.streamingBehavior === 'steer'
      && (options.source === 'rpc' || (options.preflightResult && watching.has(options.preflightResult)))
      ? { agent } : undefined;
    return admission.submit(() => steerInput.run(input, () => enabled || (options && deferredInputs.has(options))
      ? dispatch(text, options)
      : submit.call(session, text, watchSteer(options))), () => options?.preflightResult?.('handled'));
  };
  session.steer = (text, images, options) => admission.submit(async () => {
    const input: SteerInput | undefined = options?.source === 'rpc' ? { agent } : undefined;
    const disposition = await steerInput.run(input, () =>
      queueInput.run(undefined, () => steer.call(session, text, images, options)));
    if (input && disposition === 'queued') policy.steered(input.message);
    return disposition;
  }, () => 'handled' as const);

  async function markedPrompt(text: string, options?: PromptOptions, frame?: MailboxInput) {
    // Pi may defer a prompt during agent_settled and replay the exact options
    // object. Preserve its identity without tagging caller-owned options.
    options = watchSteer(options);
    if (frame) {
      options = frame.literal ? { ...options, expandPromptTemplates: false, source: 'extension' } : { ...options };
      deferredInputs.set(options, frame);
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
  let preflight: Promise<boolean> | undefined;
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
    const carried = options && deferredInputs.get(options);
    if (options?.source !== 'rpc' || carried) return markedPrompt(text, options, carried);
    const frame = policy.transport() === 'mailbox' ? decodeMailboxFrame(text) : undefined;
    if (frame?.kind === 'refresh' || frame?.kind === 'promote') throw new Error('Expected a home draft');
    const input = frame?.kind === 'text' || frame?.kind === 'queue' ? frame : undefined;
    if (input) text = input.text;
    const action = frame?.kind === 'send' || frame?.kind === 'withdraw' ? frame : undefined;
    // Pi runs RPC input hooks concurrently. Reserve a place before awaiting the
    // previous input, but don't serialize model replies or extension commands.
    const previous = preflight;
    const opening = options.streamingBehavior === undefined;
    if (!action && (opening || input?.kind === 'queue')) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      preflight = promise;
      const finish = (allowNext: boolean) => {
        if (preflight === promise) preflight = undefined;
        resolve(allowNext);
      };
      let allowNext = false;
      try {
        if (previous && !(await previous)) throw new Error('Pi rejected the initial prompt');
        // A rejected opening cancels its waiting steers. An individual steer
        // failing its own preflight must not discard subsequent messages.
        allowNext = !opening;
        const task = input?.literal ? undefined : goalTask(text, process.env.PI_N_MODE === 'planner');
        const command = task === undefined ? undefined : session.extensionRunner.getCommand('goal');
        if (command?.sourceInfo.path === bundledGoalRail) {
          if (!opening || !task) throw new Error('Use /goal <task> in an idle conversation');
          if (options.images?.length) throw new Error('Goal commands cannot include attachments');
          const launch: Goal = { session, original: text, task, started: () => {
            options.preflightResult?.('started');
            finish(true);
          } };
          await goals.run(launch, () => command.handler(task, session.extensionRunner.createCommandContext()));
          if (!launch.run) throw new Error('Goal did not start');
          return await launch.run;
        }
        return await markedPrompt(text, { ...options, preflightResult(disposition) {
          options.preflightResult?.(disposition);
          finish(true);
        } }, input);
      } finally {
        finish(allowNext);
      }
    }
    if (previous && !(await previous)) throw new Error('Pi rejected the initial prompt');
    if (!action) return markedPrompt(text, options, input);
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
