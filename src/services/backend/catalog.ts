import { getApiTransportSignal } from "../apiBase";
import type { SkillItem } from "../../types";
import { metadata } from "./metadata";
import { workspaceKey } from "../workspaceConversations";

type Listings = { files: string[]; skills: SkillItem[] };
type Catalog = Readonly<Partial<Listings>>;
interface Entry {
  snapshot: Catalog;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const keyFor = (repository?: string) => repository ? workspaceKey(repository) : "";
const publish = () => listeners.forEach(listener => listener());
let empty: Catalog = {};
let owner: AbortSignal | undefined;

// Retire the snapshot even if both reads are still pending. A mounted menu
// must observe the new lifetime before any old response can supply rows.
function entryFor(key: string): Entry {
  const signal = getApiTransportSignal();
  if (owner !== signal) {
    owner = signal;
    signal.addEventListener("abort", () => {
      entries.clear();
      empty = {};
      publish();
    }, { once: true });
  }
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: empty };
    entries.set(key, entry);
  }
  return entry;
}

function listing<K extends keyof Listings>(field: K, read: (repository?: string) => Promise<Listings[K]>) {
  const pending = new WeakMap<Entry, Promise<Listings[K]>>();
  return async (repository?: string, forceRefresh = false): Promise<Listings[K]> => {
    const key = keyFor(repository);
    const entry = entryFor(key);
    const cached = entry.snapshot[field];
    if (!forceRefresh && cached) return cached;
    const existing = pending.get(entry);
    if (!forceRefresh && existing) return existing;
    const task = read(repository);
    pending.set(entry, task);
    try {
      const value = await task;
      if (entries.get(key) === entry && pending.get(entry) === task) {
        entry.snapshot = { ...entry.snapshot, [field]: value };
        publish();
      }
      return value;
    } finally {
      if (pending.get(entry) === task) pending.delete(entry);
    }
  };
}

export const workspaceCatalog = {
  listFiles: listing("files", async repository =>
    (await metadata("list_files", repository ? { repository } : {}))?.files ?? []),
  listSkills: listing("skills", async repository =>
    (await metadata("list_skills", repository ? { repository } : {}))?.skills ?? []),
  snapshot: (repository?: string): Catalog => entries.get(keyFor(repository))?.snapshot ?? empty,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function forgetWorkspaceCatalog(repository: string) {
  if (entries.delete(keyFor(repository))) publish();
}
