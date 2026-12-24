// Cross-platform filesystem identity for model-facing path adaptation.
// This module compares real paths, converts Node/Git Bash spellings and maps
// source-project paths to the current private workspace. It is not a sandbox.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const caseCache = new Map();
const trailingSep = new RegExp(`\\${sep}+$`);

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const renamePause = new Int32Array(new SharedArrayBuffer(4));

/** Atomically replace a file, retrying transient sharing/access errors. */
export function renameWithRetry(from, to, { attempts = 6, delayMs = 20 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_RENAME.has(error?.code) || attempt === attempts - 1) throw error;
      Atomics.wait(renamePause, 0, 0, delayMs * (attempt + 1));
    }
  }
  throw lastError;
}

/** Strip Rust's extended Windows prefix for Node/Git Bash consumers. */
export function hostPath(value) {
  if (process.platform !== 'win32') return value;
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  // Node consumers also accept the forward-slash extended spelling.
  if (value.startsWith('//?/UNC/')) return `\\\\${value.slice(8).replaceAll('/', '\\')}`;
  if (value.startsWith('//?/')) return value.slice(4).replaceAll('/', '\\');
  return value;
}

function swapAsciiCase(value) {
  return value.replace(/[A-Za-z]/g, character =>
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase());
}

function lstatSafe(target) {
  try {
    return lstatSync(target, { bigint: true });
  } catch {
    return undefined;
  }
}

/**
 * Whether the volume containing an existing directory folds letter case.
 * macOS can use either APFS mode; Windows is always case-insensitive.
 * Probes stay on the target volume's device so mount points never borrow the
 * parent filesystem's case behavior.
 */
