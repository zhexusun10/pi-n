// Byte checks shared by staging and final-package verification. Never import
// code from the inspected tree. Paths in inventories are portable, not native.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { sha256File } from './sha256-file.mjs';

export function checkMember(name) {
  if (name.split('/').some(part => !part || /[\x00-\x1f\\:*?"<>|]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Unsafe desktop member: ' + name);
  }
}

export function inventory(directory) {
  const files = new Map();
  function walk(path, name) {
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const seen = new Set();
      for (const child of readdirSync(path).sort()) {
        checkMember(child);
        const key = child.normalize().toLowerCase();
        if (seen.has(key)) throw new Error('Duplicate desktop path: ' + child);
        seen.add(key);
        walk(join(path, child), name ? name + '/' + child : child);
      }
    } else if (stat.isFile() && stat.nlink === 1 && name) {
      files.set(name, sha256File(path));
    } else {
      throw new Error('Unexpected desktop link or special file: ' + path);
    }
  }
  walk(directory, '');
  return files;
}

export function compareInventory(expected, actual, label) {
  for (const [file, hash] of expected) {
    if (actual.get(file) !== hash) throw new Error(label + (actual.has(file) ? ' changed: ' : ' missing: ') + file);
  }
  for (const file of actual.keys()) {
    if (!expected.has(file)) throw new Error(label + ' unexpected: ' + file);
  }
}

export function under(files, prefix) {
  return new Map([...files].filter(([name]) => name.startsWith(prefix)).map(([name, hash]) => [name.slice(prefix.length), hash]));
}

function references(html) {
  return [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map(match => match[1]);
}

export function verifyFrontend(dist, files = inventory(dist)) {
  const marker = 'api-media-type.txt';
  if (!files.has(marker) || readFileSync(join(dist, marker), 'utf8').trim() !== BROWSER_API_MEDIA_TYPE) {
    throw new Error('Stale frontend API contract in ' + dist);
  }
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const refs = references(html);
  if (!/<script type="module"[^>]+src="\/assets\/[^"]+\.js"/.test(html) ||
      refs.some(ref => !ref.startsWith('/') || !files.has(ref.slice(1).split('?')[0]))) {
    throw new Error('Missing desktop frontend entry or linked asset');
  }
  const clients = new Set();
  for (const file of files.keys()) {
    if (!file.endsWith('.js')) continue;
    const js = readFileSync(join(dist, file), 'utf8');
    for (const [type] of js.matchAll(/application\/vnd\.pi-n\.v[\w.-]+\+json/g)) {
      if (type !== BROWSER_API_MEDIA_TYPE) throw new Error('Stale frontend JS API contract: ' + file);
      clients.add('/' + file);
    }
  }
  if (!refs.some(ref => clients.has(ref))) throw new Error('Missing linked browser API client in ' + dist);
}

// Use the binary's Cargo dep-info, not the private layout of build-script
// output directories or the contents of a possibly stale build cache.
// Cargo writes absolute paths with escaped spaces, including on Windows.
function embeddedStreams(releaseDir) {
  const deps = readFileSync(join(releaseDir, 'pi-n-desktop.d'), 'utf8');
  const streams = deps.split(/(?<!\\)\s+/)
    .map(path => path.replaceAll('\\ ', ' '))
    .filter(path => isAbsolute(path) && /[\\/]tauri-codegen-assets[\\/][^\\/]+$/.test(path));
  if (!streams.length) throw new Error('No Tauri assets in pi-n-desktop.d');
  return streams;
}

// Tauri embeds a second frontend, not runtime/dist. Each generated Brotli
// stream must occur in the delivered shell AND inflate to the expected asset.
// CSP rewrites index.html, so compare the linked assets for that file.
export function verifyEmbeddedFrontend(shell, releaseDir, dist, files) {
  const binary = readFileSync(shell);
  const missing = new Set(files.values());
  const index = JSON.stringify(references(readFileSync(join(dist, 'index.html'), 'utf8')));
  for (const file of embeddedStreams(releaseDir)) {
    const packed = readFileSync(file);
    if (!packed.length || !binary.includes(packed)) continue;
    const bytes = brotliDecompressSync(packed, { maxOutputLength: 64 * 1024 * 1024 });
    if (file.endsWith('.html') && JSON.stringify(references(bytes.toString())) === index) {
      missing.delete(files.get('index.html'));
    }
    missing.delete(createHash('sha256').update(bytes).digest('hex'));
    if (!missing.size) return;
  }
  throw new Error('Missing or stale embedded Tauri asset: ' + [...files].find(([, hash]) => missing.has(hash))?.[0]);
}

export function assertMacosArchitecture(path, arch) {
  const expected = arch === 'x64' ? 'x86_64' : arch;
  // -info also prints the path, which already contains "arm64" in the release archive.
  const actual = execFileSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim();
  if (!actual.split(/\s+/).includes(expected)) {
    throw new Error(`Expected ${expected} Mach-O binary, got ${actual}: ${path}`);
  }
}

export function checkExecutable(path, target) {
  const data = readFileSync(path);
  const invalid = () => { throw new Error('Invalid executable or wrong architecture for ' + target.id + ': ' + path); };
  if (data.length < 4096) invalid();
  const addon = path.endsWith('.node');
  if (target.platform === 'win32') {
    const pe = data.readUInt32LE(60);
    if (data.readUInt16LE() !== 0x5a4d || pe < 64 || pe + 264 > data.length ||
        data.readUInt32LE(pe) !== 0x4550 || data.readUInt16LE(pe + 4) !== 0x8664 ||
        !(data.readUInt16LE(pe + 22) & 2) || Boolean(data.readUInt16LE(pe + 22) & 0x2000) !== addon ||
        data.readUInt16LE(pe + 24) !== 0x20b) invalid();
  } else if (data.readUInt32LE() !== 0xfeedfacf ||
      data.readUInt32LE(4) !== (target.arch === 'arm64' ? 0x100000c : 0x1000007) ||
      data.readUInt32LE(12) !== (addon ? 8 : 2) || (!addon && !(lstatSync(path).mode & 0o111))) invalid();
  return data;
}
