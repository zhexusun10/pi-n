import type { Execution, ImageAttachment, Snapshot } from "../types";
import { createUuid } from "../lib/uuid";
import { unregisterImageBlobUrl } from "./originalImagePreview";
import { runStorageKey } from "./appStorage";
import { snapshotEventSequence } from "./snapshotOrdering";
import { loadDraftTexts, updateDraftTexts } from "./draftStorage";
import { ambientHookSummary } from "./ambientHookMessage";

export interface RecalledMessage { text: string; images?: ImageAttachment[] }
export type QueuedMessageAction = "send" | "withdraw";
export interface QueuedMessageSelection { id: string; action: QueuedMessageAction }
export type ExecutionQueue = { runId: string; node: string; executionId: string; planningId?: never };
export type PlannerQueue = { runId: string; planningId: string; node?: never; executionId?: never };
export type QueueOwner = ExecutionQueue | PlannerQueue;

/** The viewed conversation decides the action, not the state at dispatch.
 * A continuation names a failed attempt but does not own its live queue. */
export type ComposerDestination =
  | { kind: "starting"; target: { runId: string } }
  | { kind: "revision"; target: { runId: string } }
  | { kind: "planner"; target: PlannerQueue }
  | { kind: "intervene"; target: { runId: string; node: string }; recoverySequence: number }
  | { kind: "steer"; target: ExecutionQueue; role: "task" | "merger"; recoverySequence: number }
  | { kind: "continue"; target: ExecutionQueue; recoverySequence: number };

/** null blocks an unresolved live target; undefined means idle or new. */
export function liveQueue(destination?: ComposerDestination | null): QueueOwner | null | undefined {
  if (destination === null || destination?.kind === "starting") return null;
  if (destination?.kind === "steer" || destination?.kind === "planner") return destination.target;
}

export function plannerDestination(runId: string, queue?: PlannerQueue | null): ComposerDestination | null {
  if (queue === null || runId.startsWith("pending-")) return null;
  return queue ? { kind: "planner", target: queue } : { kind: "revision", target: { runId } };
}

// Use the attempt projected in the pane, not another search by wire name:
// tasks can be called "planner", "merger" or even "merge:<node>".
export function executionDestination(state: Snapshot, stopped: ReadonlySet<string>, role: "task" | "merger",
  node: string | undefined, attempt: Execution | undefined): ComposerDestination | null {
  const { runId } = state;
  // Direct can be promoted before its task exists. Keep its Run-scoped
  // startup rejection distinct from a new conversation or a revision.
  if (!node && role === "task") return { kind: "starting", target: { runId } };
  if (!node || !runId || runId.startsWith("pending-") || (attempt && attempt.node !== node)) return null;
  // Capture the authorization with the destination, before an upload or
  // image conversion can yield to a newer Pause. It is not a queue field.
  const recoverySequence = snapshotEventSequence(state);
  if (role === "task" && attempt?.status !== "running") {
    return state.nodes[node]?.status === "running" ? null : { kind: "intervene", target: { runId, node }, recoverySequence };
  }
  if (!attempt?.id || state.supersededExecutionIds?.includes(attempt.id)) return null;
  const target = { runId, node, executionId: attempt.id };
  if (role === "merger" && attempt.status === "failed") return { kind: "continue", target, recoverySequence };
  if (attempt.status !== "running" || attempt.completedAt != null || stopped.has(attempt.id)) return null;
  return { kind: "steer", role, target, recoverySequence };
}

export interface ComposerSubmission {
  requestId: string;
  destination?: ComposerDestination;
  sentAt?: number;
  files?: File[];
  images?: ImageAttachment[];
  rawText?: string;
  literalSlash?: boolean;
  displayText?: string;
  mode?: "followUp" | "steer";
  interrupt?: boolean;
}

