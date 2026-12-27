import { ordinaryWindowsPath } from "../../engine/contracts/windows-path.ts";

// UI keys only. Unicode lowercasing can change component length and merge
// distinct Windows spellings; real aliases are resolved by the host.
export function foldWindowsSpelling(value: string): string {
  return value.replace(/[A-Z]/g, c => c.toLowerCase());
}

export function normalizeWorkspacePath(path: string): string {
  return ordinaryWindowsPath(path) ?? path;
}

export function isWindowsWorkspacePath(path: string): boolean {
  return ordinaryWindowsPath(path) !== undefined;
}
