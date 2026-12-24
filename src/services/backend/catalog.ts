import type { SkillItem } from "../../types";
import { getApiTransportSignal } from "../apiBase";
import { metadata } from "./metadata";
import { workspaceKey } from "../workspaceConversations";

// Replacing the entry revokes the previous request's right to publish. Keep
// the last success on a failed refresh, but never across a backend restart.
function listing<T>(read: (repository?: string) => Promise<T[]>) {
  const entries = new Map<string, { owner: AbortSignal; value?: T[] }>();
  return {
    async list(repository?: string, forceRefresh = false) {
      const key = repository ? workspaceKey(repository) : "";
      const owner = getApiTransportSignal();
      const previous = entries.get(key);
      const cached = previous?.owner === owner ? previous.value : undefined;
      if (!forceRefresh && cached) return cached;
      const entry = { owner, value: cached };
      entries.set(key, entry);
      // A late response only updates its own entry, never its successor.
      entry.value = await read(repository);
      return entry.value;
    },
    forget(repository: string) { entries.delete(repository ? workspaceKey(repository) : ""); },
  };
}

const files = listing(async repository =>
  (await metadata<{ files: string[] }>("list_files", repository ? { repository } : {}))?.files ?? []);
const skills = listing(async repository =>
  (await metadata<{ skills: SkillItem[] }>("list_skills", repository ? { repository } : {}))?.skills ?? []);

export const workspaceCatalog = { listFiles: files.list, listSkills: skills.list };

export function forgetWorkspaceCatalog(repository: string) {
  files.forget(repository);
  skills.forget(repository);
}
