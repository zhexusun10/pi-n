// Read-only transcript boundary. Pi's open() can create, repair or migrate a
// file. Never hand a path to a persistent manager just to inspect its contents.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import {
  CURRENT_SESSION_VERSION, SessionManager, type FileEntry, type SessionHeader,
} from '../pi/packages/coding-agent/src/core/session-manager.ts';
import { serializeSessionBranch } from '../pi/packages/coding-agent/src/core/session-export.ts';
import { SESSION } from './contracts/execution.generated.ts';
import { pathsEqual, resolveToCwd } from './pi-storage-compat.ts';

// A change of Pi's format needs a review of the Rust readers too.
export const PI_SESSION_VERSION: typeof SESSION.nativeVersion = CURRENT_SESSION_VERSION;
export const PI_N_SESSION_FORMAT = SESSION.version;
type Header = SessionHeader & {
  piNFormat: typeof SESSION.version;
  piNRunId?: string | null;
  piNInheritedEntries?: number;
  [SESSION.codexAffinity]?: string;
};
type Owner =
  | { kind: 'cli'; runId?: string }
  | { kind: 'acp'; id: string; cwd: string }
  | { kind: 'export'; id: string; runId: string };

// Discovery is not admission. Verify the expected owner against the bytes
// actually opened, independently of the surrounding process or session.
export function assertCurrentSessionHeader(value: unknown, owner: Owner): asserts value is Header {
  const header = value as Partial<Header> | null;
  if (header?.type !== 'session' || header.version !== PI_SESSION_VERSION || header.piNFormat !== PI_N_SESSION_FORMAT ||
      typeof header.id !== 'string' || !header.id) {
    throw new Error('Unsupported Pi^n Pi session format');
  }
  const inherited = header.piNInheritedEntries;
  if ((inherited !== undefined && (!Number.isSafeInteger(inherited) || inherited < 0)) ||
      (header.parentSession !== undefined && (typeof header.parentSession !== 'string' || !header.parentSession || inherited === undefined))) {
    throw new Error('Invalid Pi session inheritance boundary');
  }
  const affinity = header[SESSION.codexAffinity];
  if (affinity !== undefined && (!header.parentSession || typeof header.piNRunId !== 'string' ||
      typeof affinity !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(affinity))) {
    throw new Error('Invalid Pi session Codex affinity');
  }
  if (owner.kind === 'cli') {
    if (owner.runId && header.piNRunId !== owner.runId) throw new Error('Pi session belongs to another Pi^n Run');
    return;
  }
  const hostSpelling = (value: string) => process.platform === 'win32'
    ? value
      .replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
      .replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '')
    : value;
  const matches = header.id === owner.id && typeof header.cwd === 'string' && header.cwd &&
    (owner.kind === 'export' ? header.piNRunId === owner.runId :
      header.piNRunId == null &&
        pathsEqual(hostSpelling(resolveToCwd(header.cwd)), hostSpelling(resolveToCwd(owner.cwd))));
  if (!matches) throw new Error('Pi session belongs to another conversation');
}

// A single descriptor and byte boundary, even if a writer appends mid-read.
// Decode whole lines (UTF-8 may span chunks). ACP histories need not fit the
// export size limit or a single JS string. Header probes stop at the first row.
function* lines(path: string, purpose: 'session' | 'export' | 'probe') {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (purpose === 'export' && size > 64 * 1024 * 1024) throw new Error('Pi session exceeds the 64 MiB export limit');
    let parts: Buffer[] = [];
    let first = true;
    for (let pos = 0; pos < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(size - pos, 64 * 1024));
      const count = readSync(fd, chunk, 0, chunk.length, pos);
      if (!count) throw new Error('Pi session changed during read; try again');
      const bytes = chunk.subarray(0, count);
      let start = 0;
      while (start < count) {
        const newline = bytes.indexOf(10, start);
        const end = newline < 0 ? count : newline;
        if (first && purpose === 'session' && pos + end >= 1024 * 1024) {
          throw new Error('Unsupported Pi^n Pi session header');
        }
        const part = bytes.subarray(start, end);
        if (newline < 0) { parts.push(part); break; }
        const line = parts.length ? Buffer.concat([...parts, part]) : part;
        yield { text: line.toString('utf8'), complete: true };
        first = false;
        parts = [];
        start = end + 1;
      }
      pos += count;
    }
    if (parts.length) yield { text: Buffer.concat(parts).toString('utf8'), complete: false };
  } finally { closeSync(fd); }
}

