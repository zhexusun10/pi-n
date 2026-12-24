import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { renameWithRetry } from './atomic-file.mjs';
import { samePath, toHostInput } from './path-identity.mjs';
import { mkdirSync, symlinkSync, copyFileSync, accessSync, statSync, readFileSync, writeFileSync, constants, rmSync, utimesSync } from 'node:fs';


const EMPTY_MODELS_CONFIG = '{\n  "providers": {}\n}\n';

export const KNOWN_PROVIDER_ENV_VARS = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  cohere: ['COHERE_API_KEY', 'CO_API_KEY'],
  perplexity: ['PERPLEXITY_API_KEY'],
  xai: ['XAI_API_KEY'],
};

export function resolveAgentDir(env = process.env) {
  let directory = toHostInput(env.PI_CODING_AGENT_DIR || join(homedir(), '.pi-n', 'pi-agent'));
  if (directory === '~' || /^~[\\/]/.test(directory)) directory = homedir() + directory.slice(1);
  return resolve(directory);
}

export function applyDisabledProviders(env = process.env) {
  const dir = resolveAgentDir(env);
  let disabled = [];
  try {
    disabled = JSON.parse(readFileSync(join(dir, 'disabled-providers.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {}
  env.PYTHONDONTWRITEBYTECODE = '1';
  if (Array.isArray(disabled)) {
    const purge = new Set();
    for (const p of disabled) {
      if (typeof p === 'string' && Object.hasOwn(KNOWN_PROVIDER_ENV_VARS, p)) {
        for (const v of KNOWN_PROVIDER_ENV_VARS[p]) purge.add(v);
      }
    }
    if (purge.size) {
      if (process.platform === 'win32' && env !== process.env) {
        for (const key of Object.keys(env)) {
          if (purge.has(key.toUpperCase())) delete env[key];
        }
      } else {
        for (const v of purge) delete env[v];
      }
    }
  }
}

// Reuse only Pi's known managed executables, not its configuration or plugins.
// No downloads on the planning critical path and no replacement of local tools.
function toolStatMatches(stat, size, mtimeMs) {
  return Boolean(stat?.isFile()) && stat.size === size && Math.abs(stat.mtimeMs - mtimeMs) <= 2;
}

function readManagedToolMeta(metaPath) {
  try {
    const value = JSON.parse(readFileSync(metaPath, 'utf8'));
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeManagedToolMeta(metaPath, sourceStat, copiedStat) {
  try {
    writeFileSync(metaPath, JSON.stringify({
      sourceSize: sourceStat.size,
      sourceMtimeMs: sourceStat.mtimeMs,
      copiedSize: copiedStat.size,
      copiedMtimeMs: copiedStat.mtimeMs,
    }), { mode: 0o600 });
  } catch {}
}

export function reuseManagedTools(directory, upstreamDirectory) {
  if (samePath(directory, upstreamDirectory)) return;
  for (const tool of ['rg', 'fd']) {
    const name = process.platform === 'win32' ? `${tool}.exe` : tool;
    const source = join(upstreamDirectory, 'bin', name);
    let sourceStat;
    try {
      sourceStat = statSync(source);
      if (!sourceStat.isFile()) continue;
      accessSync(source, constants.X_OK);
    } catch { continue; }
    const bin = join(directory, 'bin');
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { symlinkSync(source, join(bin, name)); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      continue;
    }
    const destination = join(bin, name);
    const metaPath = join(bin, `.${name}.pi-n-managed.json`);
    const statDestination = () => {
      try {
        const stat = statSync(destination);
        return stat.isFile() ? stat : undefined;
      } catch {
        return undefined;
      }
    };
    let destinationStat = statDestination();
    if (!destinationStat) {
      try {
        copyFileSync(source, destination, constants.COPYFILE_EXCL);
        try { utimesSync(destination, sourceStat.atime, sourceStat.mtime); } catch {}
        const copied = statSync(destination);
        writeManagedToolMeta(metaPath, sourceStat, copied);
      } catch {}
      continue;
    }
    const meta = readManagedToolMeta(metaPath);
    if (!meta) {
      // Adopt an exact pre-existing copy for future updates, but never overwrite
      // a user-supplied local tool that has no managed metadata.
      if (toolStatMatches(destinationStat, sourceStat.size, sourceStat.mtimeMs)) {
        writeManagedToolMeta(metaPath, sourceStat, destinationStat);
      }
      continue;
    }
    if (meta.sourceSize === sourceStat.size
        && Math.abs(meta.sourceMtimeMs - sourceStat.mtimeMs) <= 2) continue;
    if (!toolStatMatches(destinationStat, meta.copiedSize, meta.copiedMtimeMs)) continue;
    const temporary = join(bin, `.${name}.${process.pid}.${randomUUID()}.tmp`);
    try {
      copyFileSync(source, temporary);
      try { utimesSync(temporary, sourceStat.atime, sourceStat.mtime); } catch {}
      renameWithRetry(temporary, destination);
      const copied = statSync(destination);
      writeManagedToolMeta(metaPath, sourceStat, copied);
    } catch {
      // A running managed tool may stay locked on Windows; retry next startup.
    } finally {
      try { rmSync(temporary, { force: true }); } catch {}
    }
  }
}

function ensureAgentFile(path, contents) {
  try {
    writeFileSync(path, contents, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

// Provider/Auth, local login and native executions use the same dedicated
// upstream-owned configuration directory.
export function configureAgentDir() {
  const directory = resolveAgentDir();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  ensureAgentFile(join(directory, 'models.json'), EMPTY_MODELS_CONFIG);
  process.env.PI_CODING_AGENT_DIR = directory;

  reuseManagedTools(directory, join(homedir(), '.pi', 'agent'));
  return directory;
}
