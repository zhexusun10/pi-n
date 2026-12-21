// Pi exposes the next batch, not a read-only view of both unread lanes.
// Keep temporary mode changes synchronous, invisible to callers and local to
// this Agent. Only Pi owns the unread objects (including custom messages).
import type { AgentSession } from './pi-compat.ts';

type Agent = AgentSession['agent'];
type Modes = Pick<Agent, 'steeringMode' | 'followUpMode'>;
export type QueueModeTarget = {
  agent: Modes;
  settingsManager: Pick<AgentSession['settingsManager'], 'getSteeringMode' | 'getFollowUpMode'>;
};
type Lane = ReturnType<Agent['peekQueuedMessages']>;
export type UserMessage = Extract<Lane[number], { role: 'user' }>;

function modes(agent: Modes, steering: Modes['steeringMode'], followUp: Modes['followUpMode']) {
  if (agent.steeringMode !== steering) agent.steeringMode = steering;
  if (agent.followUpMode !== followUp) agent.followUpMode = followUp;
}

// Reload synchronizes Pi settings before session_start; a mode-only rebind
// does not. Never persist the RPC override or reset an unrelated native bind.
const batching = new WeakSet<Modes>();
export function setRpcQueueMode({ agent, settingsManager }: QueueModeTarget, rpc: boolean) {
  if (rpc) {
    modes(agent, 'all', 'all');
    batching.add(agent);
  } else if (batching.delete(agent)) {
    modes(agent, settingsManager.getSteeringMode(), settingsManager.getFollowUpMode());
  }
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

// Admission knows only identities from acknowledged steers. Run its predicate
// after restoring the modes, even if another message was first in the batch.
export function someUnreadSteer(agent: Agent, matches: (message: object) => boolean): boolean {
  const batch = agent.peekQueuedMessages();
  if (batch.some(matches)) return true;
  if (batch.length !== 1 || agent.steeringMode === 'all') return false;
  return withAll(agent, false, () => agent.peekQueuedMessages()).some((item, i) => i > 0 && matches(item));
}

export function bindQueueAccess(agent: Agent) {
  // Pi publishes the label synchronously before posting the object. A
  // queue_update listener can clear the queues or post another user message.
  // Only the last enqueue in Pi's commit belongs to this submission.
  type Post = { item?: { message: UserMessage; steering: boolean }; cleared?: boolean };
  let publishing: Post | undefined;
  const steer = agent.steer.bind(agent), followUp = agent.followUp.bind(agent);
  function observe(enqueue: Agent['steer'], steering: boolean): Agent['steer'] {
    return message => {
      enqueue(message);
      if (publishing && message.role === 'user') publishing.item = { message, steering };
    };
  }
  agent.steer = observe(steer, true);
  agent.followUp = observe(followUp, false);
  function post(work: () => Promise<void>) {
    const outer = publishing;
    const result: Post = {};
    publishing = result;
    try {
      const task = work();
      return { task, ...result };
    } finally { publishing = outer; }
  }

  // Pi prefers steering. Lift just that lane to see the other one. Make
  // the selection synchronously, then restore via the original methods: a
  // sibling is never a new submission. No display updates during this edit.
  function editUsers(remove: (item: UserMessage) => boolean) {
    let steering: Lane = [];
    try {
      const later = withAll(agent, true, () => {
        steering = agent.peekQueuedMessages();
        agent.clearSteeringQueue();
        const next = agent.peekQueuedMessages();
        // AgentSession creates a distinct object per enqueue. An unchanged
        // batch means the first peek was already the follow-up lane.
        if (steering.length === next.length && steering.every((item, i) => item === next[i])) steering = [];
        return next;
      });
      const users = (lane: Lane) => lane.filter(item => item.role === 'user');
      const before = { steering: users(steering), followUp: users(later) };
      const keep = (item: Lane[number]) => item.role !== 'user' || !remove(item);
      steering = steering.filter(keep);
      const remaining = later.filter(keep);
      if (remaining.length !== later.length) {
        agent.clearFollowUpQueue();
        for (const item of remaining) followUp(item);
      }
      return before;
    } finally {
      for (const item of steering) steer(item);
    }
  }

  // A send can often validate its target from Pi's native batch alone.
  function peekUser(matches: (item: UserMessage) => boolean) {
    return agent.peekQueuedMessages().find((item): item is UserMessage => item.role === 'user' && matches(item));
  }

  function clearUsers() {
    if (publishing) publishing.cleared = true;
    const removed = editUsers(() => true);
    return { ...removed, hasCustom: agent.hasQueuedMessages() };
  }
  return { post, peekUser, editUsers, clearUsers };
}
