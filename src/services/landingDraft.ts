import type { ComposerDrafts } from "./composerDrafts";
import { decodeDraftTexts } from "./draftStorage";
import { workspaceKey } from "./workspaceConversations";

export const LANDING_GOAL_STORAGE_KEY = "pi_n_landing_goal_drafts";

export function landingDraftKey(repository?: string): string {
  return repository ? workspaceKey(repository) : "__unbound__";
}

const storageKey = (key: string) => `${LANDING_GOAL_STORAGE_KEY}:${key}`;
const unbound = landingDraftKey();

// Splitting the legacy record is best-effort. Near quota, the next copy may
// not fit even though shortening or deleting the original would succeed.
function draftStore(storage?: Storage, migrate = true) {
  const store = storage ?? localStorage;
  const raw = store.getItem(LANDING_GOAL_STORAGE_KEY);
  const legacy = raw === null ? null : decodeDraftTexts(raw);
  const persistLegacy = () => {
    if (legacy && Object.keys(legacy).length) store.setItem(LANDING_GOAL_STORAGE_KEY, JSON.stringify(legacy));
    else store.removeItem(LANDING_GOAL_STORAGE_KEY);
  };
  if (legacy && migrate) {
    const entries = Object.entries(legacy);
    for (const [key, value] of entries) {
      if (value.trim() && store.getItem(storageKey(key)) === null) {
        try { store.setItem(storageKey(key), value); }
        catch { continue; } // Leave this entry editable in place.
      }
      // A separate key always wins, including after a partial migration.
      delete legacy[key];
    }
    if (!entries.length || Object.keys(legacy).length < entries.length) persistLegacy();
  }
  return {
    get(key: string) {
      return store.getItem(storageKey(key)) ?? (legacy && Object.hasOwn(legacy, key) ? legacy[key] : null);
    },
    write(key: string, text: string | null, claimUnbound = false) {
      const inherited = claimUnbound && legacy && Object.hasOwn(legacy, unbound);
      if (legacy && (Object.hasOwn(legacy, key) || inherited)) {
        if (inherited) delete legacy[unbound];
        if (text === null) delete legacy[key];
        else legacy[key] = text;
        persistLegacy();
      } else if (text === null) store.removeItem(storageKey(key));
      else store.setItem(storageKey(key), text);
      if (claimUnbound && !inherited) store.removeItem(storageKey(unbound));
    },
    restore(key: string, text: string) {
      if (this.get(key) !== null) return;
      // A raw multiline draft can be much smaller than its JSON encoding.
      // Only fall back to the old map if a separate key would exceed quota.
      try { store.setItem(storageKey(key), text); }
      catch {
        if (legacy) {
          legacy[key] = text;
          persistLegacy();
        }
      }
    },
  };
}

// A project can own text whose last durable copy is still in the unbound
// slot. Keep that source until a write succeeds or a submission claims it.
type DraftText = { text: string; saved: string; inherited?: boolean };
type LocalDrafts = Map<string, DraftText>;

function projectText(key: string, storage?: Storage): string {
  try { return draftStore(storage, false).get(key) ?? ""; }
  catch { return ""; }
}

function readSlot(key: string, storage?: Storage, local?: LocalDrafts): DraftText {
  const saved = projectText(key, storage);
  const pending = local?.get(key);
  if (pending && saved === (pending.inherited ? "" : pending.saved)) return pending;
  local?.delete(key);
  if (key === unbound && saved && local) {
    // A failed bind must not offer the backup to a second project.
    for (const draft of local.values()) {
      if (draft.inherited && draft.saved === saved) return { text: "", saved: "" };
    }
  }
  return { text: saved, saved };
}

