// Only Pi's output-file helper and the two bundled Bash log writers import
// this adapter. Keep the host temp directory for shells and all other files.
import { isAbsolute, join as joinPath } from 'node:path';
export * from 'node:path';

/** @type {string | undefined} */
let sessionDirectory;

// A home draft already knows its directory. It may route Bash logs there
// only when the backend admits the Run, just like a prewarmed host.
/** @param {Pick<ReturnType<typeof import('./pi-compat.ts').parsePiArgs>, 'mode' | 'sessionDir' | 'noSession'>} args */
export function bindBashOutputDirectory({ mode, sessionDir, noSession }) {
  sessionDirectory = mode === 'rpc' && !noSession && sessionDir && isAbsolute(sessionDir)
    ? sessionDir : undefined;
}

/** @param {string[]} parts */
export function join(...parts) {
  // Both libraries create these names themselves with exclusive creation.
  // Deletion can reclaim the owning directory without trusting transcript paths.
  if (sessionDirectory && parts.length === 2 && /^pi-bash-[a-f0-9]{16}\.log$/.test(parts[1])) {
    return joinPath(sessionDirectory, parts[1]);
  }
  return joinPath(...parts);
}
