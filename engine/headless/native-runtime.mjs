import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const name = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile();

// Only the source host selects a Cargo target. Resolve relative paths from
// the installation, never the client's cwd. Neither transport supplies paths.
export function compileRuntime(root, env) {
  const installed = join(root, name);
  if (!isFile(join(root, 'backend/Cargo.toml'))) return isFile(installed) ? installed : undefined;

  const target = env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR;
  const triple = env.CARGO_BUILD_TARGET;
  if (!target && !triple && isFile(installed)) return installed;
  if (triple && !/^[\w][\w.-]*$/.test(triple)) throw new Error('Expected a Cargo target triple');
  // An explicit build must not silently use another target's binary.
  const directory = resolve(root, target || 'backend/target', triple || '');
  return ['debug', 'release'].map(profile => join(directory, profile, name)).find(isFile);
}