function openDraft(repository?: string, composer?: ComposerDrafts, storage?: Storage, local?: LocalDrafts): DraftText {
  const key = landingDraftKey(repository);
  const own = readSlot(key, storage, local);
  if (own.text.trim() || !repository || composer?.attachment(key)) return own;
  const source = readSlot(unbound, storage, local);
  const inherited = source.text ? { ...source, inherited: true } : own;
  // An untouched suggestion stays unbound. Files and in-memory edits must
  // move together, even when there isn't space for a second durable copy.
  if (!composer?.attachment(unbound) && !local?.has(unbound)) return inherited;
  local?.delete(unbound);
  const bound = !source.text || saveLandingDraft(repository, source.text, storage, source.saved);
  if (!bound) local?.set(key, inherited);
  composer?.moveAttachments(unbound, key);
  return bound ? { text: source.text, saved: source.text } : inherited;
}

export function loadLandingDraft(repository?: string, storage?: Storage): string {
  return openDraft(repository, undefined, storage).text;
}

export function openLandingDraft(repository: string | undefined, composer?: ComposerDrafts, storage?: Storage): string {
  return openDraft(repository, composer, storage).text;
}

export function saveLandingDraft(repository: string | undefined, text: string, storage?: Storage, previousText = text): boolean {
  try {
    const store = draftStore(storage);
    const key = landingDraftKey(repository);
    const value = text.trim() ? text : null;
    const claim = value !== null && !!repository && !store.get(key) && store.get(unbound) === previousText;
    store.write(key, value, claim);
    return true;
  } catch { return false; } // Storage can be full or blocked; keep editing in memory.
}

export function clearLandingDraft(repository?: string, storage?: Storage): void {
  saveLandingDraft(repository, "", storage);
}

/** Claim only the text displayed in this window, including an inherited draft.
 * A rejected submission can restore it until another window starts typing. */
export function takeLandingDraft(repository: string | undefined, draft: string | DraftText, storage?: Storage) {
  const key = landingDraftKey(repository);
  const text = typeof draft === "string" ? draft : draft.saved;
  let claimed = false;
  try {
    const store = draftStore(storage);
    // A mounted composer knows the slot it read. Never infer that slot
    // again from equal text written by another window after the read.
    const inherited = typeof draft === "string" ? !store.get(key) : draft.inherited;
    const source = inherited ? unbound : key;
    if (text && store.get(source) === text) {
      store.write(source, null);
      claimed = true;
    }
  } catch { /* A failed read must not erase another window's draft. */ }
  return () => {
    if (!claimed) return;
    claimed = false;
    try {
      // Keep the space released by the claim for the rollback. Splitting
      // another project's text now could consume it in extra key prefixes.
      draftStore(storage, false).restore(key, text);
    } catch { /* The composer still owns its in-memory text. */ }
  };
}

/** Only the landing composer subscribes. Persist the first edit immediately,
 * then coalesce browser input in bounded windows. Native shutdown need not
 * deliver pagehide, so desktop edits always write through synchronously. */
export class LandingGoal {
  private current: DraftText;
  private listeners = new Set<() => void>();
  private pending?: { repository: string; baseline: string; timer: ReturnType<typeof setTimeout> };

  private key: string;
  private claims = new Map<string, { restorable: boolean }>();
  private unknown = new Set<string>();
  // A quota failure leaves an older durable value. Retain the current text
  // separately, but only while that durable baseline is still ours.
  private unsaved: LocalDrafts = new Map();

