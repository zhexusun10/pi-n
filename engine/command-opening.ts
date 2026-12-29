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
export function reserveInputTurn(session: AgentSession, turnId: string) {
  let pending = admitting.get(session);
  if (!pending) admitting.set(session, pending = new Set());
  if (pending.has(turnId) || session.sessionManager.getBranch().some(entry =>
    entry.type === 'custom_message' ? Reflect.get(entry, SESSION.customTurnId) === turnId :
      entry.type === 'message' && entry.message.role === 'user' &&
        (Reflect.get(entry.message, SESSION.turnId) === turnId || Reflect.get(entry.message, SESSION.feedbackId) === turnId))) {
    throw new Error('Input turn already delivered or in flight');
  }
  pending.add(turnId);
  let active = true;
  return () => {
    if (active) pending.delete(turnId);
    active = false;
  };
}

type Start = (accepted?: () => void, turnId?: string) => Promise<void>;
type Admission = { ack: Acknowledge; turnId: string };
type FirstInput = { kind: 'prepared'; turnId: string }
  | { kind: 'prompt'; submit: (options: PromptOptions) => Promise<void> };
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
  // The Rust reservation lives across multiple RPCs. The prepared call (and
  // its private payload) never crosses that boundary. Failed admissions can
  // retry the same call with a fresh ID, not resurrect a rolled-back claim.
  const rolledBack = new Set<string>();
  let phase: 'open' | { reserved: string } | 'sealed' | 'starting' | 'native' | 'closed' = 'open';
  const owns = (id: string) => typeof phase === 'object' && phase.reserved === id;
  let activeCommands = 0;
  let refreshing = false;
  let busy = false;
  // A nested prompt from the admitted input itself (e.g. /goal) must not
  // wait on its own preflight. Unrelated timers still wait for actual start.
  const delivering = new AsyncLocalStorage<boolean>();
  let pending: { release: (admission?: Admission) => void; reject: (error: Error) => void; finished: Promise<void> } | undefined;
  type Delivery = 'prepare' | 'native' | 'cancel' | 'failed';
  const waiting: Array<(mode: Delivery) => void> = [];

  function hold(trigger: Trigger, start: Start) {
    if (phase !== 'open') throw new Error('Pi session changed during input preparation');
    // Publish only the visible title for custom messages. Their original
    // payload and the extension's async context stay with the held call.
    const goal = trigger.messageType === 'user' ? trigger.prompt
      : trigger.message.display && typeof trigger.message.content === 'string' && trigger.message.content.trim()
        ? trigger.message.content : '/' + trigger.message.customType;
    const images = trigger.messageType === 'user' ? trigger.images : undefined;
    const gate = Promise.withResolvers<Admission | undefined>();
    const finished = gate.promise.then(admission => admission && delivering.run(true, () =>
      start(() => admission.ack('started'), admission.turnId)));
    pending = { release: gate.resolve, reject: gate.reject, finished };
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
      busy = false;
      advance();
    }
  }

  function advance() {
    if (phase !== 'open' || busy) return;
    const next = waiting.shift();
    if (next) {
      busy = true; // fence the gap until the waiter's promise reaction
      next('prepare');
    }
  }

  function cancel(failed = false) {
    phase = 'closed';
    if (failed) pending?.reject(new Error('The admitted Pi input did not start'));
    else pending?.release();
    pending = undefined;
    for (const release of waiting.splice(0)) release(failed ? 'failed' : 'cancel');
  }

  function idle() {
    return !busy && !activeCommands && !refreshing && !pending;
  }

  function checkOpen() {
    if (phase !== 'open' || refreshing) throw new Error('Pi input is already reserved');
  }

  return {
    async command(invoke: () => Promise<void>) {
      checkOpen();
      const owner = { active: true };
      activeCommands++;
      try { await commands.run(owner, invoke); }
      finally { owner.active = false; activeCommands--; }
    },
    async refresh(invoke: () => Promise<void>) {
      checkOpen();
      if (busy || activeCommands) throw new Error('Cannot refresh a pending Pi input');
      refreshing = true;
      try { await invoke(); }
      finally { refreshing = false; }
    },
    input(invoke: () => Promise<void>): Promise<void> {
      if (phase === 'native') return invoke();
      if (phase === 'closed') return Promise.reject(new Error('Pi session closed'));
      if (phase === 'open' && !busy) {
        busy = true;
        return prepare(invoke);
      }
      // Keep every call's own arguments, delivery options and async context.
      const gate = Promise.withResolvers<Delivery>();
      waiting.push(gate.resolve);
      return gate.promise.then(mode => {
        if (mode === 'failed') throw new Error('The admitted Pi input did not start');
        if (mode === 'native') return invoke();
        if (mode === 'prepare' && phase === 'open') return prepare(invoke);
      });
    },
    get pending() { return !!pending; },
    get available() { return phase === 'open' && idle(); },
    // A plain reservation also fences new inputs. A prepared call, even
    // reserved, must never be mistaken for a superseded quiet writer.
    get quiescent() {
      return (phase === 'open' || typeof phase === 'object') && idle();
    },
    get native() { return phase === 'native' || (phase === 'starting' && !!delivering.getStore()); },
    cancel,
    reserve(id: string, adopting: boolean) {
      if (rolledBack.has(id)) throw new Error('Pi input reservation was rolled back');
      if (owns(id) && adopting === !!pending) return;
      checkOpen();
      // isIdle alone misses async input hooks/auth and commands. A command
      // delegating to the very call we are adopting may still be awaiting it.
      if (adopting !== !!pending || (!adopting && (busy || activeCommands))) {
        throw new Error('Pi input changed during admission');
      }
      phase = { reserved: id };
    },
    rollback(id: string) {
      if (rolledBack.has(id)) return;
      if (!owns(id)) throw new Error('No matching Pi input reservation');
      rolledBack.add(id);
      phase = 'open';
      // A held opening stays suspended. Only a plain reservation can have
      // waiters and no preparation in progress.
      advance();
    },
    // A resident opening is sealed locally. Home must present its claim
    // before the first await of promotion, never after rebinding the host.
    seal(id: string | null) {
      if (id === null ? phase !== 'open' || !pending : !owns(id)) {
        throw new Error('No matching Pi input reservation');
      }
      rolledBack.clear();
      phase = 'sealed';
    },
    async resume(options: PromptOptions | undefined, input: FirstInput) {
      if (phase !== 'sealed' || !!pending !== (input.kind === 'prepared') || options?.source !== 'rpc' ||
          !options.preflightResult || options.streamingBehavior) {
        throw new Error('Expected the admitted Pi input');
      }
      phase = 'starting';
      const report = options.preflightResult;
      const ack: Acknowledge = disposition => {
        if (phase !== 'starting') throw new Error('Pi input already consumed');
        phase = 'native';
        // Do not let a waiting timer become the opening if the actual input
        // failed preflight or was handled without starting an agent turn.
        for (const release of waiting.splice(0)) release(disposition === 'started' ? 'native' : 'failed');
        report(disposition);
      };
      try {
        if (input.kind === 'prompt') {
          return await delivering.run(true, () => input.submit({ ...options, preflightResult: ack }));
        }
        const { turnId } = input;
        if (!turnId) throw new Error('Missing prepared turn identity');
        const release = reserveInputTurn(session, turnId);
        try {
          const first = pending!;
          pending = undefined;
          first.release({ ack, turnId });
          await first.finished;
        } finally { release(); }
      } finally {
        if (phase === 'starting') cancel(true);
      }
    },
  };
}
