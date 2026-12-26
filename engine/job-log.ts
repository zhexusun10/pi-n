import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { jobLogDirectory } from './bash-output-path.mjs';
import type { AgentToolResult } from './pi-compat.ts';
import type { ToolLifecycle } from './tool-lifecycle.ts';

export function jobLogPath(tool: 'bash' | 'codemode', id = randomBytes(8).toString('hex')) {
  return join(jobLogDirectory(), `pi-${tool}-${id}.log`);
}

// Use the same location and permissions for a foreground preview overflow
// and for a notification that needs a log only after XML escaping.
export async function saveJobLog(tool: 'bash' | 'codemode', text: string) {
  const path = jobLogPath(tool);
  try {
    const log = await writeNewLog(path, text);
    if (!log.currentPath()) throw new Error('Output log replaced');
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
const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function publish(staged: TrackedLog, target: TrackedLog) {
  for (let attempt = 0; ; attempt++) {
    // Recheck both identities after a Windows sharing violation. A different
    // file can take either name during the wait.
    if (!await staged.owns() || !await target.owns()) throw new Error('Output log replaced');
    try {
      await rename(staged.path, target.path);
      return trackLog(target.path, staged.pin());
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

async function writeNewLog(path: string, text: string | Buffer) {
  const handle = await open(path, 'wx', 0o600);
  let output: TrackedLog | undefined;
  try {
    try {
      output = trackLog(path, await handle.stat({ bigint: true }));
      await handle.writeFile(text);
      return output;
    }
    finally { await handle.close(); }
  }
  catch (error) {
    await output?.remove();
    throw error;
  }
}

async function replaceLog(target: TrackedLog, text: string | Buffer) {
  const staged = await writeNewLog(stagingPath(target.path), text);
  try { return await publish(staged, target); }
  catch (error) {
    await staged.remove();
    throw error;
  }
}

export const scriptLogFooter = (path: string) => `\n\n[Full output: ${path} (read with offset/limit)]`;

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
  const footer = scriptLogFooter(path);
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
  const linked = trackLog(staged);
  try {
    if (!source.pin() || !await source.owns(staged)) throw new Error('Output log replaced');
    return await publish(linked, target);
  }
  catch (error) {
    await linked.remove();
    throw error;
  }
}

async function adoptSpill(source: TrackedLog, target: TrackedLog) {
  try { return await publish(source, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    // The temporary directory and the RPC session may be on different volumes.
    const staged = stagingPath(target.path);
    await copyFile(source.path, staged, constants.COPYFILE_EXCL);
    const copy = trackLog(staged);
    try {
      if (!await source.owns()) throw new Error('Output log replaced');
      return await publish(copy, target);
    }
    catch (error) {
      await copy.remove();
      throw error;
    }
  }
}

// All jobs have a single owner for their public receipt and any private
// output. Captures describe where the complete bytes are after flushing.
// Only this owner may choose a fallback or release either file.
export type LogSource = 'receipt' | 'spill' | 'invalid' | Buffer;

export class JobLog {
  protected readonly live: boolean;
  protected receipt?: TrackedLog;
  protected spill?: TrackedLog;
  private file?: FileHandle;
  private drained?: Promise<LogSource>;
  private published?: TrackedLog;
  private readonly kind: 'bash' | 'codemode';

  constructor(kind: 'bash' | 'codemode', live = false) {
    this.kind = kind;
    this.live = live;
  }

  get log() { return this.receipt?.path; }
  currentPath() { return this.receipt?.currentPath(); }
  publishedPath() { return this.published?.currentPath(); }

  // An explicit Bash command writes even before it has a receipt. Pin the
  // file while the handle is ours, before the executor destroys its stream.
  async open(publicPath: string) {
    const path = this.live ? publicPath : jobLogPath(this.kind);
    const file = this.file = await open(path, 'wx+', 0o600);
    const output = trackLog(path, await file.stat({ bigint: true }));
    if (this.live) this.receipt = output;
    else this.spill = output;
    return { file, path, currentPath: output.currentPath };
  }

  promote(path: string) {
    this.receipt ??= reserveLog(path);
    return this.currentPath();
  }

  // Pin before draining children or running filters, even if a stop wins.
  takeScript(result: AgentToolResult<unknown>, publicPath: string) {
    const output = scriptSpill(result, publicPath);
    this.spill = output?.log;
    return output?.preview;
  }

  protected async flush(): Promise<LogSource> {
    await this.file?.close();
    return this.spill ? 'spill' : 'receipt';
  }

  private drain() {
    return this.drained ??= this.flush().catch(() => 'invalid' as const);
  }

  async publish({ text, changed, failed }: { text: string; changed: boolean; failed?: boolean }) {
    const source = await this.drain();
    const target = this.receipt;
    // A filter owns the replacement, even when it is empty. If its write
    // fails, no unfiltered bytes may be selected as fallback evidence.
    const writeText = changed || (this.kind === 'codemode' && !this.spill);
    // An explicit stream returns command failures, so a throw from its
    // executor indicates that capturing the output itself failed.
    if (!writeText && (source === 'invalid' || (this.file && failed))) return;
    if (target) {
      try {
        if (writeText) this.published = await replaceLog(target, text);
        else if (Buffer.isBuffer(source)) this.published = await replaceLog(target, source);
        else if (source === 'spill') this.published = await adoptSpill(this.spill!, target);
        else this.published = target;
        this.receipt = this.published;
      } catch { /* The public name is unavailable. Check the original below. */ }
    }
    // Both failed reservations and failed handoffs can leave one complete
    // original. A partial live stream or an empty placeholder never qualifies.
    if (!this.published && !writeText && source === 'spill' && await this.spill?.owns()) this.published = this.spill;
    return this.publishedPath();
  }

  // XML escaping can require a full log even when Pi kept the whole output.
  // A late stop must also clean up this file, using its pinned identity.
  async saveOverflow(text: string) {
    try {
      this.published = await writeNewLog(jobLogPath(this.kind), text);
      return this.published.currentPath();
    } catch { return undefined; }
  }

  async release(life: Pick<ToolLifecycle, 'transferred' | 'logPolicy'>, failed: boolean) {
    // An unpromoted Pi call still owns its native output, including a
    // timeout's log. An inline explicit Bash result owns its file on success.
    if (!life.transferred && !this.file && !(this.kind === 'codemode' && this.spill)) return;
    const source = await this.drain();
    if (life.logPolicy === 'inline' && !failed && source !== 'invalid') {
      this.published = this.receipt ?? this.spill;
      return;
    }
    const { receipt, spill, published } = this;
    if (spill && spill !== published && spill.path !== receipt?.path) await spill.remove();
    const policy = life.logPolicy;
    const keepReceipt = policy === 'keep-receipt' || (policy === 'keep-live' && this.live) ||
      (policy === 'publish' && published === receipt);
    if (!keepReceipt) await receipt?.remove();
    // A stop can arrive while we release a placeholder for a fallback.
    if (published && published !== receipt && life.logPolicy !== 'publish') await published.remove();
  }
}
