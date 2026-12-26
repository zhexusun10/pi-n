import type { ControlAction, ControlRequest } from './apiContract.generated';
import type { Snapshot } from '../types';
import { decisionVersion } from '../../engine/contracts/run-decision';
import type { ExecutionQueue, PlannerQueue } from './composerDrafts';

// The wire also accepts legacy unscoped stops. UI mutations and messages must
// identify their owner; a merger continuation needs an exact attempt.
export type GraphAction = Extract<ControlAction, 'approve' | 'pause' | 'resume' | 'resume_node' | 'reject' | 'retry_publication' | 'resolve'>;
type VersionedRun = { node?: never; executionId?: never; planningId?: never };
type Recovery = { recoverySequence: number; draftSequence?: never };
type VersionFields<A extends ControlAction> =
  A extends 'pause' ? VersionedRun & { draftSequence?: never; recoverySequence?: never } :
  A extends 'approve' | 'reject' ? VersionedRun & { draftSequence: number; recoverySequence?: never } :
  A extends 'resume' | 'resume_after_intervention' | 'retry_publication' ? VersionedRun & Recovery :
  A extends 'resume_node' | 'resolve' ? Recovery & { node: string; executionId?: never; planningId?: never } :
  { draftSequence?: never; recoverySequence?: never };
type Fields = Omit<ControlRequest, 'action' | 'draftSequence' | 'recoverySequence'>;
type PlannerInput = Extract<ControlAction, 'steer_planner' | 'interrupt_steer_planner'>;
type With<K extends keyof Fields> = Fields & Required<Pick<Fields, K>>;
type RequiredFields<A extends ControlAction> =
  A extends 'cancel' ? never :
  A extends 'stop_merger' ? 'runId' | 'node' | 'executionId' :
  A extends 'steer' | 'interrupt_steer' | PlannerInput ? 'requestId' | 'instruction' :
  A extends 'continue_merger' ? 'requestId' | 'instruction' :
  A extends 'intervene' ? 'runId' | 'node' | 'requestId' | 'instruction' :
  A extends 'message_node' ? 'runId' | 'node' | 'instruction' : 'runId';

type ControlFields<A extends ControlAction> = With<RequiredFields<A>> & VersionFields<A> &
  ({ directStartIndex?: never; directStartSequence?: never } | (A extends 'stop' ? {
    runId: string; directStartIndex: number; directStartSequence: number; executionId?: never; node?: never; planningId?: never;
  } : never)) &
  (A extends PlannerInput | 'stop_planner' ? PlannerQueue :
    A extends 'steer' | 'interrupt_steer' | 'continue_merger' ? ExecutionQueue :
    A extends 'intervene' ? { planningId?: never; executionId?: never } : unknown);

/** Capture both coordinates from the clicked view. A pause and resume
 * can replace the scheduling intent without appending any execution. */
export function directStopTarget(state: Pick<Snapshot, 'executions' | 'events' | 'runId' | 'capabilities'>) {
  const latest = state.executions.at(-1);
  return latest?.status === 'running' ? { executionId: latest.id }
    : { directStartIndex: state.executions.length, directStartSequence: decisionVersion(state) };
}

export function createRunControl(send: (command: ControlRequest) => Promise<Snapshot>) {
  return <A extends ControlAction>(action: A, fields: ControlFields<NoInfer<A>>) =>
    send({ ...fields, action });
}

export type RunControl = ReturnType<typeof createRunControl>;
