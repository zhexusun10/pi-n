import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

/** Resolve the Tauri CLI entry without relying on a shell or .cmd shim. */
export function resolveTauriCliEntry(installationRoot) {
  const candidates = [];
  const local = join(installationRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  if (existsSync(local)) candidates.push(local);
  try {
    // Hoisted or workspace installs can live above installationRoot/node_modules.
    const hoisted = createRequire(resolve(installationRoot, 'package.json'))
      .resolve('@tauri-apps/cli/tauri.js');
    if (!candidates.includes(hoisted) && existsSync(hoisted)) candidates.push(hoisted);
  } catch {}
  for (const jsEntry of candidates) {
    return { command: process.execPath, prefixArgs: [jsEntry] };
  }
  if (process.platform !== 'win32') {
    const binEntry = join(installationRoot, 'node_modules', '.bin', 'tauri');
    if (existsSync(binEntry)) return { command: binEntry, prefixArgs: [] };
  }
  throw new Error('Could not locate @tauri-apps/cli. Run `npm ci` before running desktop build or signing commands.');
}
