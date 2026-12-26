// Pi's native output-file helper resolves node:path here. Host jobs use the directory directly.
// Route only Bash and Code Mode text logs, never images or other files.
import { tmpdir } from 'node:os';
import { isAbsolute, join as joinPath } from 'node:path';
export * from 'node:path';

/** @type {string | undefined} */
let sessionDirectory;

// A home draft already knows its directory. It may route tool logs there
// only when the backend admits the Run, just like a prewarmed host.
/** @param {Pick<ReturnType<typeof import('./pi-compat.ts').parsePiArgs>, 'mode' | 'sessionDir' | 'noSession'>} args */
export function bindBashOutputDirectory({ mode, sessionDir, noSession }) {
  sessionDirectory = mode === 'rpc' && !noSession && sessionDir && isAbsolute(sessionDir)
    ? sessionDir : undefined;
}

export function jobLogDirectory() {
  return sessionDirectory ?? tmpdir();
}

/** @param {string[]} parts */
export function join(...parts) {
  // Pi creates these names itself with exclusive creation.
  // Deletion can reclaim the owning directory without trusting transcript paths.
  if (sessionDirectory && parts.length === 2) {
    const name = parts[1];
    if (/^pi-(?:bash|codemode)-[a-f0-9]{16}\.log$/.test(name)) return joinPath(sessionDirectory, name);
    // Pi writes truncated script text as .txt and images under the same prefix.
    if (/^pi-codemode-[a-f0-9]{16}\.txt$/.test(name)) return joinPath(sessionDirectory, name.slice(0, -4) + '.log');
  }
  return joinPath(...parts);
}