export function isCaseInsensitive(directory) {
  if (process.platform === 'win32') return true;
  if (process.platform !== 'darwin' || typeof directory !== 'string' || !directory) return false;
  let cursor = resolve(toHostInput(directory));
  while (true) {
    if (lstatSafe(cursor)) {
      let existing = cursor;
      try {
        existing = hostPath(realpathSync.native(existing));
      } catch {}
      let dirStats = lstatSafe(existing);
      let dir = existing;
      if (!dirStats || !dirStats.isDirectory()) {
        dir = dirname(existing);
        try {
          dir = hostPath(realpathSync.native(dir));
        } catch {}
        dirStats = lstatSafe(dir);
      }
      if (!dirStats || !dirStats.isDirectory()) return false;
      const devKey = dirStats.dev.toString();
      if (caseCache.has(devKey)) return caseCache.get(devKey);

      const targetDev = dirStats.dev;
      let probeDir = dir;
      let mountRoot = dir;
      let resolvedValue;
      while (true) {
        const parent = dirname(probeDir);
        const parentStats = parent !== probeDir ? lstatSafe(parent) : undefined;
        const name = basename(probeDir);
        if (parentStats && parentStats.dev === targetDev && /[A-Za-z]/.test(name)) {
          const entryStats = lstatSafe(probeDir);
          const swappedStats = lstatSafe(join(parent, swapAsciiCase(name)));
          resolvedValue = Boolean(
            entryStats && swappedStats && swappedStats.dev === entryStats.dev && swappedStats.ino === entryStats.ino,
          );
          break;
        }
        try {
          let chosen;
          for (const entry of readdirSync(probeDir)) {
            if (!/[A-Za-z]/.test(entry)) continue;
            const entryStats = lstatSafe(join(probeDir, entry));
            if (!entryStats || entryStats.dev !== targetDev) continue;
            if (entryStats.isDirectory()) {
              chosen = [entry, entryStats];
              break;
            }
            // Regular/link hardlinks can share an inode across distinct ASCII-case names;
            // only single-link non-directories prove same-entry case folding.
            if (!chosen && entryStats.nlink === 1n) {
              chosen = [entry, entryStats];
            }
          }
          if (chosen) {
            const [entry, entryStats] = chosen;
            const swappedStats = lstatSafe(join(probeDir, swapAsciiCase(entry)));
            resolvedValue = Boolean(
              swappedStats && swappedStats.dev === entryStats.dev && swappedStats.ino === entryStats.ino,
            );
            break;
          }
        } catch {}
        if (!parentStats || parentStats.dev !== targetDev || parent === probeDir) {
          mountRoot = probeDir;
          break;
        }
        probeDir = parent;
      }
      if (resolvedValue === undefined) {
        let hasCliTools = false;
        try {
          // Only invoke /usr/bin/python3 when Xcode/CommandLineTools is present;
          // on a clean macOS machine the stub binary otherwise triggers an install UI dialog.
          execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 1000 });
          hasCliTools = true;
        } catch {}
        if (hasCliTools) {
          try {
            execFileSync(
              '/usr/bin/python3',
              [
                '-c',
                'import ctypes, sys; r = ctypes.CDLL(None).pathconf(sys.argv[1].encode(), 11); sys.exit(0 if r == 0 else 1 if r == 1 else 2)',
                mountRoot,
              ],
              { stdio: 'ignore', timeout: 2000 },
            );
            resolvedValue = true;
          } catch (error) {
            if (error?.status === 1) resolvedValue = false;
          }
        }
      }
      if (resolvedValue !== undefined) {
        caseCache.set(devKey, resolvedValue);
        return resolvedValue;
      }
      return false;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

export function resolveSourceCaseInsensitive(workspaceCaseInsensitive, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  if (process.env.PI_N_SOURCE_CASE_INSENSITIVE === '1') return true;
  if (process.env.PI_N_SOURCE_CASE_INSENSITIVE === '0') return false;
  return workspaceCaseInsensitive;
}

// Seatbelt can deny access to the project itself. Verify only the system
// links, never realpath a project operand or follow links inside the project.
const privateAliases = process.platform === 'darwin' ? ['/var', '/tmp', '/etc'].filter(alias => {
  try { return resolve('/', readlinkSync(alias)) === `/private${alias}`; }
  catch { return false; }
}) : [];

/** Expand only configured roots, not arbitrary paths in model input. */
export function macosPathVariants(path, caseInsensitive) {
  const key = privateAliases.length && caseInsensitive ? path.toLowerCase() : path;
  for (const alias of privateAliases) {
    const canonical = `/private${alias}`;
    if (key === alias || key.startsWith(`${alias}/`)) return [path, `/private${path}`];
    if (key === canonical || key.startsWith(`${canonical}/`)) return [path, path.slice('/private'.length)];
  }
  return [path];
}

export function projectRootSpellings(project, alias, caseInsensitive) {
  const roots = [resolve(project), resolve(alias)];
  return [...new Set(roots.flatMap(root => macosPathVariants(root, caseInsensitive)))]
    .sort((a, b) => b.length - a.length);
}

export function relativePreservingCase(root, target, caseInsensitive) {
  const resolvedRoot = resolve(toHostInput(root));
  const resolvedTarget = resolve(toHostInput(target));
  const rootParsed = parse(resolvedRoot);
  const targetParsed = parse(resolvedTarget);
  if (foldPath(rootParsed.root, caseInsensitive) !== foldPath(targetParsed.root, caseInsensitive)) {
    return undefined;
  }
  const splitPattern = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const rootParts = resolvedRoot.slice(rootParsed.root.length).split(splitPattern).filter(Boolean);
  const targetParts = resolvedTarget.slice(targetParsed.root.length).split(splitPattern).filter(Boolean);
  if (targetParts.length < rootParts.length) return undefined;
  for (let i = 0; i < rootParts.length; i++) {
    if (foldPath(targetParts[i], caseInsensitive) !== foldPath(rootParts[i], caseInsensitive)) {
      return undefined;
    }
  }
  return targetParts.slice(rootParts.length).join(sep);
}

export function foldPath(value, caseInsensitive) {
  let text = process.platform === 'darwin' ? value.normalize('NFD') : value;
  if (process.platform === 'win32') text = text.replaceAll('/', '\\');
  return caseInsensitive ? text.toLowerCase() : text;
}

/** Prefix check that follows the same case/Unicode rules as path mapping. */
export function pathStartsWith(value, prefix, caseInsensitive) {
  const foldedValue = foldPath(value, caseInsensitive);
  const foldedPrefix = foldPath(prefix, caseInsensitive);
  if (!foldedPrefix) return false;
  // foldPath already converts Windows slash aliases to the native separator.
  return foldedValue === foldedPrefix || foldedValue.startsWith(
    foldedPrefix.endsWith(sep) ? foldedPrefix : foldedPrefix + sep,
  );
}

function statusIdentity(left, right) {
  if (process.platform === 'win32') return undefined;
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {}
  return undefined;
}

/** Compare two existing or prospective paths without trusting spelling. */
export function samePath(left, right) {
  if (left === right) return true;
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = resolve(toHostInput(left));
  const b = resolve(toHostInput(right));
  if (a === b) return true;
  const identity = statusIdentity(a, b);
  if (identity !== undefined) return identity;
  const actualA = actualPath(a);
  const actualB = actualPath(b);
  if (actualA === actualB) return true;
  const insensitive = process.platform === 'win32'
    || isCaseInsensitive(actualA) || isCaseInsensitive(actualB);
  return foldPath(actualA, insensitive) === foldPath(actualB, insensitive);
}

/** Stable key for de-duplicating resources on case/Unicode-insensitive volumes. */
export function pathKey(value) {
  const path = actualPath(value);
  const insensitive = process.platform === 'win32' || isCaseInsensitive(path);
  return foldPath(hostPath(path), insensitive).replace(trailingSep, '');
}

/** Convert a file URL or Git Bash /c/... spelling to a Node host path. */
export function toHostInput(value) {
  if (typeof value !== 'string') return value;
  let text = value;
  if (/^file:/i.test(text)) {
    try { text = fileURLToPath(text); } catch { return value; }
  }
  if (process.platform === 'win32') {
    text = text.replace(/^\/(?:cygdrive\/)?([A-Za-z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`);
  }
  return hostPath(text);
}

const dataPathComponent = /[\\/]data(?:[\\/]|$)/i;

/** Whether a path lives inside a private Run's data directory. */
export function hasDataPathComponent(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false;
  let normalized = value;
  if (process.platform === 'darwin') {
    normalized = normalized.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, '')
      .replace(/^\/Volumes\/[^/]+(?=\/|$)/i, '') || '/';
  }
  return dataPathComponent.test(normalized);
}

/** The private temp scratch used by managed Bash shells, when configured. */
export function modelShellScratch(env = process.env) {
  for (const key of ['XDG_CACHE_HOME', 'PI_N_CACHE_DIR']) {
    const value = env?.[key];
    if (typeof value === 'string' && value && !value.includes('\0') && !hasDataPathComponent(value)) {
      return `${value.replace(/[\\/]+$/, '')}/tmp`;
    }
  }
  return undefined;
}

// Git Bash mounts such as /tmp are not derivable from the drive spelling.
// Each workspace/mapper builds its own alias table from cygpath; keeping it
// local prevents one workspace from overwriting another's mounts and keeps
// concurrent Runs with private temp scratches independent.
const aliasCache = new WeakMap();
const EMPTY_ALIASES = Object.freeze([]);
function sortedAliases(entries) {
  if (!Array.isArray(entries)) return EMPTY_ALIASES;
  const cached = aliasCache.get(entries);
  if (cached) return cached;
  const seen = new Set();
  const aliases = [];
  for (const [msys, host] of entries) {
    if (typeof msys !== 'string' || typeof host !== 'string') continue;
    const from = msys.replaceAll('\\', '/');
    const to = host.replaceAll('\\', '/');
    if (!from.startsWith('/') || from.startsWith('//') || from === to || seen.has(from)) continue;
    seen.add(from);
    aliases.push([from, to]);
  }
  aliases.sort(([a], [b]) => b.length - a.length);
  aliasCache.set(entries, aliases);
  return aliases;
}

/** Convert a Git Bash mount to the host path for tool input. */
export function msysHostInput(value, aliases = EMPTY_ALIASES) {
  if (process.platform !== 'win32' || typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return value;
  }
  for (const [msys, host] of sortedAliases(aliases)) {
    if (value === msys || value.startsWith(`${msys}/`)) {
      return `${host}${value.slice(msys.length)}`;
    }
  }
  // Without cygpath aliases fall back to the managed shell's private scratch
  // (or the host temp directory when no scratch is configured).
  if (value === '/tmp' || value.startsWith('/tmp/')) {
    const temp = modelShellScratch(process.env) || process.env.TEMP || process.env.TMP;
    if (temp) return `${temp.replace(/[\\/]+$/, '').replaceAll('\\', '/')}${value.slice(4)}`;
  }
  return value;
}

let cygpath;
const msysPaths = new Map();

function trustedGit() {
  return process.env.PI_N_TRUSTED_GIT || 'git';
}

function gitCygpath() {
  // Prefer the protected trusted Git binding over a business PATH shim.
  const candidates = [];
  const trusted = process.env.PI_N_TRUSTED_GIT;
  if (trusted) {
    const install = resolve(trusted, '../..');
    candidates.push(resolve(install, 'usr/bin/cygpath.exe'), resolve(install, '../../usr/bin/cygpath.exe'));
  }
  const known = candidates.find(candidate => existsSync(candidate));
  if (known) return known;
  try {
    const execPath = execFileSync(trustedGit(), ['--exec-path'], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
    candidates.push(resolve(execPath, '../../../usr/bin/cygpath.exe'));
  } catch (error) {
    // Do not permanently poison the converter cache on transient load failures.
    if (error?.code !== 'ENOENT') return undefined;
    // Git is absent: fall through to the drive-letter spelling; no shell starts.
  }
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

function driveFallback(value) {
  return value.replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
}

// Convert paths under the same temp bindings the managed Bash shell receives,
// so a Git Bash /tmp mount and the file tools agree on the same host directory.
export function cygpathEnv() {
  const env = { ...process.env };
  const scratch = modelShellScratch(process.env);
  if (!scratch) return env;
  for (const key of Object.keys(env)) if (/^(?:TMPDIR|TMP|TEMP)$/i.test(key)) delete env[key];
  env.TMPDIR = scratch;
  env.TMP = scratch;
  env.TEMP = scratch;
  return env;
}

function tempEnvKey(env) {
  return Object.entries(env)
    .filter(([key]) => /^(?:TMPDIR|TMP|TEMP)$/i.test(key))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key.toLowerCase()}=${value}`)
    .join('\0');
}

function msysCacheKey(value, env) {
  return `${tempEnvKey(env)}\0${value}`;
}

function prefetchMsysPaths(values, env) {
  if (process.platform !== 'win32') return;
  // A semicolon is Git's path-list separator; never put such a value in the
  // one-shot batch, even if the output split count happens to look valid.
  const pending = [...new Set(values)].filter(value =>
    !msysPaths.has(msysCacheKey(value, env)) && !value.includes(';'));
  if (!pending.length) return;
  if (cygpath === undefined) cygpath = gitCygpath();
  if (!cygpath) return;
  try {
    const output = execFileSync(cygpath, ['-u', '-p', pending.join(';')],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, env }).trim();
    const converted = output.split(':');
    if (converted.length === pending.length) {
      pending.forEach((value, index) => msysPaths.set(msysCacheKey(value, env), converted[index]));
    } else {
      // Let the per-value converter retry rather than caching a partial batch.
      for (const value of pending) msysPaths.delete(msysCacheKey(value, env));
    }
  } catch {
    // Leave entries uncached so msysPath can convert or retry per value.
  }
}

export function msysPath(value, env = cygpathEnv()) {
  const cacheKey = msysCacheKey(value, env);
  if (msysPaths.has(cacheKey)) return msysPaths.get(cacheKey);
  // Git Bash may expose mounts such as /tmp, not just /c/.... Use its path
  // converter without starting a replacement shell or changing Pi commands.
  if (cygpath === undefined) cygpath = gitCygpath();
  let result = driveFallback(value);
  let converted = false;
  if (cygpath) {
    try {
      result = execFileSync(cygpath, ['-u', value], { encoding: 'utf8', windowsHide: true, timeout: 15000, env }).trim();
      converted = true;
    } catch {
      // Transient converter failures must not cache a wrong drive fallback.
    }
  } else {
    converted = cygpath === null;
  }
  if (converted) msysPaths.set(cacheKey, result);
  return result;
}

/** Per-workspace Git Bash mount conversion; never mutates global state. */
export function createMsysHostResolver(extraRoots = [], env) {
  if (process.platform !== 'win32') return value => value;
  env ??= cygpathEnv();
  const slashRoot = value => hostPath(value).replaceAll('\\', '/');
  const tempRoots = [slashRoot(tmpdir())];
  const scratch = modelShellScratch(process.env);
  if (scratch) tempRoots.push(slashRoot(scratch));
  const roots = [...new Set([...tempRoots, ...extraRoots.filter(Boolean).map(slashRoot)])];
  prefetchMsysPaths(roots, env);
  const aliases = roots
    .map(slash => [msysPath(slash, env), slash])
    .filter(([msys, host]) => msys && msys !== host)
    .sort(([a], [b]) => b.length - a.length);
  return value => msysHostInput(value, aliases);
}

/**
 * Resolve a path to its actual host spelling, keeping missing leaf components
 * under the deepest existing ancestor. This mirrors Rust `actual_path()` and
 * covers Windows 8.3 names, junctions, drive aliases and macOS case spelling.
 */
export function actualPath(value) {
  if (typeof value !== 'string') return value;
  const original = resolve(toHostInput(value));
  const missing = [];
  let candidate = original;
  while (true) {
    try {
      const actual = hostPath(realpathSync.native(hostPath(candidate)));
      return missing.length ? resolve(actual, ...missing.reverse()) : actual;
    } catch {}
    const parent = dirname(candidate);
    if (parent === candidate) return original;
    missing.push(basename(candidate));
    candidate = parent;
  }
}

/** Whether a path is inside a root after host spelling and case folding. */
export function pathWithin(value, root, caseInsensitive = isCaseInsensitive(root)) {
  if (typeof value !== 'string' || typeof root !== 'string') return false;
  return pathStartsWith(resolve(toHostInput(value)), resolve(toHostInput(root)), caseInsensitive);
}

/**
 * Map a source-project path to the current workspace. The active workspace
 * takes precedence; among source roots exact spelling wins over a folded
 * match. Internal paths use host spelling; non-project paths are returned
 * unchanged in the caller's spelling (external host paths).
 */
export function mapPhysicalPath(
  value,
  workspace,
  roots,
  workspaceCaseInsensitive = isCaseInsensitive(workspace),
  sourceCaseInsensitive = workspaceCaseInsensitive,
) {
  if (typeof value !== 'string') return value;
  const path = resolve(toHostInput(value));
  // Paths already in the target workspace need no source-prefix work. This
  // keeps file-tool calls on already-mapped paths cheap on Windows.
  const workspacePath = resolve(workspace);
  for (const active of macosPathVariants(workspacePath, workspaceCaseInsensitive)) {
    if (relativePreservingCase(active, path, false) !== undefined) return path;
    if (workspaceCaseInsensitive) {
      const suffix = relativePreservingCase(active, path, true);
      if (suffix !== undefined) return resolve(workspacePath, suffix);
    }
  }
  for (const root of roots) {
    const suffix = relativePreservingCase(root, path, false);
    if (suffix !== undefined) return resolve(workspace, suffix);
  }
  for (const root of roots) {
    const suffix = relativePreservingCase(root, path, sourceCaseInsensitive);
    if (suffix !== undefined) return resolve(workspace, suffix);
  }
  // Resolve the actual host spelling as a best-effort fallback. The workspace
  // and the requested path are local, so this covers symlinks and missing
  // leaves. Source roots are probed only on Windows; elsewhere the source can
  // be inaccessible inside the execution sandbox and must not be required.
  const actual = actualPath(path);
  const actualWorkspace = actualPath(workspacePath);
  if (actual !== path || actualWorkspace !== workspacePath) {
    if (relativePreservingCase(actualWorkspace, actual, false) !== undefined) return actual;
    const actualSuffix = relativePreservingCase(actualWorkspace, actual, workspaceCaseInsensitive);
    if (actualSuffix !== undefined) return resolve(actualWorkspace, actualSuffix);
  }
  if (process.platform === 'win32' && sourceCaseInsensitive) {
    for (const root of roots) {
      // MSYS roots are matched lexically above; resolving them as Win32 paths
      // would turn /c/... into C:\c\... and could match an unrelated folder.
      // Keep forward-slash UNC/extended roots available for realpath.
      if (root.startsWith('/') && !root.startsWith('//')) continue;
      const suffix = relativePreservingCase(actualPath(resolve(root)), actual, sourceCaseInsensitive);
      if (suffix !== undefined) return resolve(workspace, suffix);
    }
  }
  return value;
}
