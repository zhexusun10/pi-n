// The ACP history path and branch export do not need a CLI, AgentSession,
// extension loader, package manager or model runtime. Load only the SDK's
// file manager and serializer, and patch only the isolated host constructor.
import { existsSync, fstatSync, readFileSync, mkdirSync, openSync, readSync, writeFileSync, closeSync } from 'node:fs';
import { SessionManager as SdkSessionManager } from '../pi/packages/coding-agent/src/core/session-manager.ts';
import { serializeSessionBranch } from '../pi/packages/coding-agent/src/core/session-export.ts';
import { resolveToCwd as resolvePiPath } from './pi-storage-compat.ts';
import { restoreLegacyPlannerMessage } from './contracts/planner-steer.ts';
import { hostSessions } from './pi-host-urls.ts';

const PI_N_SESSION_FORMAT = 1;
let hostManager: Promise<typeof SdkSessionManager> | undefined;

export function getHostSessionManager() {
  return hostManager ??= createHostSessionManager();
}

async function createHostSessionManager() {
  const { SessionManager }: { SessionManager: typeof SdkSessionManager } =
    await import(hostSessions);
  if (SessionManager === SdkSessionManager) throw new Error('Piⁿ requires an isolated Pi session manager');
  bindSessionFiles(SessionManager);
  return SessionManager;
}

// The SDK already owns the draft's storage and first-message flush.
// Promotion changes only the application-owned header on this same manager.
export function claimDraft(manager: SdkSessionManager) {
  const header = manager.getHeader();
  if (!header || header.id !== process.env.PI_N_ACTIVE_RUN_ID) throw new Error('Draft session identity mismatch');
  markNewSession(manager);
}

function assertCurrentSessionHeader(header: any) {
  if (header?.type !== 'session' || header.version !== 3 || header.piNFormat !== PI_N_SESSION_FORMAT) {
    throw new Error('Unsupported Pi^n Pi session format');
  }
  const run = process.env.PI_N_ACTIVE_RUN_ID;
  if (run && header.piNRunId !== run) throw new Error('Pi session belongs to another Pi^n Run');
}

function markNewSession(manager: SdkSessionManager) {
  const header = manager.getHeader();
  if (header?.type !== 'session' || header.version !== 3) throw new Error('Unsupported Pi^n Pi session format');
  Object.assign(header, { piNFormat: PI_N_SESSION_FORMAT,
    piNRunId: process.env.PI_N_ACTIVE_RUN_ID ?? null });
}

// Startup must reject root-level session files but leave unrelated extension
// logs alone. This probe is not authorization to open or repair the file.
export function isPiSessionFile(path: string) {
  try {
    const { header } = readPiHeader(path, Infinity);
    return header?.type === 'session' && !!header.cwd;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) return false;
    throw error;
  }
}

function readPiHeader(path: string, limit = 1024 * 1024): { header: any; complete: boolean } {
  const fd = openSync(path, 'r');
  try {
    const chunks: Buffer[] = [];
    let count = 0;
    while (count < limit) {
      const bytes = Buffer.alloc(Math.min(64 * 1024, limit - count));
      const size = readSync(fd, bytes, 0, bytes.length, count);
      if (!size) break;
      const newline = bytes.subarray(0, size).indexOf(10);
      chunks.push(bytes.subarray(0, newline < 0 ? size : newline));
      count += size;
      if (newline >= 0) return { header: JSON.parse(Buffer.concat(chunks).toString('utf8')), complete: true };
    }
    if (!count) return { header: null, complete: false };
    if (count === limit) throw new Error('Unsupported Pi^n Pi session header');
    return { header: JSON.parse(Buffer.concat(chunks).toString('utf8')), complete: false };
  } finally { closeSync(fd); }
}

// Read a fixed prefix through one descriptor. SessionManager.open can migrate a
// file; an export must never write to the live session or run workspace extensions.
export function exportPiSessionBranch(path: string, sessionId: string, runId: string): string {
  const fd = openSync(path, 'r');
  let source: string;
  try {
    const size = fstatSync(fd).size;
    if (size > 64 * 1024 * 1024) throw new Error('Pi session exceeds the 64 MiB export limit');
    const bytes = Buffer.alloc(size);
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, bytes, pos, size - pos, pos);
      if (!n) throw new Error('Pi session changed during export; try again');
      pos += n;
    }
    source = bytes.toString('utf8');
  } finally { closeSync(fd); }
  if (!source.endsWith('\n')) throw new Error('Incomplete Pi session; try again after the turn finishes');
  const entries = source.trimEnd().split('\n').map(line => {
    try { return JSON.parse(line); } catch { throw new Error('Invalid Pi session entry'); }
  });
  const header = entries[0];
  assertCurrentSessionHeader(header);
  if (header.id !== sessionId || header.piNRunId !== runId || typeof header.cwd !== 'string' || !header.cwd) {
    throw new Error('Pi session belongs to another conversation');
  }
  // getBranch expects a well-formed append-only tree. Reject orphaned, duplicate
  // and cyclic entries rather than publishing a partial or non-resumable export.
  const seen = new Set<string>();
  for (const e of entries.slice(1)) {
    if (!e || e.type === 'session' || typeof e.id !== 'string' || !e.id || seen.has(e.id) ||
      (e.parentId !== null && !seen.has(e.parentId))) throw new Error('Invalid Pi session tree');
    seen.add(e.id);
  }
  if (!seen.size) throw new Error('Pi session has no entries yet');
  return serializeSessionBranch(SdkSessionManager.inMemory(header.cwd, undefined, entries));
}

