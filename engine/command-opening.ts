import { AsyncLocalStorage } from 'node:async_hooks';
import { EXECUTION, SESSION } from './contracts/execution.generated.ts';
import { writeRawStdout, type AgentSession } from './pi-compat.ts';

type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
type Acknowledge = NonNullable<PromptOptions['preflightResult']>;
type CustomMessage = Parameters<AgentSession['sendCustomMessage']>[0];

// Pi splits an invocation on a literal space. Delegated slash commands run
// through its registry before we know whether there is an Agent turn at all.
export function isExtensionCommand(session: AgentSession, text: string, options?: PromptOptions) {
  if (options?.expandPromptTemplates === false || !text.startsWith('/')) return false;
  const name = text.slice(1).split(' ', 1)[0];
  return !!name && !!session.extensionRunner.getCommand(name);
}

// Close the interval between RPC admission and the durable user row.
// Rejection releases the reservation; a completed delivery guards itself.
const admitting = new WeakMap<AgentSession, Set<string>>();
export function reserveNodeTurn(session: AgentSession, turnId: string) {
  let pending = admitting.get(session);
  if (!pending) admitting.set(session, pending = new Set());
  if (pending.has(turnId) || session.sessionManager.getBranch().some(entry =>
    entry.type === 'message' && entry.message.role === 'user' &&
      (Reflect.get(entry.message, SESSION.turnId) === turnId || Reflect.get(entry.message, SESSION.feedbackId) === turnId))) {
    throw new Error('Node turn already delivered or in flight');
  }
  pending.add(turnId);
  let active = true;
  return () => {
    if (active) pending.delete(turnId);
    active = false;
  };
}

type Start = (accepted?: () => void, turnId?: string) => Promise<void>;
type Admission = { ack: Acknowledge; turnId?: string };
type Trigger = { messageType: 'user'; prompt: string; images?: PromptOptions['images'] }
  | { messageType: 'custom'; message: CustomMessage };
type Attempt = { session: AgentSession; hold: (trigger: Trigger, start: Start) => Promise<void> };
const preparing = new AsyncLocalStorage<{ current?: Attempt }>();

// Called at the existing Pi queue commit boundary. A plugin may consume or
// transform input, and Pi may reject preflight. None of those require a Run
// until Pi actually asks to start the prepared user or custom message.
export function startPreparedTurn(session: AgentSession, trigger: Trigger, start: Start) {
  const scope = preparing.getStore();
  if (scope?.current?.session !== session) return start();
  const { hold } = scope.current;
  delete scope.current;
  return hold(trigger, start);
}

export function sessionOpening(session: AgentSession) {
  // Only receipt routing needs a command. Timers, session_start and other
  // external inputs use exactly the same admission path.
  const commands = new AsyncLocalStorage<{ active: boolean }>();
  let sealed = false;
  let busy = false;
  let pending: { release: (admission?: Admission) => void; finished: Promise<void> } | undefined;
  type Delivery = 'prepare' | 'native' | 'cancel';
  const waiting: Array<(mode: Delivery) => void> = [];

  function hold(trigger: Trigger, start: Start) {
    if (sealed) throw new Error('Pi session changed during input preparation');
    // Publish only the visible title for custom messages. Their original
    // payload and the extension's async context stay with the held call.
    const goal = trigger.messageType === 'user' ? trigger.prompt
      : trigger.message.display && typeof trigger.message.content === 'string' && trigger.message.content.trim()
        ? trigger.message.content : '/' + trigger.message.customType;
    const images = trigger.messageType === 'user' ? trigger.images : undefined;
    const gate = Promise.withResolvers<Admission | undefined>();
    const finished = gate.promise.then(admission => admission && start(() => {
      admission.ack('started');
      // Streaming has begun. Pi now owns delivery, including steer, followUp,
      // conflicts and errors. Only the opening receives a host acknowledgement.
      for (const release of waiting.splice(0)) release('native');
    }, trigger.messageType === 'user' ? admission.turnId : undefined));
    pending = { release: gate.resolve, finished };
    const late = !commands.getStore()?.active;
    writeRawStdout(JSON.stringify({ type: EXECUTION.opening.home, late, goal, images }) + '\n');
    return finished;
  }

  async function prepare(invoke: () => Promise<void>) {
    const scope: { current?: Attempt } = { current: { session, hold } };
    try { await preparing.run(scope, invoke); }
    finally {
      delete scope.current;
      // A handled or rejected prompt leaves the next input eligible.
      const next = waiting.shift();
      if (next) next(sealed ? 'cancel' : 'prepare');
      else busy = false;
    }
  }

  function cancel() {
    sealed = true;
    pending?.release();
    pending = undefined;
    for (const release of waiting.splice(0)) release('cancel');
  }

  return {
    async command(invoke: () => Promise<void>) {
      const owner = { active: true };
      try { await commands.run(owner, invoke); }
      finally { owner.active = false; }
    },
    input(invoke: () => Promise<void>): Promise<void> {
      if (!busy) {
        busy = true;
        return prepare(invoke);
      }
      // Keep every call's own arguments, delivery options and async context.
      const gate = Promise.withResolvers<Delivery>();
      waiting.push(gate.resolve);
      return gate.promise.then(mode => mode === 'native' ? invoke() : mode === 'prepare' ? prepare(invoke) : undefined);
    },
    get pending() { return !!pending; },
    cancel,
    seal(adopting: boolean) {
      if (sealed || adopting !== !!pending) throw new Error('Pi input changed during admission');
      sealed = true;
    },
    async resume(options: PromptOptions | undefined, turnId?: string) {
      if (!sealed || !pending || options?.source !== 'rpc' || !options.preflightResult || options.streamingBehavior) {
        throw new Error('Expected the admitted command opening');
      }
      const first = pending;
      const ack = options.preflightResult;
      const start = () => {
        pending = undefined;
        first.release({ ack, turnId });
        return first.finished;
      };
      try {
        const release = turnId ? reserveNodeTurn(session, turnId) : undefined;
        try { await start(); }
        finally { release?.(); }
      } finally { cancel(); }
    },
  };
}
