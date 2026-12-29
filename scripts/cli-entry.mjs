import { realpathSync } from 'node:fs';

// npm can start Node through a Windows junction: argv retains the alias,
// while ESM loads the resolved file. Let Node identify its own entry point.
export function isCliEntry(meta) {
  if (meta.main !== undefined) return meta.main;
  // Node 24.0 and 24.1 also meet our minimum but lack import.meta.main.
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === meta.filename; }
  catch { return false; } // An eval or stdin invocation need not name a file.
}
