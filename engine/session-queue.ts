// One admission order per session. No access to the lanes, jobs,
// tool runners or retries. The session owner supplies their lifecycle callbacks.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession } from './pi-compat.ts';
import { continuationMessage, type openingAdmission } from './execution-host.ts';
import { reserveInputTurn, sessionOpening, isExtensionCommand, startPreparedTurn } from './command-opening.ts';
import { decodeMailboxFrame, isHomeControl, type MailboxAction, type MailboxInput } from './rpc-prompt.ts';
import { editorRequest, editorSubmitted, tuiRequest } from './session-editor.ts';
import { bindQueueAccess, type PiQueue, type QueueIdentity, type UserMessage } from './queue-access.ts';
import { bindTaskCommand } from './goal.ts';
import type { InputAdmission } from './session-startup.ts';

type Agent = AgentSession['agent'];
type AgentMessage = Parameters<Agent['steer']>[0];
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
export type Transport = 'rpc' | 'literal-rpc' | 'mailbox';
interface QueuePolicy {
  admission: InputAdmission;
  initiallyParked?: boolean;
  residentRole?: 'direct' | 'attempt';
  canEvictAgent(): boolean;
  retireWriter(): void;
  releaseRetired(): boolean;
  opening: ReturnType<typeof openingAdmission>;
  transport(): Transport | undefined;
  run(work: () => Promise<void>): Promise<void>;
  isRpc(): boolean;
  steered(message?: object): void;
}

