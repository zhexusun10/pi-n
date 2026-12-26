export function normalizeWorkspacePath(path: string): string {
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(path)) return `\\\\${path.slice(8)}`;
  if (path.startsWith("\\\\?\\") || /^\/\/\?\/[a-z]:[/\\]/i.test(path)) return path.slice(4);
  return path;
}

/** Recognize drive and UNC roots after removing any extended path prefix.
 * Ordinary POSIX paths keep their case and literal backslashes. */
export function isWindowsWorkspacePath(normalized: string): boolean {
  return /^[a-z]:[/\\]/i.test(normalized) ||
    /^\\\\[^\\/?]+[\\/][^\\/]/.test(normalized) ||
    /^\/\/(?!\.{1,2}\/)[^\\/:*?"<>|\s]+\/[^\\/]/.test(normalized);
}
