import { isRunPhase } from '../lib/runPhases.generated';
import type { GraphEvent, Snapshot } from '../types';
import type { SnapshotDelta, TurnStatus } from './apiContract.generated';
import { shareJson } from './structuralSharing';
import { capabilityActions, validRunAction } from '../lib/runCapabilities';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const statuses = new Set(['waiting', 'running', 'completed', 'failed', 'blocked', 'dirty', 'paused']);
const turnStatuses = {
  pending: true, awaiting_approval: true, completed: true, failed: true, stopped: true,
} satisfies Record<TurnStatus, true>;

// Store projections are immutable. A structurally shared but previously unseen
// event array is validated once before it can become a trusted prefix.
interface Prefix { sequence: number; length: number; id: symbol; parent?: symbol }
const verified = new WeakMap<readonly GraphEvent[], Prefix>();

// Only immutable store histories have a lifetime token. A caller's arbitrary
// array (even one with the same length and last sequence) is not a cache key.
export function verifiedEventPrefix(events: readonly GraphEvent[]): symbol | undefined {
  const prefix = verified.get(events);
  return prefix?.length === events.length ? prefix.id : undefined;
}

// Sharing a verified event array proves nothing about replacement graph/node
// objects. Each immutable subtree must earn its own validation cache hit.
const verifiedGraphs = new WeakSet<object>();
const verifiedNodes = new WeakSet<object>();
// Record ancestry without retaining old snapshots or their arrays.
const rowIds = new WeakMap<object, symbol>();
const rowParents = new WeakMap<object, { id: symbol; positions: number[] }>();

// A sparse update cannot change branch membership. Do not infer this
// from equal lengths, timestamps, or even a shared immutable event log.
export function outputRows(before: Snapshot["executions"] | undefined, rows: Snapshot["executions"] | undefined) {
  if (before === rows) return [];
  if (!before || !rows) return;
  const source = rowParents.get(rows);
  if (source && source.id === rowIds.get(before)) return source.positions.map(i => rows[i]);
}

// An applied append already shares every member of its exact base. Preserve
// the verified array through both store and view publication without retaining
// old arrays. A different base or a full response still uses normal sharing.
export function shareProjection(previous: Snapshot, next: Snapshot): Snapshot {
  const prefix = verified.get(next.events);
  const parent = prefix?.parent;
  let comparable = previous;
  if (parent && previous.events !== next.events && parent === verified.get(previous.events)?.id) {
    comparable = { ...comparable, events: next.events };
  }
  for (const key of ['executions', 'mergers'] as const) {
    const rows = next[key], before = previous[key];
    if (!rows || !before || rows === before) continue;
    const source = rowParents.get(rows);
    if (source && source.id === rowIds.get(before)) comparable = { ...comparable, [key]: rows };
  }
  const shared = shareJson(comparable, next);
  // A full response can splice equal immutable rows into a new array.
  if (prefix && shared.events !== next.events && shared.events !== previous.events &&
      (!previous.events.length || verified.has(previous.events))) {
    verified.set(shared.events, { sequence: prefix.sequence, length: prefix.length, id: Symbol() });
  }
  return shared;
}

function checkEvents(events: unknown[], sequence: number) {
  for (const event of events) {
    if (!record(event) || typeof event.type !== 'string' || !Number.isSafeInteger(event.sequence) || Number(event.sequence) <= sequence) {
      throw new Error('Invalid snapshot event sequence');
    }
    sequence = Number(event.sequence);
  }
  return sequence;
}

const identifier = (id: unknown): id is string => typeof id === 'string' && !!id;
const sequence = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
const offset = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
const list = (rows: unknown, valid: (row: unknown) => boolean) => Array.isArray(rows) && rows.every(valid);

// Each log has one final window. Last-write-wins could widen a previous cut.
function validPrefixes(rows: unknown, key: 'planning_id' | 'executionId', valid: (row: Record<string, unknown>) => boolean) {
  const seen = new Set<string>();
  return list(rows, row => {
    if (!record(row)) return false;
    const id = row[key];
    if (!identifier(id) || seen.has(id)) return false;
    seen.add(id);
    return valid(row);
  });
}

function checkAcceptance(review: unknown) {
  if (review === undefined) return;
  const ids = new Set<string>();
  if (!record(review) || !identifier(review.executionId) ||
      !['pending', 'passed', 'changes_requested', 'unverified'].some(status => status === review.status) ||
      !Array.isArray(review.items) || (review.status === 'passed' && !review.items.length) ||
      !list(review.items, row => {
        if (!record(row) || !identifier(row.id) || ids.has(row.id) || !identifier(row.text) ||
            !offset(row.offset) || !offset(row.sequence) || (row.imageIndex !== undefined && !offset(row.imageIndex)) ||
            !['goal', 'followup', 'steer'].some(source => source === row.source)) return false;
        ids.add(row.id);
        if (review.status === 'passed' && row.verdict !== 'passed') return false;
        return row.verdict === undefined ? row.evidence === undefined :
          ['passed', 'failed', 'unverified'].some(verdict => verdict === row.verdict) &&
          identifier(row.evidence) && !!row.evidence.trim();
      })) throw new Error('Invalid Planner acceptance');
}

