import type { ControlAction, ControlRequest } from './apiContract.generated';
import type { Snapshot } from '../types';
import type { ExecutionQueue, PlannerQueue } from './composerDrafts';

// The wire also accepts legacy unscoped stops. UI mutations and messages must
// identify their owner; a merger continuation needs an exact attempt.
export type GraphAction = Extract<ControlAction, 'approve' | 'pause' | 'resume' | 'resume_node' | 'reject' | 'retry_publication' | 'resolve'>;
type Fields = Omit<ControlRequest, 'action'>;
type PlannerInput = Extract<ControlAction, 'steer_planner' | 'interrupt_steer_planner'>;
type With<K extends keyof Fields> = Fields & Required<Pick<Fields, K>>;
type RequiredFields<A extends ControlAction> =
  A extends 'stop' | 'cancel' ? never :
  A extends 'stop_merger' ? 'runId' | 'node' | 'executionId' :
  A extends 'steer' | 'interrupt_steer' | PlannerInput ? 'requestId' | 'instruction' :
  A extends 'continue_merger' ? 'requestId' | 'instruction' :
  A extends 'intervene' ? 'runId' | 'node' | 'requestId' | 'instruction' :
  A extends 'message_node' ? 'runId' | 'node' | 'instruction' :
  A extends 'resume_node' | 'resolve' ? 'runId' | 'node' : 'runId';

type ControlFields<A extends ControlAction> = With<RequiredFields<A>> &
  (A extends PlannerInput | 'stop_planner' ? PlannerQueue :
    A extends 'steer' | 'interrupt_steer' | 'continue_merger' ? ExecutionQueue :
    A extends 'intervene' ? { planningId?: never; executionId?: never } : unknown);

export function createRunControl(send: (command: ControlRequest) => Promise<Snapshot>) {
  return <A extends ControlAction>(action: A, fields: ControlFields<NoInfer<A>>) =>
    send({ ...fields, action });
}
