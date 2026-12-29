import { isMergerTarget } from '../lib/actor';
import { isRunPhase } from '../lib/runPhases.generated';
import { isSteerReceipt, requestKey, requireExecutionDelivery, requireQueuedInput } from '../lib/steerRecords';
import type { DisplayFields, Graph, GraphEvent, PlanStreamEvent, HistoryTrace, HomeSnapshot, Snapshot, WireSnapshot } from '../types';
import type { PlanningSummary, SnapshotDelta, SnapshotPollResponse } from './apiContract.generated';
import { shareJson } from './structuralSharing';
import { validDirectConfig, validDirectProfile, validModelProfile, validRoleProfile } from './configFields';
import {
  decisionError, validDecisionId, validSequence as sequence, visibleEventIndex, wireRecord as record,
} from '../../engine/contracts/run-decision';
import { FAILURE_KINDS } from '../../engine/contracts/run-vocabulary.generated';

const optionalTag = (value: unknown, tags: readonly string[]) =>
  value === undefined || (typeof value === 'string' && tags.includes(value));
const statuses = new Set(['waiting', 'running', 'completed', 'failed', 'blocked', 'dirty', 'paused']);
const failureKinds: ReadonlySet<string> = new Set(FAILURE_KINDS);
const validFailure = (value: unknown) => value === undefined || (typeof value === 'string' && failureKinds.has(value));

// Durable wire addresses never include a provisional composer id.
export const wireId = validDecisionId;

// Store projections are immutable. A structurally shared but previously unseen
// event array is validated once before it can become a trusted prefix.
interface Prefix { runId: string; planType: WireSnapshot["planType"]; sequence: number; length: number; id: symbol; parent?: symbol }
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
const verifiedNodes = new WeakMap<object, boolean>();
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
export function shareProjection(previous: Snapshot, next: WireSnapshot): WireSnapshot;
export function shareProjection(previous: Snapshot, next: Snapshot): Snapshot;
export function shareProjection(previous: Snapshot, next: Snapshot): Snapshot {
  if (previous.runId !== next.runId) return next;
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
    verified.set(shared.events, { runId: prefix.runId, planType: prefix.planType, sequence: prefix.sequence, length: prefix.length, id: Symbol() });
  }
  // Structural sharing can allocate a new root even for a sparse update.
  // Transfer evidence only from a checked, equal incoming observation.
  const proof = checked.get(next);
  if (shared !== next && shared.capabilities && proof && proof.replyKey === replyKey(shared.turnOutcome)) remember(shared);
  return shared;
}

function checkEvents(events: unknown[], previous: number, runId: string, mode: WireSnapshot["planType"]) {
  if (mode === 'serial' && !previous && !events.length) throw new Error('Missing Direct opening');
  for (const event of events) {
    const type = record(event) ? event.type : undefined;
    if (!record(event) || !identifier(type) || !offset(event.timestamp) ||
        (event.runId !== undefined && event.runId !== runId) ||
        !sequence(event.sequence) || event.sequence <= previous) throw new Error('Invalid snapshot event sequence');
    if ('identity' in event || (type === 'direct_opened') !== (mode === 'serial' && previous === 0) ||
        (mode === 'serial' && (type.startsWith('planner_') || type.startsWith('planning_') ||
          ['created', 'routed', 'approved', 'rejected', 'draft_edited', 'graph_revised', 'manual_graph_revised'].includes(type)))) {
      throw new Error('Invalid event for Run mode');
    }
    if (type === 'planner_conversation_edited') {
      const cut = event.planner_cut;
      if (!record(cut) || !record(cut.replacement) || !identifier(cut.replacement.planning_id) ||
          !identifier(cut.replacement.request_id) || !list(cut.removed_planning_ids, identifier) || !list(cut.removed_input_sequences, sequence) ||
          (cut.prefix !== undefined && (!record(cut.prefix) || !identifier(cut.prefix.planning_id) ||
            (cut.prefix.end_offset !== undefined && !offset(cut.prefix.end_offset))))) {
        throw new Error('Unsupported Planner edit: invalid branch cut');
      }
    }
    if (type === 'conversation_edited' && !list(event.retained_steer_sequences, sequence)) {
      throw new Error('Unsupported conversation edit: missing retained receipts');
    }
    if (type === 'node_messaged') requireQueuedInput(event);
    if (type === 'steered' || type === 'node_steer_status') requireExecutionDelivery(event);
    if ((type === 'planner_steer_submitted' || type === 'planner_steer_status') &&
        (!identifier(event.request_id) || !identifier(event.planning_id) ||
         (type === 'planner_steer_submitted' && event.receipt_in_metadata !== true))) {
      throw new Error('Unsupported Planner steer receipt format');
    }
    previous = event.sequence;
  }
  return previous;
}

const identifier = (id: unknown): id is string => typeof id === 'string' && !!id;
export { sequence as wireSequence };
const offset = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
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