// A full snapshot from an old sidecar may omit facts. A delta that drops
// existing facts must trigger a full read, not reopen logs via legacy inference.
function checkHistory(value: Record<string, unknown>, base?: Snapshot) {
  const { plannerHistory: planner, executionHistory: execution, deliveryFacts: delivery } = value;
  if (planner !== base?.plannerHistory &&
      (!record(planner) || !list(planner.removedPlanningIds, identifier) || !list(planner.removedInputSequences, sequence) ||
        (planner.pendingEditSequence !== undefined && !sequence(planner.pendingEditSequence)) ||
        !list(planner.unresolvedEdits, sequence) ||
        !list(planner.replacements, row => record(row) && sequence(row.sequence) && identifier(row.planningId)) ||
        !validPrefixes(planner.prefixes, 'planning_id', row =>
          (row.end_offset === undefined || offset(row.end_offset)) &&
          (row.request_id === undefined || identifier(row.request_id))))) throw new Error('Invalid Planner history');
  if (execution !== base?.executionHistory &&
      (!record(execution) || !list(execution.retiredIds, identifier) || !list(execution.editSequences, sequence) ||
        !list(execution.removedInputSequences, sequence) ||
        !validPrefixes(execution.prefixes, 'executionId', row => sequence(row.editSequence) &&
          offset(row.endOffset) && typeof row.editable === 'boolean'))) throw new Error('Invalid execution history');
  if (delivery !== base?.deliveryFacts &&
      (!record(delivery) || !list(delivery.withdrawnSequences, sequence) || !list(delivery.queueOwners, identifier))) {
    throw new Error('Invalid delivery facts');
  }
}

const actionKeys = Object.keys(capabilityActions);
function checkCapabilities(value: Record<string, unknown>, base?: Snapshot) {
  const c = value.capabilities;
  if (c === undefined && !base?.capabilities) return;
  const tail = (value.events as GraphEvent[]).at(-1)?.sequence ?? 0;
  if (!record(c) || c.runId !== value.runId || !offset(c.version) ||
      Number(c.version) < Math.max(tail, base?.capabilities?.version ?? 0) ||
      typeof c.scheduling !== 'boolean' || typeof c.live !== 'boolean' || typeof c.active !== 'boolean' ||
      actionKeys.some(key => !validRunAction(c[key])) ||
      ([c.approve, c.reject].some(action => validRunAction(action) && action.allowed) &&
        (!offset(value.approvalSequence) || Number(value.approvalSequence) > Number(c.version)))) {
    throw new Error('Invalid Run capabilities');
  }
}