type QueueInput = {
  agent: Agent;
  identity?: QueueIdentity;
  turn?: { release: () => void; deferred: boolean };
  // Nested prompts share only this one-shot model note, never delivery IDs.
  guidance?: { context?: Extract<MailboxInput['plannerContext'], { kind: 'rework' }> };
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

// A fulfilled Pi prompt may still be deferred until agent_settled. Its
// preflight owns the normal release. A rejection has no such callback.
async function submitInput(scope: QueueInput | undefined, work: () => Promise<void>) {
  try { await queueInput.run(scope, work); }
  catch (error) {
    if (scope) delete scope.guidance;
    throw error;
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

export function bindSessionQueue(session: AgentSession, pi: PiQueue, policy: QueuePolicy) {
  // A restored host can run session_start before the first stdin frame.
  let resident = policy.initiallyParked ? sessionOpening(session) : undefined;
  let retired = false;
  const tasks = bindTaskCommand(session, markedPrompt);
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
    start: (trigger, run) => startPreparedTurn(session, trigger, (accepted, turnId) => {
      if (!turnId) return run(accepted);
      // A custom trigger never transfers its ID to a user message that
      // before_agent_start or another extension might append to this run.
      if (trigger.messageType === 'custom') return run(accepted, turnId);
      const scope: QueueInput = { agent, identity: { turnId } };
      return queueInput.run(scope, () => run(() => {
        scope.opening = true;
        accepted?.();
      }));
    }),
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
    if (Array.isArray(input)) tasks.record(user);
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
    const invoke = () => (deferred?.submit ?? admission.submit)(
      () => queueInput.run(undefined, () => sendCustomMessage.call(session, message, handoff(options ?? {}))), () => undefined);
    return resident && !resident.native && options?.triggerTurn && options.deliverAs !== 'nextTurn'
      ? resident.input(invoke) : invoke();
  };
  const postPrompt: AgentSession['prompt'] = async (text, options) => {
    // Replay Pi's already prepared options under the original attempt, even
    // if the transport or literal slash source changed during settlement.
    const deferred = options && deferredInputs.get(options);
    const cancelled = () => options?.preflightResult?.('handled');
    if (deferred) {
      try {
        return await deferred.submit(
          () => submitInput(deferred.input, () => submit.call(session, text, options)), cancelled);
      } finally { deferred.input?.turn?.release(); }
    }

    const transport = policy.transport();
    if (resident && !resident.native && options?.source === 'extension' && !isExtensionCommand(session, text, options)) {
      return resident.input(() => admission.submit(() => markedPrompt(text, options), cancelled));
    }
    let input: MailboxInput | undefined;
    let reserved: ReturnType<typeof sessionOpening> | undefined;
    if (transport === 'literal-rpc' && options?.source === 'rpc') {
      // The host supplies the literal flag. Never decode peer text as a mailbox frame.
      input = { kind: 'text', text, literal: true };
    } else if (transport === 'mailbox' && options?.source === 'rpc') {
      let frame = decodeMailboxFrame(text);
      if (frame?.kind === 'tui') {
        tuiRequest(session, frame.request);
        return cancelled();
      }
      if (frame?.kind === 'editor') {
        editorRequest(session, frame.id, frame.request);
        return cancelled();
      }
      // Only Pi can see an input hook that has not published its ticket yet.
      // A saved Compile writer will retire; Direct consumes this same gate.
      const direct = policy.residentRole === 'direct';
      if (resident && (direct || (policy.initiallyParked && policy.residentRole === 'attempt')) &&
          (frame?.kind === 'rollbackInput' || (frame?.kind === 'reserveInput' && !frame.opening))) {
        if (!options.preflightResult || options.streamingBehavior || options.images?.length || !session.isIdle) {
          throw new Error('Expected an idle saved session');
        }
        if (frame.kind === 'reserveInput') resident.reserve(frame.reservationId, false);
        else resident.rollback(frame.reservationId);
        return cancelled();
      }
      if (frame?.kind === 'reservedNodeTurn') {
        if (!direct || !resident || !options.preflightResult || options.streamingBehavior || !session.isIdle) {
          throw new Error('Expected the reserved Direct writer');
        }
        resident.seal(frame.reservationId);
        reserved = resident;
        frame = { kind: 'nodeTurn', turnId: frame.turnId, literal: frame.literal, text: frame.text };
      }
      // Reject misdirected controls before changing an idle writer's inbox.
      if (isHomeControl(frame) || frame?.kind === 'promote') throw new Error('Unexpected Pi session control');
      if (frame?.kind === 'residentCommand' || (!frame && text.startsWith('/')) ||
          (frame && 'literal' in frame && !frame.literal && frame.text.startsWith('/'))) editorSubmitted(session);
      if (frame?.kind === 'park') {
        resident ??= sessionOpening(session);
        return cancelled();
      }
      if (frame?.kind === 'retireWriter' || frame?.kind === 'discardWriter' || frame?.kind === 'releaseRetired') {
        if (!session.isIdle || !options.preflightResult || options.streamingBehavior ||
            options.images?.length || frame.sessionId !== session.sessionManager.getSessionId()) {
          throw new Error('Expected the idle session writer');
        }
        if (frame.kind === 'releaseRetired') {
          if (!retired || !policy.releaseRetired()) throw new Error('Pi service still in use');
          return cancelled();
        }
        if (!retired) {
          // A normal handoff must not discard pending input. Only a
          // committed, undeliverable call has this one-way cancellation.
          if (frame.kind === 'discardWriter' ? !resident?.pending : !resident?.quiescent) {
            throw new Error('Expected the idle session writer');
          }
          policy.retireWriter();
          retired = true;
          // Release callers queued behind a plain reservation without running
          // them. Later callbacks hit the permanently closed admission gate.
          resident?.cancel();
          resident = undefined;
        }
        return cancelled();
      }
      if (frame?.kind === 'checkEviction') {
        if (!resident?.quiescent || !session.isIdle || !policy.canEvictAgent()) {
          throw new Error('Pi session still in use');
        }
        return cancelled();
      }
      if (frame?.kind === 'residentCommand') {
        if (!session.isIdle || !isExtensionCommand(session, frame.text, options) || resident?.pending) {
          throw new Error('Expected a registered command in an idle Pi session');
        }
        resident ??= sessionOpening(session);
        return resident.command(() => admission.submit(() => markedPrompt(frame.text, options), cancelled));
      }
      if (frame?.kind === 'residentOpening') {
        if (frame.accept && !frame.turnId) throw new Error('Missing prepared turn identity');
        const opening = resident;
        if (!opening?.pending) throw new Error('No suspended Pi command');
        resident = undefined;
        if (!frame.accept) { opening.cancel(); resident = sessionOpening(session); return cancelled(); }
        opening.seal(null);
        return opening.resume(options, { kind: 'prepared', turnId: frame.turnId! });
      }
      if (resident && !reserved && !options.streamingBehavior) {
        // A non-reserved attempt may not cancel an in-flight hook or
        // steal the slot of a previously accepted Direct batch.
        if (!resident.available) throw new Error('Pi still owns a pending input');
        resident.cancel();
        resident = undefined;
      }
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
      if (frame && !('text' in frame)) {
        // For a withdrawal, 'handled' certifies actual removal. Propagate
        // cancellation to Pi's RPC error path, even while awaiting preflight.
        return admission.commit(() => queueInput.run(undefined, () =>
          inOrder('waitOnly', () => applyAction(frame, options))));
      }
      const queued = !!options.streamingBehavior;
      if (frame?.kind === 'nodeTurn') policy.opening.nodeTurn(queued);
      if (frame?.kind === 'mergerTurn') policy.opening.merger(queued);
      if (frame?.kind === 'plannerRework') {
        policy.opening.planner(queued, true);
        const { text, literal, note, requestId } = frame;
        input = { kind: 'queue', text, literal, requestId, planner: true, plannerContext: { kind: 'rework', note } };
      } else if (frame?.kind === 'plannerReview') {
        policy.opening.planner(queued, false);
        input = { kind: 'plannerTurn', text: frame.text, turnId: frame.turnId, note: '', literal: true,
          plannerContext: { kind: 'review' } };
      } else if (frame?.kind === 'plannerTurn') {
        policy.opening.planner(queued, false);
        if (frame.note && !frame.note.trim()) throw new Error('Invalid Pi mailbox frame');
        input = frame.note ? { ...frame, plannerContext: { kind: 'rework', note: frame.note } } : frame;
      } else input = frame;
      policy.opening.prompt(input?.kind === 'feedback' ? input.deliveryId : undefined, queued);
    }
    if (!reserved) return enqueuePrompt(text, options, input, transport);
    try {
      // Turn validation and Pi preflight both belong inside the gate. A
      // duplicate turn ID must release waiting callbacks as failed, too.
      return await reserved.resume(options, {
        kind: 'prompt', submit: current => enqueuePrompt(text, current, input, transport),
      });
    } finally {
      if (resident === reserved) resident = undefined;
    }
  };

  async function enqueuePrompt(text: string, options: PromptOptions | undefined,
    input: MailboxInput | undefined, transport: Transport | undefined) {
    // A command or input hook may start another prompt before it returns.
    // sendUserMessage itself returns before preflight.
    const parent = queueInput.getStore();
    const guidance = options?.source === 'extension' && parent?.agent === agent ? parent.guidance
      : input?.kind === 'plannerTurn' && !input.literal && input.plannerContext?.kind === 'rework'
        ? { context: input.plannerContext } : undefined;
    const scope: QueueInput | undefined = input && 'turnId' in input
      ? { agent, guidance, turn: { release: reserveInputTurn(session, input.turnId), deferred: false } }
      : guidance ? { agent, guidance } : undefined;
    const turn = scope?.turn;
    try {
      await admission.submit(() => submitInput(scope, () =>
        transport ? dispatch(text, options, input) : markedPrompt(text, options)), () => options?.preflightResult?.('handled'));
    } catch (error) {
      turn?.release();
      throw error;
    }
    // During agent_settled Pi returns before preflight and re-enters
    // postPrompt with the same options. That invocation owns the release.
    if (turn && !turn.deferred) turn.release();
  }

  function markedPrompt(text: string, options?: PromptOptions, frame?: MailboxInput) {
    const scope = queueInput.getStore();
    const guidance = scope?.guidance;
    const identity: QueueIdentity | undefined = frame?.kind === 'queue'
      ? { requestId: frame.requestId, planner: frame.planner, plannerContext: frame.plannerContext }
      : frame?.kind === 'feedback' ? { feedbackId: frame.turnId }
      : frame && 'turnId' in frame ? { turnId: frame.turnId, plannerContext: guidance ? undefined : frame.plannerContext }
      : !guidance && frame?.plannerContext ? { plannerContext: frame.plannerContext } : undefined;
    const input: QueueInput | undefined = scope ?? (identity || options?.streamingBehavior ? { agent } : undefined);
    if (input && identity) input.identity = identity;
    const prepared: PromptOptions = handoff(options ?? {}, input);
    if (input) {
      const steer = prepared.source === 'rpc' && prepared.streamingBehavior === 'steer';
      const report = prepared.preflightResult;
      if (input.turn) input.turn.deferred = true;
      prepared.preflightResult = disposition => {
        if (input.turn) input.turn.deferred = false;
        // Pi may start an idle session even with deliverAs set. Only a real
        // start can claim the note. A queued or handled prompt cannot.
        delete input.guidance;
        if (disposition === 'started' && guidance?.context) {
          input.identity = input.identity?.turnId
            ? { turnId: input.identity.turnId, plannerContext: guidance.context }
            : { plannerContext: guidance.context };
          delete guidance.context;
        }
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

  async function dispatch(text: string, options?: PromptOptions, input?: MailboxInput) {
    if (tasks.nested(text, options, input)) return;
    if (options?.source !== 'rpc') return markedPrompt(text, options, input);
    if (input) text = input.text;
    const order = options.streamingBehavior === undefined ? 'opening' : input?.kind === 'queue' ? 'queued' : 'waitOnly';
    return inOrder(order, async release => {
      if (order === 'waitOnly') return markedPrompt(text, options, input);
      const preflightResult: NonNullable<PromptOptions['preflightResult']> = disposition => {
        options.preflightResult?.(disposition);
        release();
      };
      return tasks.dispatch(text, { ...options, preflightResult }, input);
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