// Cache only immutable, potentially unbounded evidence. Never skip the
// decision/owner checks on the strength of an array or object identity.
type Evidence = Pick<WireSnapshot, 'runId' | 'events' | 'planning' | 'executions' | 'mergers' | 'plan' | 'feedbackCounts' |
  'supersededExecutionIds' | 'plannerHistory' | 'executionHistory' | 'deliveryFacts'> & { replyKey?: string };
const checked = new WeakMap<object, Evidence>();

function remember(snapshot: WireSnapshot) {
  const { runId, events, turnOutcome, planning, executions, mergers, supersededExecutionIds,
    plannerHistory, executionHistory, deliveryFacts } = snapshot;
  checked.set(snapshot, { runId, events, planning, executions, mergers, supersededExecutionIds,
    plan: snapshot.plan, feedbackCounts: snapshot.feedbackCounts,
    plannerHistory, executionHistory, deliveryFacts, replyKey: replyKey(turnOutcome) });
  return snapshot;
}

// Metadata contains only admitted events. Check complete, scoped references
// without deciding which transitions Pi permits or granting any actions.
function validDeliveryRows(rows: unknown, withdrawn: unknown, events: unknown) {
  if (!Array.isArray(rows) || !Array.isArray(withdrawn) || !Array.isArray(events)) return false;
  const references = new Map<string, {
    owner: string; submission: number; receipt?: number; display?: string; withdrawn?: boolean;
  }>();
  let next = 0, removed = 0;
  for (const event of events) {
    if (!record(event)) return false;
    const planner = event.type === 'planner_steer_submitted' || event.type === 'planner_steer_status';
    if (!planner && event.type !== 'steered' && event.type !== 'node_steer_status') continue;
    const owner = planner ? event.planning_id : event.execution_id;
    if (!identifier(owner) || !identifier(event.request_id) || !sequence(event.sequence)) return false;
    // Planner IDs are unique across attempts, but each receipt must still
    // belong to its own attempt. Executions have separate request namespaces.
    const key = planner ? 'p' + event.request_id : 'e' + requestKey(owner, event.request_id);
    if (event.type === 'steered' || event.type === 'planner_steer_submitted') {
      const row = rows[next++];
      if (!record(row) || row.submission !== event.sequence || references.has(key)) return false;
      const { receipt, display } = row;
      if (receipt !== undefined && (!sequence(receipt) || receipt <= event.sequence)) return false;
      if (display !== undefined && (!identifier(display) || (receipt === undefined && display !== 'submitted'))) return false;
      references.set(key, { owner, submission: event.sequence, receipt, display });
      continue;
    }
    const row = references.get(key);
    if (!row?.receipt || row.owner !== owner || event.sequence > row.receipt || !isSteerReceipt(event.status)) return false;
    if (event.sequence !== row.receipt) continue;
    if (row.display !== undefined &&
        (row.display !== event.status || event.status === 'unknown' || event.status === 'withdrawn')) return false;
    row.receipt = undefined;
    row.withdrawn = !planner && event.status === 'withdrawn';
  }
  if (rows.length !== next) return false;
  for (const row of references.values()) {
    if (row.receipt !== undefined || (row.withdrawn && withdrawn[removed++] !== row.submission)) return false;
  }
  return removed === withdrawn.length;
}

// Validate addresses, not eligibility. The server decides current revisions,
// terminal causes and whether a queue may be recovered.
function validStoppedQueues(queues: unknown, snapshot: Record<string, unknown>) {
  if (!Array.isArray(queues)) return false;
  if (!queues.length) return true;
  const pending = new Map<string, { node: string; merger: boolean; found: boolean }>();
  const claims = new Map<string, { node: string; executionId: string; found: boolean }>();
  let remaining = queues.length;
  for (const row of queues) {
    if (!record(row) || !identifier(row.node) || !identifier(row.executionId) || pending.has(row.executionId) ||
        typeof row.merger !== 'boolean') return false;
    pending.set(row.executionId, { node: row.node, merger: row.merger, found: false });
    if (row.recoveredBy !== undefined) {
      if (!identifier(row.recoveredBy) || claims.has(row.recoveredBy)) return false;
      claims.set(row.recoveredBy, { node: row.node, executionId: row.executionId, found: false });
    }
  }
  for (const [rows, merger] of [[snapshot.executions, false], [snapshot.mergers ?? [], true]] as const) {
    if (!Array.isArray(rows)) return false;
    for (const item of rows) {
      const owner = pending.get(item?.id);
      if (!owner) continue;
      if (owner.found || owner.merger !== merger || owner.node !== item.node) return false;
      owner.found = true;
      remaining--;
    }
  }
  if (claims.size && Array.isArray(snapshot.events)) {
    for (const event of snapshot.events) {
      if (event?.type !== 'queue_withdrawal_recorded') continue;
      const claim = claims.get(event.request_id);
      if (!claim) continue;
      if (claim.found || claim.node !== event.node || claim.executionId !== event.execution_id) return false;
      claim.found = true;
    }
  }
  for (const claim of claims.values()) if (!claim.found) return false;
  return !remaining;
}

