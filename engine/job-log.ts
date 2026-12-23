import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, open, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { join as outputPath } from './bash-output-path.mjs';

export function jobLogPath(tool: 'bash' | 'codemode', id = randomBytes(8).toString('hex')) {
  return outputPath(tmpdir(), `pi-${tool}-${id}.log`);
}

export type LogIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

// A receipt is public while a command runs. Neither a matching name nor a
// matching byte count proves that the file is still the one we created.
export async function sameLog(path: string, owner: LogIdentity) {
  const target = await lstat(path, { bigint: true }).catch(() => undefined);
  return target?.isFile() && target.dev === owner.dev && target.ino === owner.ino;
}

// Reserve the public name before publishing a receipt. A job subject to
// review must not expose its raw bytes while the review is pending.
export function reserveLog(path: string) {
  try {
    const fd = openSync(path, 'wx', 0o600);
    try { return fstatSync(fd, { bigint: true }); }
    finally { closeSync(fd); }
  } catch {
    return undefined;
  }
}

function stagingPath(path: string) {
  const tool = basename(path).startsWith('pi-codemode-') ? 'codemode' : 'bash';
  return join(dirname(path), `pi-${tool}-${randomBytes(8).toString('hex')}.log`);
}

// Never reopen the published name for writing: it may have been replaced
// by the time the command exits. Publish the reviewed file atomically.
export async function replaceLog(path: string, text: string | Buffer) {
  const staged = stagingPath(path);
  const handle = await open(staged, 'wx', 0o600);
  try {
    try { await handle.writeFile(text); }
    finally { await handle.close(); }
    await rename(staged, path);
  }
  catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

// Only the original Code Mode result can nominate Pi's temporary spill.
// Neither the filtered details nor a path parsed from script output suffices.
export function scriptSpill(details: unknown, text: string, jobPath: string) {
  const path = (details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
  if (typeof path !== 'string' || path === jobPath) return;
  const name = basename(path);
  // The bound runtime redirects native spills to this job's session.
  // Standalone Pi still creates .txt files in the system temp directory.
  if (/^pi-codemode-[a-f0-9]{16}\.log$/.test(name)) {
    if (path !== join(dirname(jobPath), name)) return;
  } else if (!/^pi-codemode-[a-f0-9]{16}\.txt$/.test(name) || path !== join(tmpdir(), name)) return;
  const footer = `\n\n[Full output: ${path} (read with offset/limit)]`;
  if (text.includes(footer)) return { path, footer };
}

// Keep an unfiltered live log readable when Pi takes over streaming. Pi
// still needs the original name to read its result before the final handoff.
// On filesystems without hard links, adoptSpill publishes it at completion.
export async function followSpill(source: string, path: string) {
  const staged = stagingPath(path);
  await link(source, staged);
  try { await rename(staged, path); }
  catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

export async function adoptSpill(source: string, path: string) {
  if (!(await lstat(source)).isFile()) throw new Error('Invalid output file');
  if (source === path) return;
  try { await rename(source, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    // The temporary directory and the RPC session may be on different volumes.
    const staged = stagingPath(path);
    await copyFile(source, staged, constants.COPYFILE_EXCL);
    try { await rename(staged, path); }
    catch (error) {
      await unlink(staged).catch(() => {});
      throw error;
    }
    await unlink(source).catch(() => {});
  }
}
