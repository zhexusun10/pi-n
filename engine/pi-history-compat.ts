// Writable Pi sessions use an isolated host constructor. Only a real fork,
// a Compile turn or the CLI can request one; history inspection never does.
import { existsSync, mkdirSync, openSync, writeFileSync, closeSync } from 'node:fs';
import {
  SessionManager as SdkSessionManager, type NewSessionOptions,
} from '../pi/packages/coding-agent/src/core/session-manager.ts';
import {
  assertCurrentSessionHeader, checkPiSessionFile, readPiSnapshot, PI_N_SESSION_FORMAT, PI_SESSION_VERSION,
} from './pi-transcript-compat.ts';
import { resolveToCwd as resolvePiPath } from './pi-storage-compat.ts';
import { hostSessions } from './pi-host-urls.ts';
import { SESSION } from './contracts/execution.generated.ts';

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

function markNewSession(manager: SdkSessionManager) {
  const header = manager.getHeader();
  if (header?.type !== 'session' || header.version !== PI_SESSION_VERSION) throw new Error('Unsupported Pi^n Pi session format');
  Object.assign(header, { piNFormat: PI_N_SESSION_FORMAT,
    piNRunId: process.env.PI_N_ACTIVE_RUN_ID ?? null,
    ...(header.parentSession && !('piNInheritedEntries' in header) ? { piNInheritedEntries: manager.getEntryCount() } : {}) });
}

// A Home draft can acquire a Run after the isolated constructor was loaded.
const cliOwner = () => ({ kind: 'cli' as const, runId: process.env.PI_N_ACTIVE_RUN_ID });

function admitSessionPath(path: string) {
  const resolved = resolvePiPath(path);
  if (existsSync(resolved)) checkPiSessionFile(resolved, cliOwner());
  return resolved;
}

// A fork writes only its target. Pi's native fork constructs an unmarked
// header, so use its public factory for the filename and stamp before flush.
function writeFork(SessionManager: typeof SdkSessionManager, source: string,
  { cwd, directory, options, acpId }: { cwd: string; directory?: string; options?: NewSessionOptions; acpId?: string }) {
  const parentSession = resolvePiPath(source);
  if (!existsSync(parentSession)) throw new Error('Cannot fork a missing session');
  const original = readPiSnapshot(parentSession, acpId === undefined ? cliOwner() : { kind: 'acp', id: acpId, cwd });
  const entries = original.getEntries();
  const target = SessionManager.create(cwd, directory, { ...options, parentSession });
  const header = target.getHeader()!;
  Object.assign(header, { piNInheritedEntries: entries.length });
  const file = target.getSessionFile()!;
  mkdirSync(target.getSessionDir(), { recursive: true });
  const fd = openSync(file, 'wx');
  try {
    writeFileSync(fd, `${JSON.stringify(header)}\n`);
    for (const entry of entries) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
  } finally { closeSync(fd); }
  return { file, id: target.getSessionId(), directory: target.getSessionDir() };
}

type AcpSession = { cwd: string; id: string; directory: string };

export async function forkAcpTranscript(source: string, { cwd, id, directory }: AcpSession) {
  return writeFork(await getHostSessionManager(), source, { cwd, directory, acpId: id });
}

// A Planner message is not a complete accounting record: graph workers
// and the Merger are absent from the replayable chat. Keep one checkpoint
// per native turn in the same append-only display branch, never as a message.
const compileUsage = 'pi-n:compile-usage';
const counters = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total'] as const;
type Counters = Record<typeof counters[number], number>;

function usageCheckpoint(writer: SdkSessionManager) {
  const previous = writer.getEntries().findLast(entry => entry.type === 'custom' && entry.customType === compileUsage);
  if (!previous) return;
  const data = previous.type === 'custom' ? previous.data as { tokens: Counters; cost: number } : undefined;
  if (!data || !Number.isFinite(data.cost) || data.cost < 0 ||
      !counters.every(key => Number.isSafeInteger(data.tokens?.[key]) && data.tokens[key] >= 0)) {
    throw new Error('Unsupported ACP Compile usage checkpoint');
  }
  return data;
}