export interface ComposerDraftAttachment {
  file: File;
  imagePreview: string | null;
  previewIsObjectUrl?: boolean;
  previewError?: boolean;
  attachmentId: string;
  uploadedPath?: string;
  uploadedContext?: { repository?: string; runId?: string; node?: string };
}
interface RecallState { revision: number; images: ImageAttachment[]; pending: boolean; pendingAction?: QueuedMessageAction }
const EMPTY: RecallState = { revision: 0, images: [], pending: false };
const EMPTY_ATTACHMENTS: readonly ComposerDraftAttachment[] = [];

export function revokePreview(attachment: ComposerDraftAttachment | null | undefined) {
  if (
    attachment?.previewIsObjectUrl &&
    attachment.imagePreview &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    unregisterImageBlobUrl(attachment.imagePreview);
    URL.revokeObjectURL(attachment.imagePreview);
  }
}

/** Run-owned drafts outlive individual composers. Typing stays uncontrolled;
 * only recalls/attachment changes notify subscribers. Failed recalls retain
 * their request identity so retrying cannot clear a newer queue. */
export class ComposerDrafts {
  private readonly texts = new Map<string, { text: string }>();
  private storageKey?: string;
  private readonly lifetime = new AbortController();
  private readonly stopRecoveries = new Map<string, { id: string; active: boolean }>();

  static viewKey(selected = "", mergerId = "") {
    return JSON.stringify([selected, mergerId]);
  }

  dispose() {
    this.lifetime.abort();
    this.bindStorage(undefined);
    this.clearAllAttachments();
  }

  bindStorage(storageKey?: string) {
    this.storageKey = storageKey;
    if (!storageKey) return;
    // The user can type before run_started assigns the provisional Run its durable ID.
    if (this.texts.size) {
      updateDraftTexts(storageKey, drafts => {
        for (const [key, { text }] of this.texts) drafts[key] = text;
      });
    }
    for (const [key, text] of Object.entries(loadDraftTexts(storageKey))) {
      if (!this.texts.has(key)) this.texts.set(key, { text });
    }
  }

  get(key: string) { return this.texts.get(key)?.text; }
  set(key: string, text: string) {
    // Re-mounting a recalled draft can echo its current text via onChange.
    if (this.get(key) === text) return;
    this.texts.set(key, { text });
    // Save at mutation time, including recalled messages. Desktop shutdown
    // need not deliver an unload event or run React effect cleanups.
    if (this.storageKey) updateDraftTexts(this.storageKey, drafts => { drafts[key] = text; });
  }
  delete(key: string) {
    const previous = this.get(key);
    if (!this.texts.delete(key)) return;
    // A different window may have edited this composer since we last saw it.
    if (this.storageKey) updateDraftTexts(this.storageKey, drafts => {
      if (drafts[key] !== previous) return false;
      delete drafts[key];
    });
  }

  // Retyping the same text after navigation creates a different draft.
  // No additional write or persisted marker is needed to fence its receipt.
  captureSubmission(key: string) {
    const draft = this.texts.get(key);
    const images = this.recall(key).images;
    return () => {
      const current = this.recall(key);
      if (this.texts.get(key) !== draft || current.images !== images) return false;
      this.delete(key);
      this.update(key, { images: [], revision: current.revision + 1 });
      return true;
    };
  }

