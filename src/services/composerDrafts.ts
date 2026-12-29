import type { ImageAttachment } from "../types";
import { createUuid } from "../lib/uuid";
import { unregisterImageBlobUrl } from "./originalImagePreview";
import { runStorageKey } from "./appStorage";
import { loadDraftTexts, updateDraftTexts } from "./draftStorage";
import { ambientHookSummary } from "./ambientHookMessage";

export interface RecalledMessage { text: string; images?: ImageAttachment[] }
export type QueuedMessageAction = "send" | "withdraw";
export interface QueuedMessageSelection { id: string; action: QueuedMessageAction }
export type ExecutionQueue = { runId: string; node: string; executionId: string; planningId?: never };
export type PlannerQueue = { runId: string; planningId: string; node?: never; executionId?: never };
export type QueueOwner = ExecutionQueue | PlannerQueue;

export type AttachmentTarget = { node?: string; mergerId?: never } | { mergerId: string; node?: never };
export type AttachmentContext = AttachmentTarget & { runId?: string };

export interface ComposerDraftAttachment {
  file: File;
  imagePreview: string | null;
  previewIsObjectUrl?: boolean;
  previewError?: boolean;
  attachmentId: string;
  uploadedPath?: string;
  uploadedContext?: AttachmentContext & { repository?: string };
}
interface RecallState { revision: number; images: ImageAttachment[]; pending: boolean; pendingAction?: QueuedMessageAction }
const EMPTY: RecallState = { revision: 0, images: [], pending: false };
interface AttachmentSlot {
  readonly generation: number;
  readonly items: readonly ComposerDraftAttachment[];
}
const EMPTY_SLOT: AttachmentSlot = { generation: 0, items: [] };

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
  private readonly claims = new Map<string, symbol>();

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
    this.claims.delete(key);
    this.writeText(key, text);
  }

  private writeText(key: string, text: string, automatic = false) {
    const previous = this.get(key);
    this.texts.set(key, { text });
    // A background recovery must not overwrite a newer draft from another window.
    if (this.storageKey) updateDraftTexts(this.storageKey, drafts => {
      if (automatic && drafts[key] !== previous) return false;
      drafts[key] = text;
    });
  }
  delete(key: string) {
    const previous = this.get(key);
    if (!this.texts.delete(key)) return;
    this.claims.delete(key);
    // A different window may have edited this composer since we last saw it.
    if (this.storageKey) updateDraftTexts(this.storageKey, drafts => {
      if (drafts[key] !== previous) return false;
      delete drafts[key];
    });
  }

  // Capture before preparation, claim at dispatch. A remounted composer or a
  // Stop recovery must see the next draft, not a copy of the submitted input.
  captureSubmission(key: string) {
    const draft = this.texts.get(key);
    const images = this.recall(key).images;
    const slot = this.attachmentSlot(key);
    const take = () => {
      const current = this.recall(key);
      const files = this.attachmentSlot(key);
      if (this.lifetime.signal.aborted || this.texts.get(key) !== draft || current.images !== images ||
          files.generation !== slot.generation || files.items.length !== slot.items.length ||
          files.items.some((item, i) => item.attachmentId !== slot.items[i].attachmentId)) return;
      const claim = Symbol();
      this.delete(key);
      this.replaceSlot(key, []);
      this.claims.set(key, claim);
      this.update(key, { images: [], revision: current.revision + 1 });
      return (accepted: boolean) => {
        const owns = this.claims.get(key) === claim;
        if (owns) this.claims.delete(key);
        if (accepted || !owns || this.lifetime.signal.aborted) {
          for (const item of files.items) revokePreview(item);
          return;
        }
        // A definite rejection restores the original before any confirmed
        // recalls, but never replaces a new edit or a second submission.
        const latest = this.recall(key);
        if (draft?.text) this.writeText(key, [draft.text, this.get(key)].filter(Boolean).join("\n\n"), true);
        if (files.items.length) this.replaceSlot(key, files.items);
        this.update(key, { images: [...images, ...latest.images], revision: latest.revision + 1 });
      };
    };
    return {
      // A local command can report that it consumed the draft after navigation.
      accept() { take()?.(true); },
      async dispatch(send: () => Promise<boolean>) {
        const finish = take();
        if (!finish) return false;
        let accepted = false;
        try {
          accepted = await send();
          return accepted;
        } finally {
          finish(accepted);
        }
      },
    };
  }

  private recalls = new Map<string, RecallState>();
  // An explicit removal belongs to the current slot. A send, transfer or
  // replacement ends its lifetime, even when the same component stays mounted.
  private attachmentSlots = new Map<string, AttachmentSlot>();
  private generation = 0;
  private replaceSlot(key: string, items: readonly ComposerDraftAttachment[]) {
    this.claims.delete(key);
    if (items.length) this.attachmentSlots.set(key, { generation: ++this.generation, items });
    else this.attachmentSlots.delete(key);
  }
  private editSlot(key: string, items: readonly ComposerDraftAttachment[]) {
    const prior = this.attachmentSlots.get(key);
    if (prior) this.attachmentSlots.set(key, { generation: prior.generation, items });
    else this.replaceSlot(key, items);
    this.notify();
  }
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
  attachmentSlot = (key: string): AttachmentSlot => this.attachmentSlots.get(key) ?? EMPTY_SLOT;
  attachments = (key: string) => this.attachmentSlot(key).items;
  attachment = (key: string): ComposerDraftAttachment | null => this.attachments(key)[0] ?? null;
  private update(key: string, patch: Partial<RecallState>) {
    this.recalls.set(key, { ...this.recall(key), ...patch });
    this.notify();
  }
  setImages(key: string, images: ImageAttachment[]) {
    this.claims.delete(key);
    this.update(key, { images });
  }
  setAttachments(key: string, next: readonly ComposerDraftAttachment[], options?: { revokeReplaced?: boolean }) {
    const prev = this.attachments(key);
    const shouldRevoke = options?.revokeReplaced !== false;
    if (shouldRevoke && prev.length > 0) {
      const retainedUrls = new Set(next.map(item => item.imagePreview).filter(Boolean));
      for (const old of prev) {
        if (!old.imagePreview || !retainedUrls.has(old.imagePreview)) {
          revokePreview(old);
        }
      }
    }
    if (!next.length && !this.attachmentSlots.has(key)) return;
    this.replaceSlot(key, [...next]);
    this.notify();
  }
  addAttachments(key: string, items: readonly ComposerDraftAttachment[]) {
    if (items.length === 0) return;
    this.editSlot(key, [...this.attachments(key), ...items]);
  }
  updateAttachment(key: string, attachmentId: string, patch: Partial<ComposerDraftAttachment>) {
    const prev = this.attachments(key);
    const index = prev.findIndex(item => item.attachmentId === attachmentId);
    if (index === -1) return;
    const current = prev[index];
    const updated: ComposerDraftAttachment = { ...current, ...patch };
    if (current.imagePreview && current.imagePreview !== updated.imagePreview) {
      revokePreview(current);
    }
    const next = [...prev];
    next[index] = updated;
    this.editSlot(key, next);
  }
  removeAttachment(key: string, attachmentId: string, options?: { revoke?: boolean }): ComposerDraftAttachment | null {
    const prev = this.attachments(key);
    const index = prev.findIndex(item => item.attachmentId === attachmentId);
    if (index === -1) return null;
    const removed = prev[index];
    if (options?.revoke !== false) revokePreview(removed);
    const next = prev.filter((_, i) => i !== index);
    this.editSlot(key, next);
    return removed;
  }
  takeAttachments(key: string): ComposerDraftAttachment[] {
    const items = [...this.attachments(key)];
    this.clearAttachments(key, { revoke: false });
    return items;
  }
  acceptAttachments(key: string, submitted: AttachmentSlot) {
    // A rollback can return the same file objects to a new owner. Match
    // the original slot as well as the exact IDs, not object or file names.
    if (!submitted.items.length || this.attachmentSlot(key).generation !== submitted.generation) return;
    const ids = new Set(submitted.items.map(item => item.attachmentId));
    const current = this.attachments(key);
    const retained = current.filter(item => !ids.has(item.attachmentId));
    if (retained.length !== current.length) this.setAttachments(key, retained);
  }
  moveAttachments(fromKey: string, toKey: string) {
    if (fromKey === toKey) return;
    const source = this.attachments(fromKey);
    if (!source.length) return;
    this.replaceSlot(toKey, [...this.attachments(toKey), ...source]);
    this.attachmentSlots.delete(fromKey);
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
    if (this.attachmentSlots.size === 0) return;
    if (options?.revoke !== false) {
      for (const { items } of this.attachmentSlots.values()) {
        for (const item of items) revokePreview(item);
      }
    }
    this.attachmentSlots.clear();
    this.notify();
  }
  // A stopped execution has one final queue. Coalesce repeated controls
  // through completion without ever locking the interactive composer.
  async recoverStopped<T>(key: string, owner: ExecutionQueue,
    work: (signal: AbortSignal, requestId: string) => Promise<T>,
    settle: (receipt: T, requestId: string) => RecalledMessage[],
  ) {
    const { signal } = this.lifetime;
    const scope = JSON.stringify([owner.runId, owner.node, owner.executionId]);
    const request = this.stopRecoveries.get(scope);
    if (signal.aborted || request?.active) return;
    // A failed read may have lost a committed receipt. Reuse its ID even
    // when the next check comes from a later Stop of the same attempt.
    const id = request?.id ?? createUuid();
    this.stopRecoveries.set(scope, { id, active: true });
    try {
      const receipt = await work(signal, id);
      if (signal.aborted) return;
      // A poll or navigation can commit between the HTTP continuation and
      // this one. Check the claim and append in the same synchronous turn.
      const messages = settle(receipt, id);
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
    if (text) this.writeText(key, [this.get(key), text].filter(Boolean).join("\n\n"), true);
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
      // A failed lookup may have lost a receipt. Retry with the original ID.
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
