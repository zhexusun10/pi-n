import { isProxy } from 'node:util/types';
import { FAILURE_KINDS } from '../contracts/run-vocabulary.generated.ts';

// Only the immutable payload travels through turnError
// to the in-process A2A runner. A lookalike provider .data or a deserialized
// wire error has no authority to suggest a remedy.
const failures = new WeakSet();

function turnFailure(data, message) {
  failures.add(Object.freeze(data));
  return Object.assign(new Error(message), { data });
}

export function turnFailureData(error) {
  const data = error?.data;
  return failures.has(data) ? data : undefined;
}

// V1 rejects the request. V2 has already acknowledged insertion, and
// A2A has already submitted a task; both need an explicit terminal result.
export function turnError(error) {
  const code = -32603;
  return { stopReason: 'error', error: { code, message: error.message, data: turnFailureData(error) } };
}

// Direct has no Run. A prompt receipt is not a reply, except for Pi's
// explicit local "handled" disposition. A failed call stays failed on its
// card but does not veto a subsequent assistant answer or successful retry.
export function directResult(turn, disposition, aborted) {
  if (aborted || turn.cancellation.signal.aborted) return 'cancelled';
  if (disposition === 'handled') return 'end_turn';
  const last = turn.last;
  if (last?.stopReason === 'aborted') return 'cancelled';
  if (turn.bgStorageFailed || turn.bgDeliveryFailed) {
    const action = turn.bgStorageFailed ? 'save' : 'deliver';
    throw turnFailure({ code: 'incomplete' }, `Piⁿ could not ${action} the background job result`);
  }
  if (last?.stopReason === 'error' || turn.providerFailed) {
    throw turnFailure({ code: 'provider_failed' }, last?.errorMessage || 'Piⁿ provider error');
  }
  if (last?.stopReason === 'length') return 'max_tokens';
  if (last?.stopReason === 'stop' && last.content.some(block =>
    block.type === 'image' || (block.type === 'text' && block.text.trim()))) return 'end_turn';
  if (turn.toolFailed) throw turnFailure({ code: 'tool_failed' }, 'Piⁿ tool failed without a final reply');
  throw turnFailure({ code: 'incomplete' }, 'Piⁿ Direct settled without a final reply');
}

function invalidResult() {
  return new Error('Invalid Piⁿ Compile result');
}

// Match acp_compile::result_frame: only own JSON string fields can carry
// terminal evidence. Never invoke accessors or inherit a code or reason.
function compileFields(frame) {
  if (!frame || typeof frame !== 'object' || isProxy(frame) || Object.getPrototypeOf(frame) !== Object.prototype) {
    throw invalidResult();
  }
  const fields = Object.create(null);
  for (const key of Reflect.ownKeys(frame)) {
    if (!['type', 'error', 'code', 'failureKind'].includes(key)) throw invalidResult();
    const field = Object.getOwnPropertyDescriptor(frame, key);
    if (!field.enumerable || typeof field.value !== 'string' || !field.value.trim()) throw invalidResult();
    fields[key] = field.value;
  }
  return fields;
}

// Native owns graph settlement. Streamed Planner output, even the last
// assistant message, is display data, not execution or review evidence.
export function compileResult(frame) {
  const { type, error, code, failureKind } = compileFields(frame);
  if (!error && !code && !failureKind) {
    if (type === 'complete') return 'end_turn';
    if (type === 'stopped') return 'cancelled';
  }
  if (type !== 'error' || !error) throw invalidResult();
  if (code === 'execution_failed' && FAILURE_KINDS.includes(failureKind)) {
    throw turnFailure({ code, failureKind }, error);
  }
  if (!failureKind) {
    if (['publication_failed', 'incomplete'].includes(code)) {
      throw turnFailure({ code }, error);
    }
    if (!code) throw new Error(error);
  }
  throw invalidResult();
}
