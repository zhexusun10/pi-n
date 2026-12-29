// Pi exposes the next batch, not a read-only view of both unread lanes.
// Keep temporary mode changes synchronous, invisible to callers and local to
// this Agent. Only Pi owns the unread objects (including custom messages).
import type { AgentSession, contentText } from './pi-compat.ts';
import type { bindPiQueue, QueueUpdate } from './pi-session-compat.ts';
import { SESSION, type PlannerContext } from './contracts/execution.generated.ts';

type Agent = AgentSession['agent'];
type Modes = Pick<Agent, 'steeringMode' | 'followUpMode'>;
type Lane = ReturnType<Agent['peekQueuedMessages']>;
type LaneName = 'steering' | 'followUp';
export type UserMessage = Extract<Lane[number], { role: 'user' }>;
export type QueueIdentity =
  | { requestId: string; planner: boolean; feedbackId?: never; plannerContext?: PlannerContext; turnId?: never }
  | { feedbackId: string; requestId?: never; planner?: never; plannerContext?: never; turnId?: never }
  | { plannerContext: PlannerContext; requestId?: never; planner?: never; feedbackId?: never; turnId?: never }
  | { turnId: string; requestId?: never; planner?: never; feedbackId?: never; plannerContext?: PlannerContext };

function modes(agent: Modes, steering: Modes['steeringMode'], followUp: Modes['followUpMode']) {
  if (agent.steeringMode !== steering) agent.steeringMode = steering;
  if (agent.followUpMode !== followUp) agent.followUpMode = followUp;
}

function withAll<T>(agent: Agent, both: boolean, read: () => T) {
  const { steeringMode, followUpMode } = agent;
  try {
    modes(agent, 'all', both ? 'all' : followUpMode);
    return read();
  } finally {
    modes(agent, steeringMode, followUpMode);
  }
}

// A label belongs to Pi's own post, not to arbitrary Agent messages. This
// index has no order, copies or counts; only a native peek can prove unread.
type Labels = WeakMap<object, QueueIdentity | undefined>;
const labels = new WeakMap<Agent, Record<LaneName, Labels>>();

// A second host can receive a raw reference before its owner has drained it.
// Share only the need to detach that reference, never a receipt or an owner.
const reserved = new WeakSet<object>();

// Admission knows only identities from acknowledged steers. Run its predicate
// after restoring the modes, even if another message was first in the batch.
export function someUnreadSteer(agent: Agent, matches: (message: object) => boolean): boolean {
  const posted = labels.get(agent);
  const eligible = (item: object) => (!posted || posted.steering.has(item)) && matches(item);
  const batch = agent.peekQueuedMessages();
  if (batch.some(eligible)) return true;
  if (batch.length !== 1 || agent.steeringMode === 'all') return false;
  return withAll(agent, false, () => agent.peekQueuedMessages()).some((item, i) => i > 0 && eligible(item));
}

// Inject the pinned operations: tool admission imports this module without
// loading the session SDK or acquiring an editor for any bound queue.
export type PiQueue = { bindPiQueue: typeof bindPiQueue; contentText: typeof contentText };

