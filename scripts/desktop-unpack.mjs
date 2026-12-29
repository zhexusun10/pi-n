// Only inspect local build outputs (or CI artifacts bound to the build's
// trusted receipt). Never run an installer or extract into an existing tree.
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { checkMember, inventory } from './desktop-payload.mjs';

const maxBytes = 512 * 1024 * 1024;
const shell = 'pi-n-desktop.exe';

function run(tool, args, cwd, binary = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|TEMP|TMP|TMPDIR)$/i.test(key)));
  return execFileSync(tool, args, {
    cwd, env, windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
    encoding: binary ? 'buffer' : 'utf8', maxBuffer: binary ? maxBytes : 16 * 1024 * 1024,
  });
}

function unique(seen, name) {
  checkMember(name);
  const key = name.normalize().toLowerCase();
  if (seen.has(key)) throw new Error('Duplicate desktop archive member: ' + name);
  seen.add(key);
}

export function nsisMembers(list) {
  const [header, body] = list.replaceAll('\r\n', '\n').split('\n----------\n');
  if (!/^Type = Nsis$/m.test(header) || !body) throw new Error('Expected a 7-Zip NSIS listing');
  const seen = new Set();
  const entries = [];
  for (const record of body.trimEnd().split('\n\n')) {
    const match = /^Path = (.+)\nSize = (\d*)\n/.exec(record);
    if (!match || /\nPath = |^(?:Symbolic Link|Hard Link|Reparse Point) = /m.test(record)) {
      throw new Error('Unsupported NSIS member or link');
    }
    const name = match[1].replaceAll('\\', '/');
    unique(seen, name);
    // 7-Zip can list NSIS's generated uninstaller alongside its plugins.
    // Neither is part of the selected shell/node/runtime extraction stream.
    if (name === 'uninstall.exe' || name.startsWith('$PLUGINSDIR/')) continue;
    if (name !== shell && !/^(node|runtime)\//.test(name)) throw new Error('Unexpected NSIS member: ' + name);
    entries.push({ name, size: match[2] ? Number(match[2]) : null });
  }
  if (!seen.has(shell) || entries.slice(0, -1).some(entry => entry.size === null)) {
    throw new Error('Incomplete NSIS file table');
  }
  return entries;
}

function unpackNsis(artifact, output) {
  const tool = process.env.PI_N_7ZIP || join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
  if (!isAbsolute(tool) || !lstatSync(tool, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('NSIS verification blocked: set PI_N_7ZIP to an absolute trusted offline 7z.exe or run on Windows CI');
  }
  const list = run(tool, ['l', '-slt', '-sccUTF-8', '-tNsis', artifact], output);
  const members = nsisMembers(list);
  // No archive-directed filesystem writes, even if the listing is malformed.
  // 7-Zip leaves the last size blank on solid NSIS. Bound the whole stream.
  const bytes = run(tool, ['x', '-so', '-tNsis', artifact, shell, 'node/*', 'runtime/*'], output, true);
  let offset = 0;
  for (const { name, size } of members) {
    const end = size === null ? bytes.length : offset + size;
    if (end > bytes.length) throw new Error('Truncated NSIS payload: ' + name);
    const path = join(output, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes.subarray(offset, end), { flag: 'wx' });
    offset = end;
  }
  if (offset !== bytes.length) throw new Error('Unexpected trailing NSIS payload');
  return output;
}

export function checkUpdaterMembers(names, verbose, app) {
  const seen = new Set();
  const entries = names.trimEnd().split('\n');
  const rows = verbose.trimEnd().split('\n');
  if (entries.length !== rows.length) throw new Error('Invalid updater archive listing');
  entries.forEach((entry, i) => {
    const name = entry.replace(/\/$/, '');
    unique(seen, name);
    if (!/^[-d]/.test(rows[i]) || (name !== app && !name.startsWith(app + '/'))) {
      throw new Error('Unexpected updater member or link: ' + name);
    }
  });
}

export function unpackDesktopArtifact(path, output, kind, productName) {
  const artifact = resolve(path);
  if (!lstatSync(artifact).isFile()) throw new Error('Expected regular desktop artifact: ' + artifact);
  mkdirSync(output);
  if (kind === 'nsis') return unpackNsis(artifact, output);
  if (process.platform !== 'darwin') throw new Error('macOS package verification requires macOS');
  const app = productName + '.app';
  checkMember(app);
  if (kind === 'updater') {
    const tar = flags => run('/usr/bin/tar', [flags, artifact], output);
    checkUpdaterMembers(tar('-tzf'), tar('-tvzf'), app);
    tar('-xzf');
  } else if (kind === 'dmg') {
    // A failed detach must never put a mount under recursive cleanup.
    const mount = mkdtempSync(join(tmpdir(), 'pin-dmg-'));
    try {
      run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, artifact], output);
      try {
        const source = join(mount, app);
        inventory(source); // reject links before copying; ignore the Applications shortcut outside the app
        cpSync(source, join(output, app), { recursive: true, verbatimSymlinks: true });
      } finally {
        run('/usr/bin/hdiutil', ['detach', mount], output);
      }
    } finally {
      rmdirSync(mount);
    }
  } else throw new Error('Unsupported desktop package: ' + kind);
  return join(output, app);
}
