import { readStorageJson, readStorageString, STORAGE_KEYS, writeStorageJson } from "../../services/appStorage";
import {
  normalizeWorkspacePath, orderProjects, reorderSubset, selectWorkspaceProject, workspaceKey,
} from "../../services/workspaceConversations";
import type { ProjectItem, WorkspaceDirectory } from "../../types";

function readProjects() {
  const items = readStorageJson(STORAGE_KEYS.projects);
  return items && orderProjects(items, readStorageJson(STORAGE_KEYS.projectOrder));
}

function projectFor(directory: WorkspaceDirectory): ProjectItem {
  const path = normalizeWorkspacePath(directory.path);
  return { id: path, path, name: directory.name, branch: "", clean: false, lastOpened: Date.now(),
    ...(directory.directOnly && { directOnly: true }) };
}

/** The project list is global; it is not scoped to a conversation data path. */
export class WorkspaceStore {
  private projects = readProjects() ?? [];
  private readonly listeners = new Set<() => void>();

  getSnapshot = () => this.projects;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(projects: ProjectItem[]) {
    this.projects = projects;
    this.listeners.forEach(listener => listener());
  }

  private commit(projects: ProjectItem[], order?: string[]) {
    writeStorageJson(STORAGE_KEYS.projects, projects);
    if (order) writeStorageJson(STORAGE_KEYS.projectOrder, order);
    this.publish(projects);
  }

  preferredProject() {
    return selectWorkspaceProject(this.projects, readStorageString(STORAGE_KEYS.lastWorkspace) ?? "");
  }

  findProject = (repository: string) => {
    const key = workspaceKey(repository);
    return this.projects.find(project => workspaceKey(project.path) === key);
  };

  // An explicitly empty project list must survive restart. Only a first
  // launch without a binding may fall back to asynchronous cwd discovery.
  restore(directory: WorkspaceDirectory | null | undefined, repository: string,
    remoteHistory?: readonly { repository: string; updatedAt?: number }[]) {
    const stored = readProjects();
    if (stored !== null) {
      this.publish(stored);
      const selected = this.preferredProject();
      const repoInfo = selected ? { name: selected.name, path: selected.path } : null;
      return { repository: selected?.path ?? "", repoInfo, discover: false };
    }
    // A fresh remote browser has no local project list. The server's cwd
    // can be the app installation, not a workspace with a conversation.
    let latest: { repository: string; updatedAt?: number } | undefined;
    for (const row of remoteHistory ?? []) {
      if (!row.repository || row.repository === "default") continue;
      if (!latest || (row.updatedAt ?? 0) > (latest.updatedAt ?? 0)) latest = row;
    }
    if (latest && workspaceKey(latest.repository) !== workspaceKey(directory?.path || repository || "")) {
      const path = normalizeWorkspacePath(latest.repository);
      directory = { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) || path };
    }
    const path = normalizeWorkspacePath(directory?.path || repository || "");
    if (!path) {
      // Discard the initial paint's hints without persisting an explicit empty
      // list. Discovery must still be allowed if this attempt is interrupted.
      if (this.projects.length) this.publish([]);
      return { repository: "", repoInfo: null, discover: true };
    }
    const name = directory?.name ?? (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path);
    this.commit([projectFor({ ...directory, name, path })]);
    return { repository: path, repoInfo: directory ? { ...directory, path } : null, discover: false };
  }

  // Project shortcuts are device-local; conversation ownership is not.
  // Discover missing owners without selecting a workspace or changing the
  // casing, archive state or ordering of existing shortcuts.
  includeOwners(summaries: readonly { repository: string }[]) {
    const known = new Set(this.projects.map(project => workspaceKey(project.path)));
    const additions: ProjectItem[] = [];
    for (const { repository } of summaries) {
      const path = normalizeWorkspacePath(repository);
      const key = workspaceKey(path);
      if (!key || key === "default" || known.has(key)) continue;
      known.add(key);
      const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path;
      additions.push({ ...projectFor({ path, name }), lastOpened: 0 });
    }
    if (additions.length) this.commit([...this.projects, ...additions]);
  }

  open(directory: WorkspaceDirectory) {
    const project = projectFor(directory);
    const key = workspaceKey(project.path);
    const next = [project, ...this.projects.filter(item => workspaceKey(item.path) !== key)];
    this.commit(next, readStorageJson(STORAGE_KEYS.projectOrder)?.length ? next.map(item => workspaceKey(item.path)) : undefined);
    return project.path;
  }

  select(project: ProjectItem) {
    const key = workspaceKey(project.path);
    this.commit(this.projects.map(item => workspaceKey(item.path) === key ? { ...item, lastOpened: Date.now() } : item));
  }

  archive(project: ProjectItem, archived: boolean) {
    const key = workspaceKey(project.path);
    this.commit(this.projects.map(item => {
      if (workspaceKey(item.path) !== key) return item;
      const { archived: _, ...rest } = item;
      return archived ? { ...rest, archived: true } : rest;
    }));
  }

  remove(path: string) {
    const key = workspaceKey(path);
    const remaining = this.projects.filter(item => workspaceKey(item.path) !== key);
    if (remaining.length === this.projects.length) return;
    const order = readStorageJson(STORAGE_KEYS.projectOrder);
    this.commit(remaining, order?.length ? order.filter(item => workspaceKey(item) !== key) : undefined);
  }

  reorder = (visiblePaths: string[], from: number, to: number) => {
    const next = reorderSubset(this.projects, visiblePaths.map(workspaceKey), from, to, item => workspaceKey(item.path));
    if (next.every((item, i) => item === this.projects[i])) return;
    this.commit(next, next.map(item => workspaceKey(item.path)));
  };
}