  constructor(repository: string) {
    this.key = landingDraftKey(repository);
    this.current = openDraft(repository);
  }
  getSnapshot = () => this.current.text;
  deliveryUnknown = () => this.unknown.has(this.key);
  dismissUnknown = () => {
    if (this.unknown.delete(this.key)) this.notify();
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  open(repository: string, drafts: ComposerDrafts) {
    this.flush();
    // Files can be added after an untouched suggestion was inherited.
    // Bind it before switching away, just as for files picked before opening.
    if (this.current.inherited && drafts.attachment(this.key) && !this.unsaved.has(this.key)
        && !projectText(this.key) && projectText(unbound) === this.current.saved) {
      this.save(this.key, this.current.text);
    }
    const key = landingDraftKey(repository);
    const changed = this.deliveryUnknown() !== this.unknown.has(key);
    this.key = key;
    // A return to Home is not a new edit. Leave the unbound suggestion and
    // its files alone until the pending submission no longer owns this slot.
    const draft = this.claims.get(key)?.restorable
      ? readSlot(key, undefined, this.unsaved)
      : openDraft(repository, drafts, undefined, this.unsaved);
    this.publish(draft, changed);
  }
  clear(repository: string) {
    this.flush();
    const key = landingDraftKey(repository);
    this.claims.delete(key);
    const local = this.unsaved.get(key);
    if (local?.inherited) takeLandingDraft("", local.saved);
    clearLandingDraft(repository);
    this.resetSlot(key);
  }
  private resetSlot(key: string) {
    this.unsaved.delete(key);
    const changed = this.unknown.delete(key);
    if (this.key !== key) return;
    this.publish({ text: "", saved: "" }, changed);
  }

  /** Navigation changes the visible slot, not ownership of a submitted draft.
   * Editing retires rollback, not notice of a lost receipt. Clearing the
   * project or submitting again retires both. */
  claim(repository: string) {
    this.flush();
    const key = landingDraftKey(repository);
    const token = { restorable: true };
    this.claims.set(key, token);
    const draft = this.key === key ? this.current : readSlot(key, undefined, this.unsaved);
    const restore = takeLandingDraft(repository, draft);
    this.resetSlot(key);
    const release = () => this.claims.get(key) === token && this.claims.delete(key);
    return {
      release,
      uncertain: () => {
        if (!release()) return;
        this.unknown.add(key);
        if (this.key === key) this.notify();
      },
      restore: (fallback: string) => {
        if (!release() || !token.restorable || (this.key === key && this.current.text) || projectText(key)) return false;
        restore();
        const value = draft.text || fallback;
        let baseline = projectText(key);
        if (baseline && baseline !== draft.saved) return false;
        if (value !== baseline) {
          if (saveLandingDraft(repository, value, undefined, baseline)) baseline = value;
          else this.unsaved.set(key, { text: value, saved: baseline });
        }
        if (this.key === key) this.publish({ text: value, saved: baseline });
        return true;
      },
    };
  }
  private publish(draft: DraftText, noticeChanged = false) {
    const changed = draft.text !== this.current.text;
    this.current = draft;
    if (changed || noticeChanged) this.notify();
  }
  private notify() {
    for (const listener of this.listeners) listener();
  }
  private save(repository: string, text: string) {
    const key = landingDraftKey(repository);
    if (saveLandingDraft(repository, text, undefined, this.current.inherited ? this.current.saved : "")) {
      this.unsaved.delete(key);
      this.publish({ text, saved: text });
    } else {
      const pending = { ...this.current, text };
      this.unsaved.set(key, pending);
      this.publish(pending);
    }
  }
  private cancelPending() {
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
  }
  flush = () => {
    const pending = this.pending;
    if (!pending) return;
    this.cancelPending();
    // A delayed write must not resurrect text claimed or replaced elsewhere.
    if (loadLandingDraft(pending.repository) === pending.baseline) {
      this.save(pending.repository, this.current.text);
    }
  };
  edit(repository: string, value: string, desktop: boolean) {
    const key = landingDraftKey(repository);
    if (key !== this.key) return; // A retiring composer cannot edit the new workspace.
    const previous = this.current.text;
    if (previous === value) return;
    const claim = this.claims.get(key);
    if (claim) claim.restorable = false;
    if (!value.trim()) {
      // A pending or quota-rejected edit never replaced the durable text.
      this.cancelPending();
      this.unsaved.delete(key);
      takeLandingDraft(repository, this.current);
      this.publish({ text: value, saved: "" });
    } else if (desktop || !previous.trim()) {
      this.save(repository, value);
    } else {
      this.pending ??= { repository, baseline: loadLandingDraft(repository), timer: setTimeout(this.flush, 150) };
      this.publish({ ...this.current, text: value });
    }
  }
}
