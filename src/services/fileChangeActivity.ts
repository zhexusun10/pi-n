import { isWindowsPlatform } from "./desktopPlatform";
import type { FileChangeItem, FileChangeStatus, TranscriptItem } from "../types";

type FileToolKind = "read" | "write" | "edit" | "bash";

export function fileToolKind(toolName: unknown): FileToolKind | undefined {
  switch (typeof toolName === "string" ? toolName.trim().toLowerCase() : undefined) {
    case "read": case "view_file": return "read";
    case "write": return "write";
    case "edit": case "patch": case "apply_patch": case "multi_edit": return "edit";
    case "bash": case "exec": case "shell": case "run_command": return "bash";
    default: return undefined;
  }
}

const FILE_CHANGE_STATUSES = new Set<string>(["added", "modified", "deleted", "renamed"]);

function parseFileChangeItem(value: unknown, fallbackPath?: string): FileChangeItem | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const path = record.path ?? fallbackPath;
  const status = record.status;
  if (typeof path !== "string" || !path || typeof status !== "string" || !FILE_CHANGE_STATUSES.has(status)) return undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    path,
    ...(typeof record.oldPath === "string" && record.oldPath ? { oldPath: record.oldPath } : {}),
    status: status as FileChangeStatus,
    additions: count(record.additions),
    deletions: count(record.deletions),
    ...(typeof record.source === "string" ? { source: record.source as FileChangeItem["source"] } : {}),
    ...(typeof record.contentVersion === "string" ? { contentVersion: record.contentVersion } : {}),
  };
}

/** Read either compact rows or the original tool-local observations. Null
 * entries still count when deciding whether a write had a single observation. */
function parseObservation(event: unknown) {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  const incomplete = record.piNFileCoverageIncomplete === true;
  const compact = record.piNFileChanges;
  const raw = record.piNFileEvidence;
  let entries: Array<FileChangeItem | undefined> | undefined;
  if (Array.isArray(compact)) {
    entries = compact.map(value => parseFileChangeItem(value));
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    entries = Object.entries(raw).map(([path, change]) => parseFileChangeItem(change?.item, path));
  }
  if (!entries && !incomplete) return undefined;
  return {
    applied: record.piNFileMutationApplied === true,
    items: entries?.filter(item => item !== undefined),
    created: !incomplete && entries?.length === 1 && entries[0]?.status === "added",
  };
}

type FileActivity = Pick<TranscriptItem, "createdFile" | "fileChanges">;

export function settledFileActivity(
  item: TranscriptItem, toolName: string, event: unknown, creationResult: unknown, failed: boolean,
): FileActivity {
  const kind = fileToolKind(toolName);
  if (kind !== "write" && kind !== "edit") return {};
  const observation = parseObservation(event);
  // A failed post-write filter still leaves the measured filesystem change.
  if (failed && !observation?.applied) return { createdFile: undefined, fileChanges: undefined };

  let createdFile: boolean | undefined;
  if (kind === "write") {
    // The tool's exclusive-create result takes precedence over sampled existence.
    createdFile = typeof creationResult === "boolean" ? creationResult : item.createdFile;
    if (createdFile === undefined && observation?.created) createdFile = true;
  }
  return { createdFile, fileChanges: observation?.items ?? item.fileChanges };
}

export function observedFileActivityPath(item: TranscriptItem): string | undefined {
  return item.fileChanges?.[0]?.path;
}

export function fileActivityPathKey(item: TranscriptItem): string | undefined {
  const path = observedFileActivityPath(item) ?? item.args?.path;
  // Grouping is a visual summary: fold separators everywhere and case only on
  // Windows, where the filesystem aliases src\Foo.ts and src/foo.ts.
  if (typeof path !== "string") return undefined;
  const key = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!key) return undefined;
  return isWindowsPlatform() ? key.toLowerCase() : key;
}

export function isConfirmedFileCreation(item: TranscriptItem): boolean {
  return item.createdFile === true && ((item.status === "success" && !item.isError) ||
    (item.status === "error" && item.fileChanges?.length === 1 && item.fileChanges[0].status === "added"));
}