export async function openAcpTranscriptWriter(file: string | undefined, { cwd, id, directory }: AcpSession) {
  const SessionManager = await getHostSessionManager();
  const owner = { kind: 'acp' as const, id, cwd };
  if (file) checkPiSessionFile(file, owner);
  const writer = file ? SessionManager.open(file, directory) : SessionManager.create(cwd, directory, { id });
  assertCurrentSessionHeader(writer.getHeader(), owner);
  const previous = usageCheckpoint(writer);
  return {
    file: writer.getSessionFile()!,
    recordUsage(turn: Counters, cost: number) {
      const tokens = {} as Counters;
      for (const key of counters) tokens[key] = (previous?.tokens[key] ?? 0) + turn[key];
      const totals = { tokens, cost: (previous?.cost ?? 0) + cost };
      writer.appendCustomEntry(compileUsage, totals);
      return totals;
    },
    appendModelChange: writer.appendModelChange.bind(writer),
    appendThinkingLevelChange: writer.appendThinkingLevelChange.bind(writer),
    appendMessage: writer.appendMessage.bind(writer),
  };
}

// A retired source process can still be the server. Fence its original
// writer, including appendEntry functions captured before rotation. Only
// managers from the isolated CLI constructor can acknowledge this handoff.
const retiredWriters = new WeakSet<SdkSessionManager>();
let hostConstructor: typeof SdkSessionManager | undefined;
export function retireSessionWriter(manager: SdkSessionManager) {
  if (!hostConstructor || !(manager instanceof hostConstructor) || !manager.isPersisted()) {
    throw new Error('Expected a persisted host session');
  }
  retiredWriters.add(manager);
}

// After message_end listeners return, Pi immediately constructs a new
// custom_message entry from the trigger fields. Transfer the receipt only
// across that synchronous append, never into model content or plugin details.
type Custom = Extract<ReturnType<SdkSessionManager['getBranch']>[number], { type: 'custom_message' }>;
type PendingCustom = { message: Pick<Custom, 'content' | 'display' | 'customType' | 'details'>; id: string };
const pendingCustom = new WeakMap<SdkSessionManager, PendingCustom>();

export function stageCustomTurn(manager: SdkSessionManager, message: PendingCustom['message'], id: string) {
  if (!hostConstructor || !(manager instanceof hostConstructor) || pendingCustom.has(manager)) {
    throw new Error('Expected an exclusive Pi custom message writer');
  }
  const pending = { message, id };
  pendingCustom.set(manager, pending);
  queueMicrotask(() => { if (pendingCustom.get(manager) === pending) pendingCustom.delete(manager); });
}

function bindSessionFiles(SessionManager: typeof SdkSessionManager) {
  const sessionPrototype = SessionManager.prototype;
  const setSessionFile = sessionPrototype['_setSessionFile'];
  const loadEntries = sessionPrototype['_loadEntries'];
  const persist = sessionPrototype._persist;
  const rewriteFile = sessionPrototype['_rewriteFile'];
  if (![setSessionFile, loadEntries, persist, rewriteFile].every(method => typeof method === 'function')) {
    throw new Error('Unsupported Pi session file boundary');
  }
  hostConstructor = SessionManager;
  sessionPrototype._persist = function (entry) {
    if (retiredWriters.has(this)) return;
    const pending = pendingCustom.get(this);
    if (pending) {
      pendingCustom.delete(this);
      const { message, id } = pending;
      if (entry.type !== 'custom_message' || entry.customType !== message.customType ||
          entry.content !== message.content || entry.display !== message.display || entry.details !== message.details) {
        throw new Error('Pi changed the custom opening before persistence');
      }
      Object.assign(entry, { [SESSION.customTurnId]: id });
    }
    persist.call(this, entry);
  };
  sessionPrototype['_rewriteFile'] = function () {
    if (!retiredWriters.has(this)) rewriteFile.call(this);
  };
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
    if (persisted || header) assertCurrentSessionHeader(header, cliOwner());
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
    assertCurrentSessionHeader(this.getHeader(), cliOwner());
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
    const fork = writeFork(SessionManager, source, { cwd, directory, options });
    return SessionManager.open(fork.file, fork.directory);
  };
}