export function bindQueueAccess(session: AgentSession, pi: PiQueue, policy: {
  start: Parameters<typeof bindPiQueue>[1]['start'];
  admission: Pick<Parameters<typeof bindPiQueue>[1], 'allowed' | 'commit'>;
  enabled(): boolean;
  isRpc(): boolean;
  skipInitialSteer(): boolean;
  posted(message: UserMessage): QueueIdentity | undefined;
}) {
  const { agent, settingsManager } = session;
  // Reload synchronizes settings before session_start; mode-only rebinds
  // don't. Restore only our own override and never write Pi's settings.
  let batching = false;
  function setRpcMode(rpc: boolean) {
    if (rpc) modes(agent, 'all', 'all');
    else if (batching) modes(agent, settingsManager.getSteeringMode(), settingsManager.getFollowUpMode());
    batching = rpc;
  }

  const steer = agent.steer.bind(agent), followUp = agent.followUp.bind(agent);
  const clear = session.clearQueue.bind(session);
  const text = (item: UserMessage) => pi.contentText(item.content, '');
  const images = (item: UserMessage) => Array.isArray(item.content) ? item.content.filter(part => part.type === 'image') : [];
  const display = (lane: LaneName) => lane === 'steering' ? session.getSteeringMessages() : session.getFollowUpMessages();
  const posted: Record<LaneName, Labels> = { steering: new WeakMap(), followUp: new WeakMap() };
  // Only the batch Pi has already drained, through message_end. A view
  // identifies the label array Pi will edit; a session clear replaces it.
  const delivery = new Map<UserMessage, { identity?: QueueIdentity; view?: readonly string[] }>();
  let interrupt: Promise<void> | undefined;
  const native = pi.bindPiQueue(session, {
    start: policy.start, commit: policy.admission.commit, allowed: policy.admission.allowed, post, drain, receipt, publish,
    prepared: deliver, ended: () => delivery.clear(),
    isRpc: policy.isRpc, skipInitialSteer: policy.skipInitialSteer, replacing: () => !!interrupt,
  });

  const clearSteering = agent.clearSteeringQueue.bind(agent), clearFollowUp = agent.clearFollowUpQueue.bind(agent);
  const clearSteeringQueue = () => { posted.steering = new WeakMap(); clearSteering(); };
  const clearFollowUpQueue = () => { posted.followUp = new WeakMap(); clearFollowUp(); };

  function take(index: Labels, item: object) {
    const identity = index.get(item);
    index.delete(item);
    return identity;
  }
  // Apply only host-owned identity fields. Pi applies even frozen extension
  // replacements in place before notifying subscribers and persisting.
  function stamp(message: UserMessage, identity?: QueueIdentity) {
    Reflect.deleteProperty(message, 'piNRequestId');
    if (identity?.turnId) Object.assign(message, { [SESSION.turnId]: identity.turnId });
    else Reflect.deleteProperty(message, SESSION.turnId);
    const field = SESSION.plannerContext.field;
    if (!identity?.plannerContext) Reflect.deleteProperty(message, field);
    else if (Reflect.get(message, field) !== identity.plannerContext) {
      Object.assign(message, { [field]: Object.freeze(identity.plannerContext) });
    }
    if (!identity?.feedbackId) Reflect.deleteProperty(message, 'piNFeedbackId');
    else if (!('piNFeedbackId' in message) || message.piNFeedbackId !== identity.feedbackId) {
      Object.assign(message, { piNFeedbackId: identity.feedbackId });
    }
    if (!identity?.planner) Reflect.deleteProperty(message, 'piNPlannerSteerId');
    else if (!('piNPlannerSteerId' in message) || message.piNPlannerSteerId !== identity.requestId) {
      Object.assign(message, { piNPlannerSteerId: identity.requestId });
    }
  }
  function open(message: UserMessage, identity?: QueueIdentity, lane?: LaneName) {
    if (!identity && !lane) return;
    reserved.add(message);
    delivery.set(message, { identity, view: lane && display(lane) });
    stamp(message, identity);
  }
  function receipt(message: UserMessage, end: boolean) {
    const identity = delivery.get(message)?.identity;
    if (end) delivery.delete(message);
    else if (!Object.isFrozen(message)) reserved.add(message); // Agent.prompt(string) builds its own user.
    stamp(message, identity);
    return identity?.requestId;
  }

  function tracked(item: UserMessage) {
    // Reopening a branch restores untagged users by reference, without weak marks.
    return reserved.has(item) || 'piNRequestId' in item || 'piNPlannerSteerId' in item || 'piNFeedbackId' in item ||
      SESSION.turnId in item || SESSION.plannerContext.field in item ||
      (!Object.isFrozen(item) && agent.state.messages.includes(item));
  }
  // Keep the original (including Pi's queued-image registration) for its
  // first labelled occurrence only. Detach aliases and their editable blocks
  // at delivery, never at enqueue, or edits would rewrite previous history.
  function deliver(items: Lane, lane?: LaneName, batch?: Labels, count = items.length) {
    let copied = false;
    for (let i = 0; i < count; i++) {
      const item = items[i];
      if (item.role !== 'user') continue;
      if (batch?.has(item)) {
        open(item, take(batch, item), lane);
      } else if (tracked(item)) {
        // Unlike a native drain, a public prompt array belongs to the caller.
        if (!batch && !copied) items = items.slice();
        copied = true;
        const content = typeof item.content === 'string' ? item.content : item.content.map(part => ({ ...part }));
        const copy = { ...item, content };
        stamp(copy);
        items[i] = copy;
      }
      // A raw occurrence can itself be reposted by a subscriber. Preserve
      // immutable SDK references, but never edit mutable history in place.
      if (!Object.isFrozen(items[i])) reserved.add(items[i]);
    }
    return items;
  }
  function promptInput(input: Lane | Lane[number]) {
    return Array.isArray(input) ? deliver(input) : deliver([input])[0];
  }

  // Native polling drains synchronously but returns a promise. Move the
  // matching labels in the same tick: a clear or raw repost before .then
  // cannot recall, acknowledge or inherit an already drained occurrence.
  function drain(lane: LaneName, poll: () => Promise<Lane>) {
    if (!agent.hasQueuedMessages()) return poll();
    let batch = posted[lane];
    if ((lane === 'steering' ? agent.steeringMode : agent.followUpMode) === 'all') {
      posted[lane] = new WeakMap();
    } else {
      // A steer can arrive between the steering and follow-up polls.
      const head = lane === 'steering' ? agent.peekQueuedMessages()[0] : edit((_, later) => later[0]);
      batch = new WeakMap();
      if (head && posted[lane].has(head)) batch.set(head, take(posted[lane], head));
    }
    return poll().then(items => deliver(items, lane, batch));
  }

  // Pi announces the label before posting the object. Only the final enqueue
  // of this synchronous commit belongs to it, not a listener's raw Agent call.
  type Post = { provisional: readonly string[]; item?: UserMessage };
  let posting: Post | undefined;
  function observe(enqueue: Agent['steer']): Agent['steer'] {
    return message => {
      enqueue(message);
      if (posting && message.role === 'user') posting.item = message;
    };
  }
  function post(lane: LaneName, work: () => Promise<void>) {
    const outer = posting, current: Post = { provisional: display(lane) };
    posting = current;
    let task;
    try { task = work(); }
    finally { posting = outer; }
    const { item, provisional } = current;
    if (item) {
      posted[lane].set(item, policy.posted(item));
      reserved.add(item);
      // Both clears replace Pi's display arrays. Restore a provisional
      // label only after its actual message and receipt can be recalled.
      if (provisional !== display(lane)) native.sync({ lane, text: text(item) });
    } else native.sync({ lane, rejected: provisional });
    return task;
  }

  // Pi previews steering OR follow-ups. Narrowing only follow-ups tells
  // multi-item batches apart without comparing objects or moving a sibling.
  function edit<T>(change: (early: Lane, later: Lane) => T, replaceNext = false) {
    let early: Lane = [];
    try {
      const later = withAll(agent, true, () => {
        const batch = agent.peekQueuedMessages();
        if (!batch.length) return [];
        if (batch.length > 1) {
          agent.followUpMode = 'one-at-a-time';
          if (agent.peekQueuedMessages().length === 1) return batch;
          agent.followUpMode = 'all';
        } else {
          // A singleton can even be the same object in both lanes. One
          // extra reference via the original synchronous Agent method
          // distinguishes an empty steering lane. Never publish or keep it.
          steer(batch[0]);
          if (agent.peekQueuedMessages().length === 1) batch.pop();
        }
        clearSteering();
        early = batch;
        return agent.peekQueuedMessages();
      });
      const length = later.length;
      const result = change(early, later);
      if (later.length !== length || (replaceNext && !early.length)) {
        clearFollowUp();
        for (const item of later) followUp(item);
      }
      return result;
    } finally {
      for (const item of early) steer(item);
    }
  }

  // continue from an assistant drains the preview directly, before Pi
  // constructs a loop config. Prepare just that prefix and let Pi drain it.
  const resumeAgent = agent.continue.bind(agent);
  function resume() {
    if (!agent.state.isStreaming && agent.state.messages.at(-1)?.role === 'assistant') {
      const next = agent.peekQueuedMessages();
      if (next.some(item => item.role === 'user')) edit((early, later) => {
        const lane = early.length ? 'steering' : 'followUp';
        deliver(early.length ? early : later, lane, posted[lane], next.length);
      }, true);
    }
    return resumeAgent();
  }

  const clearQueue: AgentSession['clearQueue'] = () => {
    // Preserve Pi's native shape on cancellation. Only an actual edit can
    // issue the RPC removal inventory, including a confirmed empty one.
    if (!policy.admission.allowed()) return { steering: [], followUp: [] };
    if (!policy.enabled()) return clear();
    const remove = (lane: Lane) => {
      const users = lane.filter(item => item.role === 'user');
      if (users.length) lane.splice(0, lane.length, ...lane.filter(item => item.role !== 'user'));
      return users;
    };
    const [early, later] = edit((early, later) => [remove(early), remove(later)]);
    const recall = (items: UserMessage[], lane: LaneName) => items.map(item => ({
      requestId: take(posted[lane], item)?.requestId, text: text(item), images: images(item),
    }));
    const steering = recall(early, 'steering'), followUp = recall(later, 'followUp');
    // Pi's whole-session clear is equivalent only without extension context.
    // Never notify listeners until both lanes and their modes are restored.
    if (agent.hasQueuedMessages()) native.sync('clear');
    else clear();
    return {
      steering: steering.map(item => item.text), followUp: followUp.map(item => item.text), messages: [...steering, ...followUp],
    };
  };

  // Pi posts one fresh object per label. The first occurrence in that lane
  // is the labelled one, even if there are raw aliases in either lane.
  function displayed(items: Lane, lane: LaneName) {
    return new Set(items.filter((item): item is UserMessage => item.role === 'user' && posted[lane].has(item)));
  }

  // Pi already supplies a snapshot for native events. A host-only edit
  // (withdrawal or selective clear) needs its own copies of both views.
  function publish(emit: (event: QueueUpdate) => void, update: QueueUpdate = {
    type: 'queue_update', steering: [...display('steering')], followUp: [...display('followUp')],
  }) {
    if (posting) {
      // The actual enqueue follows publication. If a listener throws, Pi
      // never gets that far: its last raw post must not inherit the label.
      try { return emit(update); }
      finally { delete posting.item; }
    }
    // Pi removes the first equal text, steering first. A raw user has no
    // label, and a steer may arrive after a follow-up drained. Restore both
    // the not-yet-started part of this batch and the actual unread tail.
    const active = agent.state.streamingMessage;
    const view = active?.role === 'user' && delivery.get(active)?.view;
    if (active?.role === 'user' && (!view || (view !== display('steering') && agent.hasQueuedMessages()))) {
      edit((early, later) => {
        for (const lane of ['steering', 'followUp'] as const) {
          const labels = display(lane), unread: string[] = [];
          for (const [item, label] of delivery) if (label.view === labels && item !== active) unread.push(text(item));
          for (const item of displayed(lane === 'steering' ? early : later, lane)) unread.push(text(item));
          if (update[lane].length !== unread.length) native.sync({ lane, update, unread });
        }
      });
    }
    emit(update);
  }

  function select(target: string | UserMessage, action: 'check' | 'withdraw' | UserMessage) {
    const { item, change } = edit((early, later) => {
      for (const lane of ['steering', 'followUp'] as const) {
        const items = lane === 'steering' ? early : later;
        const labelled = [...displayed(items, lane)];
        const label = labelled.findIndex(item =>
          typeof target === 'string' ? posted[lane].get(item)?.requestId === target : item === target);
        if (label < 0) continue;
        const item = labelled[label];
        if (action === 'check') return { item };
        // Drained labels can precede the unread tail and a pending post
        // can follow it. Match the selected label relative to that tail.
        const view = display(lane);
        const index = view.length - labelled.length + label - Number(view === posting?.provisional);
        const change = { lane, index, text: text(item), opening: action === 'withdraw' ? undefined : text(action) };
        items.splice(items.indexOf(item), 1);
        const identity = take(posted[lane], item);
        if (action !== 'withdraw') open(action, identity, 'steering');
        return { item, change };
      }
      throw new Error('This message is no longer queued');
    });
    if (change) native.sync(change);
    return item;
  }

  async function send(requestId: string, prepared: (commit: (opening: UserMessage) => void) => void) {
    // Leave the original in Pi across abort and async preparation. A recall
    // wins until Agent.prompt commits; there is no sibling rollback to race.
    const item = select(requestId, 'check');
    const aborted = interrupt ??= session.abort();
    try { await aborted; }
    finally { if (interrupt === aborted) interrupt = undefined; }
    return policy.admission.commit(() => {
      if (session.isStreaming || agent.state.isStreaming) throw new Error('Another prompt has already started');
      select(item, 'check');
      return native.startUser(text(item), images(item), () => prepared(opening => select(item, opening)));
    });
  }

  return {
    withdraw: (requestId: string) => { select(requestId, 'withdraw'); },
    send, open, promptInput, resume, setRpcMode,
    install(input: Pick<AgentSession, 'steer' | 'followUp' | 'sendCustomMessage' | 'prompt'>,
      loop: Pick<Agent, 'prompt' | 'continue'>) {
      native.install({ ...input, clearQueue }, {
        ...loop, clearSteeringQueue, clearFollowUpQueue, steer: observe(steer), followUp: observe(followUp),
      });
      // Do not publish an unread index for a session Pi refused to bind.
      labels.set(agent, posted);
    },
  };
}