// Startup must reject root-level sessions but leave unrelated extension logs
// alone. This probe is not authorization to open or repair the file.
export function isPiSessionFile(path: string) {
  try {
    for (const { text } of lines(path, 'probe')) {
      const header = JSON.parse(text);
      return header?.type === 'session' && !!header.cwd;
    }
    return false;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) return false;
    throw error;
  }
}

export function checkPiSessionFile(path: string, owner: Owner) {
  for (const { text, complete } of lines(path, 'session')) {
    if (!complete) break;
    return assertCurrentSessionHeader(JSON.parse(text), owner);
  }
  throw new Error('Unsupported Pi^n Pi session header');
}

// Both getBranch and buildSessionContext require an acyclic, append-only tree.
// Reject broken data before traversal. Only portable exports require a final
// newline; a complete, unterminated ACP message is readable without repair.
export function readPiSnapshot(path: string, owner: Owner) {
  const exporting = owner.kind === 'export';
  const entries: FileEntry[] = [];
  const seen = new Set<string>();
  let header: Header | undefined;
  let exportPadding = false;
  for (const { text, complete } of lines(path, exporting ? 'export' : 'session')) {
    if (!complete && (exporting || !header)) throw new Error('Incomplete Pi session; try again after the turn finishes');
    // Pi skips blank and unparsable body lines, including a torn last
    // write, even after another turn appends. Never skip the owner check
    // or invent a parent for a surviving row. Exports allow only trailing
    // whitespace, just like trimEnd() on the original sealed file.
    if (header && !text.trim()) {
      exportPadding = exporting;
      continue;
    }
    if (exportPadding) throw new Error('Invalid Pi session entry');
    let entry: FileEntry;
    try { entry = JSON.parse(text); }
    catch (error) {
      if (header && !exporting && error instanceof SyntaxError) continue;
      throw new Error('Invalid Pi session entry');
    }
    if (!header) {
      assertCurrentSessionHeader(entry, owner);
      header = entry;
    } else {
      if (!entry || entry.type === 'session' || typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) ||
          (entry.parentId !== null && !seen.has(entry.parentId))) throw new Error('Invalid Pi session tree');
      seen.add(entry.id);
    }
    entries.push(entry);
  }
  if (!header || (exporting && !seen.size)) throw new Error('Pi session has no entries yet');
  return SessionManager.inMemory(header.cwd, undefined, entries);
}

export function exportPiSessionBranch(path: string, id: string, runId: string) {
  return serializeSessionBranch(readPiSnapshot(path, { kind: 'export', id, runId }));
}

export function findAcpTranscript(cwd: string, id: string, directory: string) {
  return SessionManager.findById(cwd, id, directory);
}

export function listAcpTranscripts(directory: string, cwd?: string) {
  return cwd ? SessionManager.list(cwd, directory) : SessionManager.listAll(directory);
}

export function readAcpTranscript(file: string, id: string, cwd: string) {
  const snapshot = readPiSnapshot(file, { kind: 'acp', id, cwd });
  const { model, thinkingLevel } = snapshot.buildSessionContext();
  // Retry keys survive branch switches. Display the active branch only,
  // including messages before the latest compaction. No manager escapes.
  const userMessageIds: string[] = [];
  for (const entry of snapshot.getEntries()) {
    if (entry.type !== 'message' || entry.message.role !== 'user') continue;
    const message = entry.message;
    if ('piNAcpMessageId' in message && typeof message.piNAcpMessageId === 'string') {
      userMessageIds.push(message.piNAcpMessageId);
    }
  }
  // Detached results are display records too. Preserve branch order; the
  // adapter matches them to their receipts, never to a model notification.
  const messages = snapshot.getBranch().filter(entry => entry.type === 'message' ||
    (entry.type === 'custom' && (entry.customType === SESSION.terminal || entry.customType === SESSION.stop)));
  return { file, model, thinkingLevel, userMessageIds, messages };
}
