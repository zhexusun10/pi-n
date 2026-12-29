import type { ControlAction, ControlRequest } from './apiContract.generated';
import type { Snapshot } from '../types';
import { runCapabilities } from '../lib/runCapabilities';
import { validDecisionId, validSequence } from '../../engine/contracts/run-decision';
import type { ControlFields, ControlInput } from './apiPayloads';

export type GraphAction = Extract<ControlAction, 'approve' | 'pause' | 'resume' | 'reject' | 'retry_publication' | 'resolve'>;
export type WorkbenchAction = GraphAction | Extract<ControlAction, 'resume_node'>;
type Fields = Omit<ControlRequest, 'action'>;

/** Capture both coordinates from the clicked view. A pause and resume
 * can replace the scheduling intent without appending any execution. */
export function directStopTarget(state: Snapshot) {
  const decision = runCapabilities(state);
  if (!decision || state.planType !== "serial") return;
  const latest = state.executions.at(-1);
  if (latest?.status === "running") {
    if (!latest.id || latest.node !== "task" || latest.completedAt != null) return;
    return { executionId: latest.id };
  }
  return { directStartIndex: state.executions.length, directStartSequence: decision.version };
}

// Slot zero before the first Started is specific to a confirmed Direct
// opening. It is NOT a version fallback for an existing Run or revision.
export function openingStop(mode: "serial" | "graph", admitted: { runId: string; planningId?: string }) {
  const { runId, planningId } = admitted;
  if (!validDecisionId(runId)) return;
  if (mode === "serial") return { action: "stop" as const, fields: { runId, directStartIndex: 0, directStartSequence: 0 } };
  if (validDecisionId(planningId)) return { action: "stop_planner" as const, fields: { runId, planningId } };
}

// Only omission names the whole Run. In particular JSON.stringify drops
// undefined selectors and converts non-finite startup coordinates to null.
function validateStopTarget(action: ControlAction, fields: Fields) {
  const has = (key: keyof Fields) => Object.hasOwn(fields, key);
  const { node, executionId, planningId, directStartIndex: index, directStartSequence: seen } = fields;
  const startup = has('directStartIndex') || has('directStartSequence');
  const execution = has('executionId') || has('node');
  if (action === 'stop_planner') {
    if (startup || execution || !validDecisionId(planningId)) throw new Error("Missing Planner target");
    return;
  }
  if (has('planningId') || action === 'cancel' && (execution || startup)) throw new Error("Invalid Stop target");
  if (startup) {
    if (action !== 'stop' || execution || index === undefined || !Number.isSafeInteger(index) || index < 0 ||
        !(validSequence(seen) || (index === 0 && seen === 0))) throw new Error("Invalid Direct startup target");
  } else if (execution || action === 'stop_merger') {
    if (typeof executionId !== 'string' || !executionId.trim() ||
        ((has('node') || action === 'stop_merger') && (typeof node !== 'string' || !node))) {
      throw new Error("Missing execution target");
    }
  }
}

export function createRunControl(send: (command: ControlInput) => Promise<Snapshot>) {
  return async <A extends ControlAction>(action: A, fields: ControlFields<NoInfer<A>>) => {
    if (!validDecisionId(fields.runId)) {
      throw new Error("Missing Run identity");
    }
    if (action === "approve" || action === "reject") {
      if (!validSequence(fields.draftSequence)) throw new Error("Missing draft target");
    } else if (action === "resume" || action === "resume_node" || action === "resume_after_intervention" ||
        action === "retry_publication" || action === "resolve") {
      if (!validSequence(fields.recoverySequence)) throw new Error("Missing recovery target");
    }
    if (action === "stop" || action === "cancel" || action === "stop_merger" || action === "stop_planner") {
      validateStopTarget(action, fields);
    }
    if (action === "intervene" && fields.branchSequence !== undefined &&
        (fields.executionId !== undefined || !validSequence(fields.branchSequence))) {
      throw new Error("Invalid intervention branch");
    }
    if ((action === "steer" || action === "interrupt_steer" || action === "continue_merger") &&
        !fields.executionId?.trim()) throw new Error("Missing execution target");
    if ((action === "steer_planner" || action === "interrupt_steer_planner") &&
        !validDecisionId(fields.planningId)) throw new Error("Missing Planner target");
    // A generic spread loses the correlation between the tag and its fields.
    return send({ ...fields, action } as ControlInput);
  };
}

export type RunControl = ReturnType<typeof createRunControl>;