function admitSessionPath(path: string) {
  const resolved = resolvePiPath(path);
  if (existsSync(resolved)) {
    const { header, complete } = readPiHeader(resolved);
    if (!complete) throw new Error('Unsupported Pi^n Pi session header');
    assertCurrentSessionHeader(header);
  }
  return resolved;
}

function bindSessionFiles(SessionManager: typeof SdkSessionManager) {
  const sessionPrototype = SessionManager.prototype;
  const setSessionFile = sessionPrototype['_setSessionFile'];
  const loadEntries = sessionPrototype['_loadEntries'];
  if (![setSessionFile, loadEntries, sessionPrototype['_rewriteFile']].every(method => typeof method === 'function')) {
    throw new Error('Unsupported Pi session file boundary');
  }
  // open() may read and repair a file before constructing its manager when
  // the header exceeds Pi's scan limit. Check ownership before that first read.
  const openSession = SessionManager.open;
  SessionManager.open = function (path, ...args) {
    return openSession.call(this, admitSessionPath(path), ...args);
  };
  // continueRecent and setSessionFile bypass open(). An empty existing file
  // would otherwise be initialized before any entry-level check could run.
  sessionPrototype['_setSessionFile'] = function (path, ...args) {
    return setSessionFile.call(this, admitSessionPath(path), ...args);
  };
  // Check exactly what Pi is about to migrate, including preloaded entries.
  // A headerless in-memory tree gets a new header from Pi.
  sessionPrototype['_loadEntries'] = function (entries, ...args) {
    const persisted = this.isPersisted();
    const header = persisted ? entries[0] : entries.find(entry => entry.type === 'session');
    if (persisted || header) assertCurrentSessionHeader(header);
    // Current v3 sessions are append-only. Project the legacy envelope before
    // Pi builds its index so compaction and extensions see the same clean turn
    // as the provider. Do not touch exports, nested SDK sessions or other Runs.
    const path = process.env.PI_N_PLANNER_LEGACY_REQUEST;
    const run = process.env.PI_N_ACTIVE_RUN_ID;
    if (path && run && persisted && process.env.PI_N_MODE === 'planner'
        && header?.type === 'session' && header.id === run) {
      const request = JSON.parse(readFileSync(path, 'utf8'));
      if (request.runId === run && request.legacyPlannerSteers) {
        entries = entries.map(entry => {
          if (entry.type !== 'message' || entry.message?.role !== 'user') return entry;
          const message = restoreLegacyPlannerMessage(entry.message, request.legacyPlannerSteers);
          return message === entry.message ? entry : { ...entry, message };
        });
      }
    }
    return loadEntries.call(this, entries, ...args);
  };
  const newSession = SessionManager.prototype.newSession;
  SessionManager.prototype.newSession = function (...args) {
    const result = newSession.apply(this, args);
    markNewSession(this);
    return result;
  };
  const createBranchedSession = sessionPrototype.createBranchedSession;
  sessionPrototype.createBranchedSession = function (...args) {
    assertCurrentSessionHeader(this.getHeader());
    const ownRewrite = Object.getOwnPropertyDescriptor(this, '_rewriteFile');
    const rewrite = this['_rewriteFile'];
    // This synchronous SDK operation constructs a fresh header itself. Tag that
    // header before its first write, without changing the SDK's branch algorithm.
    if (this.isPersisted()) this['_rewriteFile'] = () => {
      markNewSession(this);
      return rewrite.call(this);
    };
    try {
      const result = createBranchedSession.apply(this, args);
      markNewSession(this); // In-memory and not-yet-flushed branches do not rewrite.
      return result;
    } finally {
      if (ownRewrite) Object.defineProperty(this, '_rewriteFile', ownRewrite);
      else Reflect.deleteProperty(this, '_rewriteFile');
    }
  };
  SessionManager.forkFrom = function (source, cwd, directory, options) {
    // Validate before upstream can create a target file. Seed the current header
    // ourselves because upstream forkFrom constructs an unmarked Pi-only header.
    // Pi's open() creates a new session for a missing path. A fork must fail.
    const parentSession = resolvePiPath(source);
    if (!existsSync(parentSession)) throw new Error('Cannot fork a missing session');
    const original = SessionManager.open(parentSession);
    assertCurrentSessionHeader(original.getHeader());
    const target = SessionManager.create(cwd, directory, { ...options, parentSession });
    const header = target.getHeader()!;
    Object.assign(header, { piNInheritedEntries: original.getEntryCount() });
    const path = target.getSessionFile()!;
    mkdirSync(target.getSessionDir(), { recursive: true });
    const fd = openSync(path, 'wx');
    try {
      writeFileSync(fd, `${JSON.stringify(header)}\n`);
      for (const entry of original.getEntries()) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    } finally { closeSync(fd); }
    return SessionManager.open(path, target.getSessionDir());
  };
}