  // Direct trusts project resources; a Planner must never adopt its process.
  readonly extensionDraftIds = new Map<string, string>();
  static extensionKey(key: string, mode?: string) {
    return JSON.stringify([key, mode === 'graph' ? 'graph' : 'serial']);
  }
  private recalls = new Map<string, RecallState>();
  private attachmentLists = new Map<string, ComposerDraftAttachment[]>();
  private listeners = new Set<() => void>();
  private requests = new Map<string, { id: string; promise?: Promise<void> }>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private notify() {
    for (const listener of this.listeners) listener();
  }
  recall = (key: string): RecallState => this.recalls.get(key) ?? EMPTY;
  attachments = (key: string): readonly ComposerDraftAttachment[] => this.attachmentLists.get(key) ?? EMPTY_ATTACHMENTS;
  attachment = (key: string): ComposerDraftAttachment | null => this.attachmentLists.get(key)?.[0] ?? null;
  private update(key: string, patch: Partial<RecallState>) {
    this.recalls.set(key, { ...this.recall(key), ...patch });
    this.notify();
  }
  setImages(key: string, images: ImageAttachment[]) { this.update(key, { images }); }
  setAttachments(key: string, next: readonly ComposerDraftAttachment[], options?: { revokeReplaced?: boolean }) {
    const prev = this.attachmentLists.get(key) ?? [];
    const shouldRevoke = options?.revokeReplaced !== false;
    if (shouldRevoke && prev.length > 0) {
      const retainedUrls = new Set(next.map(item => item.imagePreview).filter(Boolean));
      for (const old of prev) {
        if (!old.imagePreview || !retainedUrls.has(old.imagePreview)) {
          revokePreview(old);
        }
      }
    }
    if (next.length > 0) {
      this.attachmentLists.set(key, [...next]);
    } else if (!this.attachmentLists.delete(key)) {
      return;
    }
    this.notify();
  }
  addAttachments(key: string, items: readonly ComposerDraftAttachment[]) {
    if (items.length === 0) return;
    const prev = this.attachmentLists.get(key) ?? [];
    this.attachmentLists.set(key, [...prev, ...items]);
    this.notify();
  }
  updateAttachment(key: string, attachmentId: string, patch: Partial<ComposerDraftAttachment>) {
    const prev = this.attachmentLists.get(key);
    if (!prev) return;
    const index = prev.findIndex(item => item.attachmentId === attachmentId);
    if (index === -1) return;
    const current = prev[index];
    const updated: ComposerDraftAttachment = { ...current, ...patch };
    if (current.imagePreview && current.imagePreview !== updated.imagePreview) {
      revokePreview(current);
    }
    const next = [...prev];
    next[index] = updated;
    this.attachmentLists.set(key, next);
    this.notify();
  }
  removeAttachment(key: string, attachmentId: string, options?: { revoke?: boolean }): ComposerDraftAttachment | null {
    const prev = this.attachmentLists.get(key);
    if (!prev) return null;
    const index = prev.findIndex(item => item.attachmentId === attachmentId);
    if (index === -1) return null;
    const removed = prev[index];
    if (options?.revoke !== false) revokePreview(removed);
    const next = prev.filter((_, i) => i !== index);
    if (next.length > 0) this.attachmentLists.set(key, next);
    else this.attachmentLists.delete(key);
    this.notify();
    return removed;
  }
  moveAttachments(fromKey: string, toKey: string) {
    if (fromKey === toKey) return;
    const source = this.attachmentLists.get(fromKey);
    if (!source || source.length === 0) return;
    const target = this.attachmentLists.get(toKey) ?? [];
    this.attachmentLists.set(toKey, [...target, ...source]);
    this.attachmentLists.delete(fromKey);
    this.notify();
  }
  setAttachment(key: string, attachment: ComposerDraftAttachment | null) {
    this.setAttachments(key, attachment ? [attachment] : []);
  }
  clearAttachment(key: string, options?: { revoke?: boolean }) {
    this.setAttachments(key, [], { revokeReplaced: options?.revoke });
  }
  clearAttachments(key: string, options?: { revoke?: boolean }) {
    this.clearAttachment(key, options);
  }
  clearAllAttachments(options?: { revoke?: boolean }) {
    if (this.attachmentLists.size === 0) return;
    if (options?.revoke !== false) {
      for (const items of this.attachmentLists.values()) {
        for (const item of items) revokePreview(item);
      }
    }
    this.attachmentLists.clear();
    this.notify();
  }
  // A stopped execution has one final queue. Coalesce repeated controls
  // through completion without ever locking the interactive composer.
  async recoverStopped(key: string, owner: ExecutionQueue, work: (signal: AbortSignal, requestId: string) => Promise<RecalledMessage[]>) {
    const { signal } = this.lifetime;
    const scope = JSON.stringify([owner.runId, owner.node, owner.executionId]);
    const request = this.stopRecoveries.get(scope);
    if (signal.aborted || request?.active) return;
    // A failed read may have lost a committed receipt. Reuse its ID even
    // when the next check comes from a later Stop of the same attempt.
    const id = request?.id ?? createUuid();
    this.stopRecoveries.set(scope, { id, active: true });
    try {
      const messages = await work(signal, id);
      if (!signal.aborted && messages.length) this.appendRecall(key, messages);
    } catch (error) {
      this.stopRecoveries.set(scope, { id, active: false });
      if (!signal.aborted) throw error;
    }
  }

