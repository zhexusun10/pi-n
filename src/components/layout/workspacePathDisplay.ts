import { isWindowsWorkspacePath, normalizeWorkspacePath } from "../../utils/workspacePath";

/** Format Windows paths for display without changing the stored workspace path. */
export function workspacePathDisplay(path: string): string {
  // Existing labels can contain a mixture of native and serialized
  // separators. Only repair those for display, never for storage or IPC.
  const normalized = normalizeWorkspacePath(path.startsWith("\\\\?\\") ? path.replaceAll("/", "\\") : path);
  if (isWindowsWorkspacePath(normalized)) {
    return normalized.replace(/\//g, "\\");
  }
  return path;
}