function checkFields(value: unknown, base?: Snapshot): asserts value is Snapshot {
  if (!record(value) || typeof value.runId !== 'string' || !record(value.graph) ||
      !Array.isArray(value.graph.nodes) || !Array.isArray(value.graph.edges) ||
      !record(value.nodes) || !Array.isArray(value.executions) || !Array.isArray(value.events) ||
      !isRunPhase(value.phase)) throw new Error('Invalid browser snapshot');
  checkHistory(value, base);
  checkCapabilities(value, base);
  const outcome = value.turnOutcome;
  if ((outcome !== undefined || base?.turnOutcome !== undefined) &&
      (!record(outcome) || typeof outcome.status !== 'string' || !Object.hasOwn(turnStatuses, outcome.status) ||
        (outcome.status === 'completed' && record(value.reviewState) && value.reviewState.blocksCompletion === true) ||
        (outcome.sequence !== undefined && (outcome.status === 'pending' || !sequence(outcome.sequence) ||
          Number(outcome.sequence) > ((value.events as GraphEvent[]).at(-1)?.sequence ?? 0))))) {
    throw new Error('Invalid turn outcome');
  }
  const review = value.reviewState;
  if (value.canContinuePlanner !== undefined && typeof value.canContinuePlanner !== 'boolean') throw new Error('Invalid Planner retry eligibility');
  if (review !== undefined && (!record(review) || typeof review.blocksCompletion !== 'boolean' ||
      !['disabled', 'stale', 'legacy', 'pending', 'running', 'passed', 'changes_requested', 'unverified'].some(status => review.status === status) ||
      (review.planningId !== undefined && !identifier(review.planningId)) ||
      (review.executionId !== undefined && !identifier(review.executionId)) ||
      (review.retry !== undefined && review.retry !== 'resume' && review.retry !== 'continue_planner'))) {
    throw new Error('Invalid Planner review state');
  }
  if (value.planning !== base?.planning && record(value.planning)) checkAcceptance(value.planning.acceptance);
  if (!base || !verifiedGraphs.has(value.graph)) {
    if (value.graph.nodes.some(node => !record(node) || typeof node.id !== 'string' || typeof node.task !== 'string' ||
        (node.isolatedWorkspace !== undefined && typeof node.isolatedWorkspace !== 'boolean')) ||
        value.graph.edges.some(edge => !record(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string')) {
      throw new Error('Invalid snapshot graph');
    }
    verifiedGraphs.add(value.graph);
  }
  if (!base || !verifiedNodes.has(value.nodes)) {
    for (const node of Object.values(value.nodes)) {
      if (!record(node) || typeof node.status !== 'string' || !statuses.has(node.status)) throw new Error('Unsupported node status');
      if (node.canResume !== undefined && typeof node.canResume !== 'boolean') throw new Error('Invalid node retry eligibility');
    }
    verifiedNodes.add(value.nodes);
  }
  const facts = value.activityFacts;
  if (facts !== undefined && (!record(facts) || ['plannerRunning', 'executionRunning', 'nodeRunning', 'mergerRunning', 'resultRunning', 'publishing']
    .some(key => typeof facts[key] !== 'boolean'))) throw new Error('Invalid snapshot activity');
}

export function validateSnapshot(value: unknown): Snapshot {
  checkFields(value);
  verified.set(value.events, { sequence: checkEvents(value.events, 0), length: value.events.length, id: Symbol() });
  return value;
}

export function applySnapshotDelta(base: Snapshot, baseVersion: string, version: string, delta: SnapshotDelta): Snapshot {
  if (!record(delta) || delta.baseVersion !== baseVersion || delta.version !== version ||
      !record(delta.set) || !Array.isArray(delta.removed) || delta.removed.some(key => typeof key !== 'string') ||
      !Array.isArray(delta.events) || !Number.isSafeInteger(delta.afterSequence) ||
      delta.afterSequence !== (base.events.at(-1)?.sequence ?? 0) ||
      Object.hasOwn(delta.set, 'events') || Object.hasOwn(delta.set, 'runId') ||
      delta.removed.includes('events') || delta.removed.includes('runId')) {
    throw new Error('Invalid snapshot delta base or payload');
  }
  const prefix = verified.get(base.events);
  if (prefix?.sequence !== delta.afterSequence || prefix.length !== base.events.length) validateSnapshot(base);
  const last = checkEvents(delta.events, delta.afterSequence);
  // Spread defines own properties even for a literal __proto__ key.
  const next = { ...base, ...delta.set } as unknown as Record<string, unknown>;
  for (const key of delta.removed) delete next[key];
  if (delta.executionUpdates !== undefined) {
    if (!Array.isArray(delta.executionUpdates) || !delta.executionUpdates.length || delta.events.length ||
        delta.removed.length || Object.keys(delta.set).some(key => key !== 'runMetrics')) {
      throw new Error('Invalid output delta');
    }
    for (const patch of delta.executionUpdates) {
      if (!record(patch) || typeof patch.merger !== 'boolean' || !Number.isSafeInteger(patch.index) || patch.index < 0 ||
          typeof patch.id !== 'string' || !Number.isSafeInteger(patch.outputBytes) || patch.outputBytes < 0 ||
          (patch.pid !== null && (!Number.isSafeInteger(patch.pid) || patch.pid < 0)) ||
          (patch.metrics !== undefined && patch.metrics !== null && !record(patch.metrics))) {
        throw new Error('Invalid execution update');
      }
      const key = patch.merger ? 'mergers' : 'executions';
      const source = base[key], row = source?.[patch.index];
      if (!Array.isArray(source) || !row || row.id !== patch.id || row.status !== 'running' || patch.outputBytes < row.outputBytes) {
        throw new Error('Execution update does not match base');
      }
      if (next[key] === source) {
        const rows = source.slice();
        const id = rowIds.get(source) ?? Symbol();
        rowIds.set(source, id);
        rowParents.set(rows, { id, positions: [] });
        next[key] = rows;
      }
      const rows = next[key] as Snapshot['executions'];
      if (rows[patch.index] !== row) throw new Error('Duplicate execution update');
      rowParents.get(rows)!.positions.push(patch.index);
      rows[patch.index] = { ...row, outputBytes: patch.outputBytes, pid: patch.pid,
        ...(patch.metrics !== undefined ? { metrics: shareJson(row.metrics, patch.metrics) } : {}) };
    }
  }
  next.events = delta.events.length ? [...base.events, ...delta.events] : base.events;
  checkFields(next, base);
  if (delta.events.length) {
    verified.set(next.events, { sequence: last, length: next.events.length, id: Symbol(), parent: verified.get(base.events)?.id });
  }
  return next;
}
