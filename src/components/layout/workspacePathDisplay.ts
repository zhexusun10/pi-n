import { isWindowsWorkspacePath, normalizeWorkspacePath } from "../../utils/workspacePath";

/** Format Windows paths for display without changing the stored workspace path. */
export function workspacePathDisplay(path: string): string {
  const normalized = normalizeWorkspacePath(path);
  if (isWindowsWorkspacePath(normalized)) {
    return normalized.replace(/\//g, "\\");
  }
  return normalized;
}