// History windows are optional on unabridged reads. A delta cannot
// discard an existing cut and reopen the abandoned part of a log.
function checkHistory(value: Record<string, unknown>, base?: Evidence) {
  const { plannerHistory: planner, executionHistory: execution, deliveryFacts: delivery } = value;
  if (planner !== base?.plannerHistory &&
      (!record(planner) || !list(planner.removedPlanningIds, identifier) || !list(planner.removedInputSequences, sequence) ||
        (planner.pendingEditSequence !== undefined && !sequence(planner.pendingEditSequence)) ||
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
      (!record(delivery) || !list(delivery.withdrawnSequences, sequence) || !validStoppedQueues(delivery.stoppedQueues, value) ||
        !validDeliveryRows(delivery.rows, delivery.withdrawnSequences, value.events))) {
    throw new Error('Invalid delivery facts');
  }
  // Home may serialize empty fact lists, but owns no cut, receipt or pending edit.
  if (value.runId === '' && [planner, execution, delivery].some(history => record(history) &&
      Object.values(history).some(item => Array.isArray(item) ? item.length > 0 : item !== undefined))) {
    throw new Error('Invalid Home history');
  }
}

function checkSummary(value: unknown, id?: string): asserts value is PlanningSummary {
  if (!record(value) || 'workspaceExecutionId' in value || 'workspaceExplicit' in value ||
      !wireId(value.planningId) || (id !== undefined && id !== value.planningId) ||
      (value.runId !== undefined && !wireId(value.runId)) || !record(value.roles) ||
      !Number.isFinite(value.totalPlanningDuration) || !Number.isFinite(value.modelDuration) ||
      (value.status !== undefined && typeof value.status !== 'string')) throw new Error('Invalid Planner summary');
}

export function validatePlanningSummary(value: unknown, id?: string) {
  checkSummary(value, id);
  return value;
}

// Cache scalar source identity separately: a replaced source on the same
// envelope must earn a new proof even when all history arrays are shared.
function replyKey(outcome: WireSnapshot['turnOutcome']) {
  const source = outcome.notification?.source;
  if (source === undefined) return;
  if (!record(source) || Object.keys(source).length !== 2) throw new Error('Invalid notification source');
  const id = source.kind === 'planning' ? source.planningId : source.kind === 'execution' ? source.executionId : undefined;
  if (!wireId(id)) throw new Error('Invalid notification source');
  return [outcome.status, outcome.sequence, source.kind, id].join(':');
}

// Validate the designated source, never select a substitute from history.
// A terminal may be a later settlement; its source need not be the tail.
type Notification = NonNullable<WireSnapshot['turnOutcome']['notification']>;
function validSource(snapshot: WireSnapshot, index: number, source: NonNullable<Notification['source']>) {
  if (source.kind === 'planning') {
    const id = source.planningId;
    if (snapshot.plannerHistory?.removedPlanningIds.includes(id)) return false;
    const approval = snapshot.turnOutcome.status === 'awaiting_approval';
    if (approval) {
      const proposal = snapshot.events[index];
      if (proposal.type === 'planner_review_finished'
        ? proposal.approval_required !== true
        : !snapshot.config || !("autoApprove" in snapshot.config) || snapshot.config.autoApprove !== false) return false;
    }
    const first = approval ? index : 0;
    for (let i = index; i >= first; i--) {
      const event = snapshot.events[i], plan = event.planning;
      if (plan?.planningId !== id) continue;
      return plan.status === 'success' && (plan.runId === undefined || plan.runId === snapshot.runId) &&
        (event.planning_id === undefined || event.planning_id === id);
    }
    return false;
  }
  const id = source.executionId;
  if (snapshot.turnOutcome.status !== 'completed' ||
      snapshot.supersededExecutionIds?.includes(id) || snapshot.executionHistory?.retiredIds.includes(id)) return false;
  for (let i = index; i >= 0; i--) {
    const event = snapshot.events[i];
    if (event.execution_id !== id) continue;
    const rows = event.type === 'finished' ? snapshot.executions : event.type === 'merger_finished' ? snapshot.mergers : undefined;
    if (!rows) continue;
    const other = rows === snapshot.executions ? snapshot.mergers : snapshot.executions;
    if (other?.some(row => row.id === id)) return false;
    const matches = rows.filter(row => row.id === id);
    return matches.length === 1 && matches[0].status === 'completed';
  }
  return false;
}

function checkOutcome(snapshot: WireSnapshot, base?: Evidence) {
  const outcome = snapshot.turnOutcome;
  const { status, sequence: key, notification } = outcome;
  if (status === 'pending') return;
  // A running background Planner can coexist with an earlier delivery.
  // A foreground draft, worker or write-back cannot certify completion.
  const { plannerRunning, ...writers } = snapshot.activityFacts;
  if (Object.values(writers).some(Boolean) || (plannerRunning && !(
    status === 'completed' && snapshot.approved && snapshot.phase === 'planning' &&
    key !== undefined && snapshot.planningId && snapshot.events.some(event => event.type === 'planner_review_started' &&
      event.sequence > key && event.planning?.planningId === snapshot.planningId)
  ))) {
    throw new Error('Invalid turn outcome evidence');
  }
  if (notification === undefined) return;
  if (!record(notification) || notification.sequence !== key || Object.keys(notification).some(k => k !== 'sequence' && k !== 'source') ||
      (status !== 'completed' && status !== 'awaiting_approval') ||
      (status === 'awaiting_approval' && !notification.source)) {
    throw new Error('Invalid turn notification');
  }
  if (notification.source === undefined) return;
  const identity = replyKey(outcome);
  if (status === 'completed' && base && base.replyKey === identity && snapshot.runId === base.runId && snapshot.executions === base.executions &&
      snapshot.mergers === base.mergers && snapshot.supersededExecutionIds === base.supersededExecutionIds &&
      snapshot.plannerHistory === base.plannerHistory && snapshot.executionHistory === base.executionHistory) return;
  const index = visibleEventIndex(snapshot.events, notification.sequence, snapshot.runId);
  if (index < 0 || !validSource(snapshot, index, notification.source)) throw new Error('Invalid notification source');
}

const verifiedRows = new WeakMap<object, { merger: boolean; running: boolean }>();
function runningRows(rows: unknown, trace: boolean, merger = false) {
  if (!Array.isArray(rows)) throw new Error('Invalid execution rows');
  const known = verifiedRows.get(rows);
  if (!trace && known?.merger === merger) return known.running;
  let running = false;
  for (const row of rows) {
    if (!record(row) || !identifier(row.id) || typeof row.node !== 'string' || typeof row.status !== 'string' ||
        (merger ? !isMergerTarget(row.mergerTarget) : Object.hasOwn(row, 'mergerTarget')) ||
        !validFailure(row.failureKind) ||
        !optionalTag(row.composer, ['steer', 'continue', 'blocked', 'read_only']) ||
        (!trace && (!offset(row.outputBytes) || typeof row.output !== 'string' ||
          !offset(row.revision) || row.revision === 0 || !offset(row.attempt) || !offset(row.startedAt) ||
          (row.completedAt !== null && !offset(row.completedAt)) ||
          typeof row.sessionId !== 'string' || typeof row.worktree !== 'string' || typeof row.before !== 'string' ||
          (row.after !== null && typeof row.after !== 'string') || !list(row.workspaceLineage, v => typeof v === 'string') ||
          !Object.hasOwn(row, 'input') || !Object.hasOwn(row, 'result') ||
          (row.pid !== null && !offset(row.pid)) || (row.metrics !== null && !record(row.metrics))))) {
      throw new Error('Invalid execution row');
    }
    running ||= row.status === 'running';
  }
  if (!trace) verifiedRows.set(rows, { merger, running });
  return running;
}

// A card is an opaque selector. Neither duplicate assignments nor a helper
// aliasing an ordinary task can be accepted, including on a graph delta.
const verifiedViews = new WeakMap<object, object>();
function checkGraphView(value: Pick<DisplayFields, 'planType' | 'mergers' | 'graph'>, view: unknown) {
  if (view === undefined) {
    if (value.mergers?.length) throw new Error('Missing Merger card projection');
    return;
  }
  if (value.planType !== 'graph' || !record(view) || !Array.isArray(view.layers) || !Array.isArray(view.mergerCards)) {
    throw new Error('Invalid graph projection');
  }
  if (verifiedViews.get(view) === value.graph) return;
  const tasks = new Set(value.graph.nodes.map(node => node.id));
  const unscheduled = new Set(tasks);
  for (const row of view.layers) {
    if (!list(row, id => identifier(id) && unscheduled.delete(id))) throw new Error('Invalid graph layer');
  }
  const cards = new Set(tasks);
  const targets = new Set<string>();
  let publication = false;
  for (const card of view.mergerCards) {
    if (!record(card) || !identifier(card.id) || cards.has(card.id) || !isMergerTarget(card.target)) {
      throw new Error('Invalid Merger card');
    }
    cards.add(card.id);
    if (card.target.kind === 'publication') {
      if (publication) throw new Error('Duplicate publication card');
      publication = true;
    } else {
      const node = card.target.value;
      if (!tasks.has(node) || targets.has(node)) throw new Error('Invalid Merger card target');
      targets.add(node);
    }
  }
  const receipt = view.publication;
  const task = (id: unknown) => identifier(id) && tasks.has(id);
  if (receipt !== undefined && (!publication || !record(receipt) || typeof receipt.handoff !== 'boolean' ||
      !list(receipt.producers, task) || !list(receipt.consumers, task))) {
    throw new Error('Invalid publication projection');
  }
  verifiedViews.set(view, value.graph);
}

function validPlan(plan: unknown, base?: Evidence) {
  if (plan === null || (base && plan === base.plan)) return true;
  return record(plan) && list(plan.executionBatches, batch => list(batch, identifier)) &&
    list(plan.rootNodes, identifier) && list(plan.terminals, identifier) &&
    list(plan.warnings, warning => typeof warning === 'string');
}

// Compile and settings write receipts carry the complete settings profile.
// Only preference loading can default an incompatible document.
export function validWireConfig(value: unknown) {
  return record(value) && typeof value.repository === 'string' && validModelProfile(value) &&
    typeof value.autoApprove === 'boolean' && offset(value.maxParallel) && offset(value.maxFeedback) &&
    (value.feedbackEnabled === undefined || typeof value.feedbackEnabled === 'boolean') &&
    (value.postTaskReview === undefined || typeof value.postTaskReview === 'boolean') &&
    (value.isolatedWorkspacesEnabled === undefined || typeof value.isolatedWorkspacesEnabled === 'boolean');
}

function checkGraph(graph: unknown): asserts graph is Graph {
  if (!record(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('Invalid snapshot graph');
  }
  if (verifiedGraphs.has(graph)) return;
  if (graph.nodes.some(node => !record(node) || typeof node.id !== 'string' || typeof node.task !== 'string' ||
      (node.isolatedWorkspace !== undefined && typeof node.isolatedWorkspace !== 'boolean')) ||
      graph.edges.some(edge => !record(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string' ||
        typeof edge.feedback !== 'boolean')) throw new Error('Invalid snapshot graph');
  verifiedGraphs.add(graph);
}

type Preview = Extract<PlanStreamEvent, { type: 'graph_preview' }>;

export function decodeGraphPreview(payload: unknown): Preview {
  if (!record(payload) || !sequence(payload.eventCursor) || !record(payload.graphView)) {
    throw new Error('Invalid graph preview');
  }
  const { eventCursor, graph, graphView } = payload;
  checkGraph(graph);
  checkGraphView({ graph, planType: 'graph' }, graphView);
  return { type: 'graph_preview', eventCursor, graph, graphView: graphView as Preview['graphView'] };
}

function checkDisplay(value: unknown, trace: boolean, base?: Evidence): asserts value is DisplayFields & Record<string, unknown> {
  if (!record(value) || 'snapshot' in value || 'previewGraphView' in value || typeof value.runId !== 'string' || typeof value.originalGoal !== 'string' ||
      'entry' in value || (value.planType === 'graph' ? typeof value.approved !== 'boolean' : 'approved' in value) ||
      typeof value.paused !== 'boolean' || typeof value.base !== 'string' ||
      (value.title !== undefined && typeof value.title !== 'string') ||
      (value.planType === 'serial' ? 'isolatedWorkspaces' in value :
        value.isolatedWorkspaces != null && typeof value.isolatedWorkspaces !== 'boolean') ||
      (value.planType === 'serial'
        ? !validDirectConfig(value.config) || (value.modelConfig != null && !validDirectProfile(value.modelConfig))
        : (value.config !== null && !validWireConfig(value.config)) || (value.modelConfig != null && !validModelProfile(value.modelConfig))) ||
      !validPlan(value.plan, base) || !record(value.feedbackCounts) ||
      (value.feedbackCounts !== base?.feedbackCounts && !Object.values(value.feedbackCounts).every(offset)) ||
      !record(value.graph) || !Array.isArray(value.graph.nodes) ||
      !Array.isArray(value.graph.edges) || !record(value.nodes) || !Array.isArray(value.executions) ||
      !Array.isArray(value.events) || !isRunPhase(value.phase) ||
      (value.stopRequested !== undefined && typeof value.stopRequested !== 'boolean') ||
      (value.runMetrics != null && !record(value.runMetrics)) ||
      (value.planType !== undefined && value.planType !== 'graph' && value.planType !== 'serial') ||
      (value.resultExecution != null && (!record(value.resultExecution) || !identifier(value.resultExecution.status))) ||
      (value.supersededExecutionIds !== base?.supersededExecutionIds && value.supersededExecutionIds !== undefined &&
        !list(value.supersededExecutionIds, identifier))) {
    throw new Error('Invalid browser snapshot');
  }
  checkGraph(value.graph);
  if (trace || !verifiedNodes.has(value.nodes)) {
    let running = false;
    for (const node of Object.values(value.nodes)) {
      if (!record(node) || typeof node.status !== 'string' || !statuses.has(node.status)) throw new Error('Unsupported node status');
      if (!validFailure(node.failureKind) ||
          !optionalTag(node.intervention, ['start', 'passive']) ||
          !optionalTag(node.pendingWork, ['dispatch', 'initial']) ||
          (node.modelConfig !== undefined && !validRoleProfile(node.modelConfig)) ||
          (node.modelOverride !== undefined && typeof node.modelOverride !== 'boolean') ||
          (!trace && (typeof node.canResume !== 'boolean' || !offset(node.revision) || node.revision === 0 ||
            Object.hasOwn(node, 'modelRetry') || typeof node.instruction !== 'string' ||
            (node.head !== null && typeof node.head !== 'string') || (node.error !== null && typeof node.error !== 'string')))) {
        throw new Error('Invalid snapshot node');
      }
      running ||= node.status === 'running';
    }
    if (!trace) verifiedNodes.set(value.nodes, running);
  }
}

export function validateHistoryTrace(value: unknown, runId: string): HistoryTrace {
  checkDisplay(value, true);
  if (!wireId(runId) || value.runId !== runId || ['eventCursor', 'capabilities', 'activityFacts', 'workbench', 'turnOutcome',
    'approvalSequence', 'canResume', 'canContinuePlanner'].some(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid history trace');
  }
  checkEvents(value.events, 0, runId, value.planType);
  runningRows(value.executions, true);
  if (value.mergers !== undefined) runningRows(value.mergers, true, true);
  return value;
}

export function validObservation(result: Pick<SnapshotPollResponse, 'version' | 'activity'>) {
  return !!result && typeof result === 'object' && typeof result.version === 'string' &&
    Array.isArray(result.activity) && result.activity.every(item => item && typeof item.kind === 'string' &&
      Array.isArray(item.nodes) && item.nodes.every((node: unknown) => typeof node === 'string') &&
      (item.phase === undefined || typeof item.phase === 'string'));
}

function checkFields(value: unknown, base?: Evidence): asserts value is WireSnapshot {
  checkDisplay(value, false, base);
  // Cached validation evidence is also used for repeat reads of a write
  // receipt. Only the delta decoder can decide whether this is a patch.
  if (value.observation !== undefined && (!value.runId ||
      !validObservation(value.observation) || !value.observation.version)) {
    throw new Error('Invalid snapshot observation');
  }
  const error = decisionError(value);
  if (error) throw new Error(error);
  const ui = value.workbench;
  if (!record(ui) || typeof ui.blocksEdits !== 'boolean' || typeof ui.sourceFollowup !== 'boolean' ||
      typeof ui.resumingPausedWork !== 'boolean' || typeof ui.hasOtherFailures !== 'boolean' ||
      !optionalTag(ui.graphOverride, ['paused', 'pausing', 'running', 'merging']) ||
      !optionalTag(ui.publication, ['failed', 'publishing', 'merging'])) {
    throw new Error('Invalid workbench projection');
  }
  checkGraphView(value, ui.graphView);
  const stop = ui.directStop;
  if (stop !== undefined) {
    // Check references against this response, never infer eligibility or
    // synthesize a missing target. Slots count even the retired attempts.
    if (value.planType !== 'serial' || !record(stop)) throw new Error('Invalid Direct Stop target');
    const fields = Object.keys(stop).length;
    const writer = value.executions.at(-1);
    const valid = 'executionId' in stop
      ? fields === 1 && identifier(stop.executionId) && stop.executionId.trim() &&
        writer?.node === 'task' && writer.id === stop.executionId
      : fields === 2 && stop.directStartIndex === value.executions.length && stop.directStartSequence === value.eventCursor;
    if (!valid) throw new Error('Invalid Direct Stop target');
  }
  const recovery = ui.directRecovery;
  if (value.planType === 'serial' ? !record(recovery) ||
      !identifier(recovery.action) || !['resume', 'wait', 'new', 'reinvoke', 'none'].includes(recovery.action) ||
      !identifier(recovery.reason) || recovery.recoverySequence !== value.eventCursor ||
      (recovery.executionId !== undefined && !identifier(recovery.executionId)) ||
      (recovery.action === 'resume' && !value.nodes.task?.canResume)
    : recovery !== undefined) throw new Error('Invalid Direct recovery');
  checkHistory(value, base);
  const plan = value.planning;
  if (plan != null && plan !== base?.planning) checkSummary(plan);
  const facts = value.activityFacts;
  if (!record(facts) || facts.plannerRunning !== (plan?.status === 'running') ||
      facts.executionRunning !== runningRows(value.executions, false) ||
      facts.mergerRunning !== (value.mergers !== undefined && runningRows(value.mergers, false, true)) ||
      // A live input merger can project a running node as waiting.
      typeof facts.nodeRunning !== 'boolean' || (facts.nodeRunning !== verifiedNodes.get(value.nodes) &&
        !(facts.nodeRunning && facts.mergerRunning)) ||
      facts.resultRunning !== (value.resultExecution?.status === 'running') ||
      facts.publishing !== (value.phase === 'publishing' || value.phase === 'merging')) {
    throw new Error('Invalid snapshot activity');
  }
  if (!value.runId && (value.planningId || plan || value.executions.length || value.mergers?.length ||
      value.graph.nodes.length || value.graph.edges.length || Object.keys(value.nodes).length ||
      value.resultExecution || value.stopRequested || value.publication || value.plan || value.planType ||
      value.originalGoal || value.base || value.config || value.modelConfig || value.title || value.batchHandoff ||
      Object.keys(value.feedbackCounts).length || value.supersededExecutionIds?.length)) {
    throw new Error('Invalid Home snapshot');
  }
}

function verifyEvents({ events, runId, planType }: WireSnapshot) {
  const prefix = verified.get(events);
  if (prefix && events.length && (prefix.runId !== runId || prefix.planType !== planType)) throw new Error('Foreign snapshot event prefix');
  if (prefix?.length === events.length && prefix.sequence === (events.at(-1)?.sequence ?? 0)) return prefix;
  return { runId, planType, sequence: checkEvents(events, 0, runId, planType), length: events.length, id: Symbol() };
}

/** Same decoder for the original response, a cached base and receipt read-back. */
export function validateSnapshot(value: unknown): WireSnapshot {
  const prior = record(value) ? checked.get(value) : undefined;
  checkFields(value, prior);
  const prefix = verifyEvents(value);
  checkOutcome(value, prior?.events === value.events ? prior : undefined);
  verified.set(value.events, prefix);
  return remember(value);
}

export function validateRunSnapshot(value: unknown, requested?: string): WireSnapshot {
  const snapshot = validateSnapshot(value);
  if (!snapshot.runId || (requested !== undefined && requested !== snapshot.runId)) {
    throw new Error('Snapshot Run does not match its requested Run');
  }
  return snapshot;
}

export function isHomeSnapshot(snapshot: WireSnapshot): snapshot is HomeSnapshot {
  return snapshot.runId === '' && snapshot.eventCursor === 0;
}

// A failed attempt's first output can disprove preparation-only recovery
// (model/recovery_hints.rs). This is not a new business decision: the only
// allowed change is withdrawal of existing recovery rights. Membership,
// attempt identity and monotone byte counts are checked before this call.
function consistentRecovery(base: WireSnapshot, next: WireSnapshot) {
  // Direct host liveness can change while the journal is unchanged. Only
  // this transient action is allowed to differ without a new business fact.
  const before = base.workbench;
  const sameView = base.planType === 'serial'
    ? shareJson(before, { ...next.workbench, directRecovery: before.directRecovery }) === before
    : shareJson(before, next.workbench) === before;
  if (sameView && base.canResume === next.canResume && shareJson(base.capabilities, next.capabilities) === base.capabilities &&
      shareJson(base.nodes, next.nodes) === base.nodes) return true;
  if ((base.planType === 'graph' && !base.approved) || (next.canResume && !base.canResume)) return false;

  const superseded = new Set(base.supersededExecutionIds);
  const seen = new Set<string>();
  const nodes = { ...base.nodes };
  let lateOutput = false;
  for (let i = base.executions.length - 1; i >= 0; i--) {
    const row = base.executions[i];
    if (superseded.has(row.id) || seen.has(row.node)) continue;
    seen.add(row.node);
    const node = base.nodes[row.node];
    if (node?.status !== 'blocked' || row.status !== 'failed' ||
        row.outputBytes !== 0 || next.executions[i].outputBytes === 0) continue;
    lateOutput = true;
    if (node.canResume && next.nodes[row.node]?.canResume === false) nodes[row.node] = { ...node, canResume: false };
  }
  if (!lateOutput || shareJson(nodes, next.nodes) !== nodes) return false;
  const revoked = base.canResume && !next.canResume;
  if (revoked && Object.values(nodes).some(node => node.canResume)) return false;
  // Withdrawing the last recovery grant can retire the paused label too.
  if (!sameView) {
    if (!revoked || base.paused || !base.capabilities.resume.allowed || base.workbench.graphOverride !== 'paused') return false;
    const { graphOverride: _old, ...before } = base.workbench;
    const { graphOverride: _next, ...after } = next.workbench;
    if (shareJson(before, after) !== before) return false;
  }
  const capabilities = revoked && !base.paused && base.capabilities.resume.allowed
    ? { ...base.capabilities, resume: { allowed: false, reason: 'no_recovery' as const } }
    : base.capabilities;
  return shareJson(capabilities, next.capabilities) === capabilities;
}

// Poll versions are opaque. Log bytes alone must never grant a decision.
export function checkSnapshotOrder(base: WireSnapshot, next: WireSnapshot) {
  if (base.runId !== next.runId || base.planType !== next.planType || next.eventCursor < base.eventCursor) throw new Error('Stale snapshot');
  if (base.eventCursor !== next.eventCursor) return;
  for (const key of ['turnOutcome', 'activityFacts', 'canContinuePlanner',
    'approvalSequence', 'approved', 'paused', 'phase', 'stopRequested', 'planType', 'planningId',
    'graph', 'events', 'plannerHistory', 'executionHistory', 'deliveryFacts', 'supersededExecutionIds',
    'originalGoal', 'modelConfig', 'base', 'feedbackCounts', 'isolatedWorkspaces', 'batchHandoff',
    'config', 'plan', 'planning', 'resultExecution', 'publication'] as const) {
    if (shareJson(base[key], next[key]) !== base[key]) throw new Error('Inconsistent snapshot at same cursor');
  }
  // A full read or general delta can replace entire arrays. Protect the
  // same membership and failure evidence as the indexed output path.
  for (const key of ['executions', 'mergers'] as const) {
    const before = base[key], rows = next[key];
    if (outputRows(before, rows)) continue;
    if (!before || !rows || before.length !== rows.length || rows.some((row, i) => {
      const old = before[i];
      if (old === row) return false;
      const { outputBytes, metrics, pid, output } = row;
      const allowed = { ...old, outputBytes, metrics, pid, output };
      return outputBytes < old.outputBytes || shareJson(allowed, row) !== allowed;
    })) throw new Error('Invalid same-cursor execution replacement');
  }
  if (!consistentRecovery(base, next)) throw new Error('Inconsistent snapshot at same cursor');
}

const outputKeys = new Set(['id', 'index', 'merger', 'outputBytes', 'pid', 'metrics']);
function applyOutput(base: WireSnapshot, delta: SnapshotDelta) {
  const updates = delta.executionUpdates;
  if (!Array.isArray(updates) || !updates.length || delta.events.length ||
      delta.removed.length || Object.keys(delta.set).some(key => key !== 'runMetrics')) {
    throw new Error('Invalid output delta');
  }
  const changed: Partial<Pick<WireSnapshot, 'executions' | 'mergers'>> = {};
  for (const patch of updates) {
    if (!record(patch) || Object.keys(patch).some(k => !outputKeys.has(k)) ||
        typeof patch.merger !== 'boolean' || !offset(patch.index) ||
        !identifier(patch.id) || !offset(patch.outputBytes) || (patch.pid !== null && !offset(patch.pid)) ||
        (patch.metrics !== undefined && patch.metrics !== null && !record(patch.metrics))) {
      throw new Error('Invalid execution update');
    }
    const key = patch.merger ? 'mergers' : 'executions';
    const source = base[key], row = source?.[patch.index];
    if (!source || !row || row.id !== patch.id || row.status !== 'running' || patch.outputBytes < row.outputBytes) {
      throw new Error('Execution update does not match base');
    }
    let rows = changed[key];
    if (!rows) {
      rows = changed[key] = source.slice();
      const id = rowIds.get(source) ?? Symbol();
      rowIds.set(source, id);
      rowParents.set(rows, { id, positions: [] });
      // Only the log fields of an existing running attempt may change.
      verifiedRows.set(rows, { merger: patch.merger, running: true });
    }
    if (rows[patch.index] !== row) throw new Error('Duplicate execution update');
    rowParents.get(rows)!.positions.push(patch.index);
    rows[patch.index] = { ...row, outputBytes: patch.outputBytes, pid: patch.pid,
      ...(patch.metrics !== undefined ? { metrics: shareJson(row.metrics, patch.metrics) } : {}) };
  }
  return changed;
}

export function applySnapshotDelta(input: Snapshot, baseVersion: string, version: string, delta: SnapshotDelta): WireSnapshot {
  // A shared prefix proves neither the enclosing observation nor its owner.
  const base = validateRunSnapshot(input);
  const prefix = verified.get(base.events);
  if (base.observation !== undefined || !record(delta) || ('runId' in delta && delta.runId !== base.runId) ||
      !identifier(baseVersion) || !identifier(version) || baseVersion === version ||
      delta.baseVersion !== baseVersion || delta.version !== version ||
      !record(delta.set) || Object.hasOwn(delta.set, 'observation') || !Array.isArray(delta.removed) ||
      delta.removed.some(key => typeof key !== 'string' || Object.hasOwn(delta.set, key)) ||
      !Array.isArray(delta.events) || !prefix || delta.afterSequence !== prefix.sequence ||
      Object.hasOwn(delta.set, 'events') || Object.hasOwn(delta.set, 'runId') ||
      delta.removed.includes('events') || delta.removed.includes('runId') || delta.removed.includes('observation')) {
    throw new Error('Invalid snapshot delta base or payload');
  }
  const last = checkEvents(delta.events, base.eventCursor, base.runId, base.planType);
  // Reusing an old projection after a receipt append could leave an expired
  // queue action enabled. Ordinary output patches still reuse the full index.
  const reuseDelivery = !Object.hasOwn(delta.set, 'deliveryFacts') || delta.set.deliveryFacts === base.deliveryFacts;
  if (base.deliveryFacts && reuseDelivery && delta.events.some(event =>
      event.type === 'steered' || event.type === 'node_steer_status' ||
      event.type === 'planner_steer_submitted' || event.type === 'planner_steer_status')) {
    throw new Error('Invalid delivery facts');
  }
  const events = delta.events.length ? [...base.events, ...delta.events] : base.events;
  // Spread defines own properties even for a literal __proto__ key.
  const next: Record<string, unknown> = { ...base, ...delta.set, events,
    ...(delta.executionUpdates !== undefined && applyOutput(base, delta)) };
  for (const key of delta.removed) delete next[key];
  checkFields(next, base);
  checkOutcome(next, checked.get(base));
  checkSnapshotOrder(base, next);
  if (delta.events.length) {
    verified.set(events, { runId: base.runId, planType: base.planType, sequence: last, length: events.length, id: Symbol(), parent: prefix.id });
  }
  return remember(next);
}
