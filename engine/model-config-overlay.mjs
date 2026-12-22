import { chmodSync, copyFileSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { samePath } from './path-identity.mjs';

let temporaryDirectory;
let temporaryCleanupRegistered = false;
let temporarySequence = 0;
const snapshots = new Map();
function temporaryModelsPath(content) {
  const digest = createHash('sha256').update(content).digest('hex');
  const existing = snapshots.get(digest);
  if (existing && existsSync(existing)) return existing;
  if (!temporaryDirectory || !existsSync(temporaryDirectory)) {
    temporaryDirectory = mkdtempSync(join(tmpdir(), 'pi-n-models-'));
    if (!temporaryCleanupRegistered) {
      temporaryCleanupRegistered = true;
      process.once('exit', () => {
        if (temporaryDirectory) try { rmSync(temporaryDirectory, { recursive: true, force: true }); } catch {}
      });
    }
  }
  const path = join(temporaryDirectory, `models-${++temporarySequence}.json`);
  writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
  snapshots.set(digest, path);
  return path;
}

// Provider fields and model overrides merge recursively. Model definitions are
// keyed like Pi's provider composer: omitted type means chat, and an image
// or classifier can share the same provider and id without replacing it.
function modelKey(model) {
  if (typeof model?.id === 'string') return JSON.stringify([model.type ?? 'chat', model.id]);
}

function mergeProvider(base, preferred) {
  const result = merge(base, preferred);
  // Only providers.<id>.models is a catalog. A request field such as
  // samplingParams.models is an ordered routing preference, replaced as a unit.
  if (Array.isArray(base?.models) && Array.isArray(preferred?.models)) {
    const keys = new Set(preferred.models.map(modelKey).filter(key => key !== undefined));
    result.models = [...base.models.filter(model => !keys.has(modelKey(model))), ...preferred.models];
  }
  return result;
}

function merge(base, preferred, mergeChild = merge) {
  if (base && preferred && typeof base === 'object' && typeof preferred === 'object'
      && !Array.isArray(base) && !Array.isArray(preferred)) {
    const result = { ...base };
    for (const [name, value] of Object.entries(preferred)) {
      const baseValue = Object.hasOwn(base, name) ? base[name] : undefined;
      Object.defineProperty(result, name, { value: mergeChild(baseValue, value), enumerable: true, configurable: true, writable: true });
    }
    return result;
  }
  return preferred;
}

/** Prepare a private, process-local model overlay. The source files are never modified. */
export async function prepareModelOverlay(agentDir, loadProviders, options = {}) {
  if (process.env.PI_N_ISOLATED_PI_MODELS === '1') return undefined;
  const source = options.source || process.env.PI_N_UPSTREAM_PI_MODELS || join(homedir(), '.pi', 'agent', 'models.json');
  const target = join(agentDir, 'models.json');
  let sourceContent, targetContent;
  try { sourceContent = readFileSync(source, 'utf8'); }
  catch (error) {
    // Preserve Pi's normal file-aware error and built-in provider catalog.
    return error.code === 'ENOENT' ? undefined : source;
  }
  try { targetContent = readFileSync(target, 'utf8'); }
  catch (error) { return error.code === 'ENOENT' ? source : target; }
  let sourceReal, targetReal;
  try { sourceReal = realpathSync(source); } catch { return source; }
  try { targetReal = realpathSync(target); } catch { return target; }
  if (samePath(sourceReal, targetReal)) return undefined;

  // Pi loads and validates each file independently. On errors give the
  // runtime the original file so its diagnostics retain the user's path.
  const local = await loadProviders(target);
  if (!local) return target;
  const upstream = Object.keys(local).length ? await loadProviders(source) : undefined;
  // A user may have filled in even a default empty file while Pi was reading.
  // Recheck before choosing the sole layer or backing up a merged pair.
  try { if (readFileSync(target, 'utf8') !== targetContent) return target; } catch { return target; }
  if (!upstream) return source;
  try { if (readFileSync(source, 'utf8') !== sourceContent) return source; } catch { return source; }

  // Keep a one-time copy of the old Windows snapshot before introducing an
  // overlay. Never replace an existing backup or rewrite user configuration.
  const backup = join(agentDir, 'models.json.pi-n-backup');
  try {
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
    chmodSync(backup, 0o600);
  } catch (error) { if (error.code !== 'EEXIST') throw error; }

  return temporaryModelsPath(JSON.stringify({ providers: merge(local, upstream, mergeProvider) }));
}

/** Retarget only Pi's default agent models file, not explicitly supplied files. */
export async function overlayRuntimeOptions(options, agentDir, loadProviders) {
  const defaultPath = join(agentDir, 'models.json');
  if (options.modelsPath === null || (options.modelsPath && !samePath(options.modelsPath, defaultPath))) return options;
  const modelsPath = await prepareModelOverlay(agentDir, loadProviders);
  return modelsPath ? { ...options, modelsPath, modelsStorePath: options.modelsStorePath ?? join(agentDir, 'models-store.json') } : options;
}