  private appendRecall(key: string, messages: RecalledMessage[], patch?: Partial<RecallState>) {
    const current = this.recall(key);
    const text = messages.map(message => {
      // Reopen an unconsumed Hook request without paths or a stale destination.
      const summary = ambientHookSummary(message.text);
      return summary === message.text ? summary : `/ambienthook ${summary}`;
    }).filter(Boolean).join("\n\n");
    this.set(key, [this.get(key) ?? "", text].filter(Boolean).join("\n\n"));
    this.update(key, { ...patch, revision: current.revision + 1,
      images: [...current.images, ...messages.flatMap(message => message.images ?? [])] });
  }

  queueAction(key: string, owner: QueueOwner, work: (requestId: string) => Promise<RecalledMessage[]>,
    selected?: QueuedMessageSelection): Promise<void> {
    const action = selected?.action ?? "withdraw";
    const scope = JSON.stringify([owner.runId, owner.node, owner.executionId, owner.planningId, action, selected?.id]);
    const request = this.requests.get(scope) ?? { id: createUuid() };
    if (request.promise) return request.promise;
    if (this.recall(key).pending) return Promise.resolve();
    this.requests.set(scope, request);
    const done = { pending: false, pendingAction: undefined };
    // Reserve the shared result before invoking work: it can reenter synchronously.
    // Dispatch in this turn, before notifying listeners that can switch the view.
    let start!: () => void;
    const receipt = new Promise<RecalledMessage[]>(resolve => {
      const dispatch = async () => work(request.id);
      start = () => resolve(dispatch());
    });
    request.promise = receipt.then(messages => {
      this.requests.delete(scope);
      if (this.lifetime.signal.aborted) return;
      if (action === "send" || !messages.length) this.update(key, done);
      else this.appendRecall(key, messages, done);
    }, error => {
      // An unconfirmed send may already have interrupted Pi. Keep the
      // operation ID on retry, just as for a lost withdrawal receipt.
      request.promise = undefined;
      this.update(key, done);
      throw error;
    });
    this.recalls.set(key, { ...this.recall(key), pending: true, pendingAction: action });
    start();
    this.notify();
    return request.promise;
  }
}

/** One text record per durable Run. Home and provisional composers stay unbound. */
export class RunComposerDrafts {
  private readonly runs = new Map<string, ComposerDrafts>();
  private readonly dataPath: string;

  constructor(dataPath: string) {
    this.dataPath = dataPath;
  }

  private storageKey(runId: string) {
    return runStorageKey(`pi_n_composer_drafts:${runId}`, this.dataPath);
  }

  forRun(runId: string, workspace: string) {
    const key = runId || JSON.stringify([workspace, "unbound"]);
    let drafts = this.runs.get(key);
    if (!drafts) {
      drafts = new ComposerDrafts();
      if (runId && !runId.startsWith("pending-")) drafts.bindStorage(this.storageKey(runId));
      this.runs.set(key, drafts);
    }
    return drafts;
  }

  promote(provisionalId: string, runId: string) {
    const drafts = this.runs.get(provisionalId);
    if (!drafts) return;
    drafts.bindStorage(this.storageKey(runId));
    this.runs.set(runId, drafts);
    this.runs.delete(provisionalId);
  }

  remove(runId: string) {
    // Disarm late recall completions, and also remove drafts never opened this session.
    this.runs.get(runId)?.dispose();
    this.runs.delete(runId);
    try { localStorage.removeItem(this.storageKey(runId)); } catch { }
  }
}
