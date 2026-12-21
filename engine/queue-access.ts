// Pi exposes the next batch, not a read-only view of both unread lanes.
// Keep temporary mode changes synchronous, invisible to callers and local to
// this Agent. Only Pi owns the unread objects (including custom messages).
import type { AgentSession, bindPiQueue, contentText } from './pi-compat.ts';

type Agent = AgentSession['agent'];
type Modes = Pick<Agent, 'steeringMode' | 'followUpMode'>;
type Lane = ReturnType<Agent['peekQueuedMessages']>;
type LaneName = 'steering' | 'followUp';
export type UserMessage = Extract<Lane[number], { role: 'user' }>;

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
const labels = new WeakMap<Agent, WeakMap<object, LaneName>>();

// Admission knows only identities from acknowledged steers. Run its predicate
// after restoring the modes, even if another message was first in the batch.
export function someUnreadSteer(agent: Agent, matches: (message: object) => boolean): boolean {
  const posted = labels.get(agent);
  const eligible = (item: object) => (!posted || posted.get(item) === 'steering') && matches(item);
  const batch = agent.peekQueuedMessages();
  if (batch.some(eligible)) return true;
  if (batch.length !== 1 || agent.steeringMode === 'all') return false;
  return withAll(agent, false, () => agent.peekQueuedMessages()).some((item, i) => i > 0 && eligible(item));
}

// Inject the pinned operations: tool admission imports this module without
// loading the session SDK or acquiring an editor for any bound queue.
type Pi = { bindPiQueue: typeof bindPiQueue; contentText: typeof contentText };

export function bindQueueAccess(session: AgentSession, pi: Pi, policy: {
  admission: Pick<Parameters<typeof bindPiQueue>[1], 'allowed' | 'commit'>;
  enabled(): boolean;
  isRpc(): boolean;
  skipInitialSteer(): boolean;
  posted(message: UserMessage): void;
  requestId(message: UserMessage): string | undefined;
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
  function newLabels() {
    const index = new WeakMap<object, LaneName>();
    labels.set(agent, index);
    return index;
  }
  let posted = newLabels();
  let interrupt: Promise<void> | undefined;
  const native = pi.bindPiQueue(session, {
    commit: policy.admission.commit, allowed: policy.admission.allowed, post,
    isRpc: policy.isRpc, skipInitialSteer: policy.skipInitialSteer, replacing: () => !!interrupt,
  });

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
  agent.steer = observe(steer);
  agent.followUp = observe(followUp);
  function post(lane: LaneName, work: () => Promise<void>) {
    const outer = posting, current: Post = { provisional: display(lane) };
    posting = current;
    let task;
    try { task = work(); }
    finally { posting = outer; }
    const { item, provisional } = current;
    if (item) {
      posted.set(item, lane);
      policy.posted(item);
      // Both clears replace Pi's display arrays. Restore a provisional
      // label only after its actual message and receipt can be recalled.
      if (provisional !== display(lane)) native.sync({ lane, text: text(item) });
    }
    return task;
  }

  // Pi previews steering OR follow-ups. Narrowing only follow-ups tells
  // multi-item batches apart without comparing objects or moving a sibling.
  function edit<T>(change: (early: Lane, later: Lane) => T) {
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
        agent.clearSteeringQueue();
        early = batch;
        return agent.peekQueuedMessages();
      });
      const length = later.length;
      const result = change(early, later);
      if (later.length !== length) {
        agent.clearFollowUpQueue();
        for (const item of later) followUp(item);
      }
      return result;
    } finally {
      for (const item of early) steer(item);
    }
  }

  session.clearQueue = () => {
    if (!policy.admission.allowed()) return { steering: [], followUp: [], messages: [] };
    if (!policy.enabled()) {
      posted = newLabels();
      return clear();
    }
    const remove = (lane: Lane) => {
      const users = lane.filter(item => item.role === 'user');
      if (users.length) lane.splice(0, lane.length, ...lane.filter(item => item.role !== 'user'));
      return users;
    };
    const [early, later] = edit((early, later) => [remove(early), remove(later)]);
    const recall = (items: UserMessage[], lane: LaneName) => items.map(item => ({
      requestId: posted.get(item) === lane ? policy.requestId(item) : undefined, text: text(item), images: images(item),
    }));
    const steering = recall(early, 'steering'), followUp = recall(later, 'followUp');
    posted = newLabels();
    // Pi's whole-session clear is equivalent only without extension context.
    // Never notify listeners until both lanes and their modes are restored.
    if (agent.hasQueuedMessages()) native.sync('clear');
    else clear();
    return {
      steering: steering.map(item => item.text), followUp: followUp.map(item => item.text), messages: [...steering, ...followUp],
    };
  };

  function select(target: string | UserMessage, action: 'check' | 'withdraw' | UserMessage) {
    const matches = (item: Lane[number]): item is UserMessage => item.role === 'user' && posted.has(item) &&
      (typeof target === 'string' ? policy.requestId(item) === target : item === target);
    const next = action === 'check' && agent.peekQueuedMessages().find(matches);
    if (next) return next;
    const { item, change } = edit((early, later) => {
      for (const lane of ['steering', 'followUp'] as const) {
        const items = lane === 'steering' ? early : later;
        const item = items.find((entry): entry is UserMessage => posted.get(entry) === lane && matches(entry));
        if (!item) continue;
        if (action === 'check') return { item };
        // Drained labels can precede the unread tail and a pending post
        // can follow it. Raw Agent submissions have no label at all.
        const position = items.indexOf(item);
        const after = items.slice(position + 1).filter(other => posted.get(other) === lane);
        const view = display(lane);
        const index = view.length - 1 - after.length - Number(view === posting?.provisional);
        const change = { lane, index, text: text(item), opening: action === 'withdraw' ? undefined : text(action) };
        items.splice(position, 1);
        posted.delete(item);
        return { item, change };
      }
      throw new Error('This message is no longer queued');
    });
    if (change) native.sync(change);
    return item;
  }

  async function send(requestId: string, prepared: (original: UserMessage, commit: (opening: UserMessage) => void) => void) {
    // Leave the original in Pi across abort and async preparation. A recall
    // wins until Agent.prompt commits; there is no sibling rollback to race.
    const item = select(requestId, 'check');
    const aborted = interrupt ??= session.abort();
    try { await aborted; }
    finally { if (interrupt === aborted) interrupt = undefined; }
    return policy.admission.commit(() => {
      if (session.isStreaming || agent.state.isStreaming) throw new Error('Another prompt has already started');
      select(item, 'check');
      return native.start({ messageType: 'user', prompt: text(item), images: images(item) },
        () => prepared(item, opening => select(item, opening)));
    });
  }

  return {
    withdraw: (requestId: string) => { select(requestId, 'withdraw'); },
    send, setRpcMode,
  };
}
