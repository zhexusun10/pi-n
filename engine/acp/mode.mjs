import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAgentDir } from '../agent-dir.mjs';
import { writeJson } from '../atomic-file.mjs';

function file(cwd, id) {
  const key = createHash('sha256').update(JSON.stringify([cwd, id])).digest('hex');
  const dir = join(resolveAgentDir(), 'acp-modes');
  return { dir, path: join(dir, key + '.json') };
}

export function saveMode(cwd, id, mode) {
  const { dir, path } = file(cwd, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(path, { mode });
}

export function loadMode(cwd, id) {
  try {
    const value = JSON.parse(readFileSync(file(cwd, id).path, 'utf8'));
    if (['direct', 'compile'].includes(value?.mode)) return value.mode;
  } catch (error) {
    if (error.code === 'ENOENT') return 'direct';
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error('Unsupported ACP session mode record');
}
