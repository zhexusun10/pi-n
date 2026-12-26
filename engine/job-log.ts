import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { jobLogDirectory } from './bash-output-path.mjs';
import type { AgentToolResult } from './pi-compat.ts';

export function jobLogPath(tool: 'bash' | 'codemode', id = randomBytes(8).toString('hex')) {
  return join(jobLogDirectory(), `pi-${tool}-${id}.log`);
}

// Use the same location and permissions for a foreground preview overflow
// and for a notification that needs a log only after XML escaping.
export async function saveJobLog(tool: 'bash' | 'codemode', text: string) {
  const path = jobLogPath(tool);
  try {
    await writeFile(path, text, { flag: 'wx', mode: 0o600 });
    return { fullOutputPath: path };
  } catch (error) {
    return { fullOutputError: error instanceof Error ? error.message : String(error) };
  }
}

type LogIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

// A receipt is public while a command runs. Neither a matching name nor a
// matching byte count proves that the file is still the one we created.
function sameLog(target: BigIntStats | undefined, owner: LogIdentity) {
  return target?.isFile() && target.dev === owner.dev && target.ino === owner.ino;
}

function inspect(path: string) {
  try { return lstatSync(path, { bigint: true, throwIfNoEntry: false }); }
  catch { return undefined; }
}

// Pin a spill when the executor reports it, before a steer or a slow
// result filter can give another file time to take its name. Pi's first
// progress update may precede the asynchronous open of its write stream.
export function trackLog(path: string, identity?: LogIdentity) {
  const pin = () => {
    if (identity) return identity;
    const stats = inspect(path);
    if (stats?.isFile()) identity = stats;
    return identity;
  };
  pin();
  const owns = async (target = path) => !!identity &&
    sameLog(await lstat(target, { bigint: true }).catch(() => undefined), identity);
  return {
    path, owns, pin,
    // Receipts, /bg and quiet stops are synchronous. A previously pinned
    // identity is not evidence that the public name still belongs to us.
    currentPath: () => identity && sameLog(inspect(path), identity) ? path : undefined,
    async remove() {
      if (await owns()) await unlink(path).catch(() => {});
    },
  };
}
export type TrackedLog = ReturnType<typeof trackLog>;

// Reserve the public name before publishing a receipt. A job subject to
// review must not expose its raw bytes while the review is pending.
export function reserveLog(path: string) {
  try {
    const fd = openSync(path, 'wx', 0o600);
    try { return trackLog(path, fstatSync(fd, { bigint: true })); }
    finally { closeSync(fd); }
  } catch {
    return undefined;
  }
}

function stagingPath(path: string) {
  const tool = basename(path).startsWith('pi-codemode-') ? 'codemode' : 'bash';
  return join(dirname(path), `pi-${tool}-${randomBytes(8).toString('hex')}.log`);
}

// Check the destination after staging, not before a potentially slow
// write or cross-volume copy. Never reopen the public name for writing.
async function publish(staged: string, target: TrackedLog) {
  if (!await target.owns()) throw new Error('Output log replaced');
  await renameRetried(staged, target.path);
}

// Windows antivirus or an external reader (Get-Content -Wait, an editor without
// FILE_SHARE_DELETE) can briefly lock the public name. Retry transient sharing
// errors instead of failing the handoff and discarding complete evidence.
const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function renameRetried(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function replaceLog(target: TrackedLog, text: string | Buffer) {
  const staged = stagingPath(target.path);
  const handle = await open(staged, 'wx', 0o600);
  try {
    try { await handle.writeFile(text); }
    finally { await handle.close(); }
    await publish(staged, target);
  }
  catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

// Only the original Code Mode result can nominate Pi's temporary spill.
// Neither the filtered details nor a path parsed from script output suffices.
export function scriptSpill({ details, content }: AgentToolResult<unknown>, jobPath: string) {
  const path = (details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
  if (typeof path !== 'string' || path === jobPath) return;
  const name = basename(path);
  // The bound runtime redirects native spills to this job's session.
  // Standalone Pi still creates .txt files in the system temp directory.
  if (/^pi-codemode-[a-f0-9]{16}\.log$/.test(name)) {
    if (path !== join(dirname(jobPath), name)) return;
  } else if (!/^pi-codemode-[a-f0-9]{16}\.txt$/.test(name) || path !== join(tmpdir(), name)) return;
  const footer = `\n\n[Full output: ${path} (read with offset/limit)]`;
  const index = content.findIndex(block => block.type === 'text' && block.text.includes(footer));
  if (index < 0) return;
  // Keep Pi's native spill convention and its presentation together. Never
  // strip a similar-looking line, a different path or a later filter's text.
  const preview = content.map((block, i) => i === index && block.type === 'text'
    ? { ...block, text: block.text.replace(footer, '') } : block);
  return { log: trackLog(path), preview };
}

// Keep an unfiltered live log readable when Pi takes over streaming. Pi
// still needs the original name to read its result before the final handoff.
// On filesystems without hard links, adoptSpill publishes it at completion.
export async function followSpill(source: TrackedLog, target: TrackedLog) {
  const staged = stagingPath(target.path);
  await link(source.path, staged);
  try {
    const owner = source.pin();
    if (!owner || !await source.owns(staged)) throw new Error('Output log replaced');
    await publish(staged, target);
    return trackLog(target.path, owner);
  }
  catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

export async function adoptSpill(source: TrackedLog, target: TrackedLog) {
  if (!await source.owns()) throw new Error('Invalid output file');
  try { await publish(source.path, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    // The temporary directory and the RPC session may be on different volumes.
    const staged = stagingPath(target.path);
    await copyFile(source.path, staged, constants.COPYFILE_EXCL);
    try { await publish(staged, target); }
    catch (error) {
      await unlink(staged).catch(() => {});
      throw error;
    }
    await source.remove();
  }
}
