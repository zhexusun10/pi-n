// Install Pi^n's process-local policy before upstream constructs a session.
import { bindBashOutputDirectory } from './bash-output-path.mjs';
import { parsePiArgs, prepareHostImports, exportPiSessionBranch } from './pi-compat.ts';
import { preparePiCli, runPiCli } from './pi-cli-services.ts';
import { flushRuntimeCompileCache } from '../scripts/pi-baseline.mjs';
import { executionResourcePlan, type PreparedExtensions } from './global-extensions.ts';
import { applyLaunchBinding, managedLaunch, managedBashOptions } from './launch-binding.mjs';
import { resolveAgentDir } from './agent-dir.mjs';
import { execFileSync, spawn } from 'node:child_process';

process.env.PYTHONDONTWRITEBYTECODE = '1';
let args = process.argv.slice(2);
if (args[0] === '--pi-n-export-session') {
  if (args.length !== 4) throw new Error('Invalid Pi session export arguments');
  const jsonl = exportPiSessionBranch(args[1], args[2], args[3]);
  await new Promise<void>((resolve, reject) => process.stdout.write(jsonl, error => error ? reject(error) : resolve()));
  process.exit(0);
}
// Host-only cache priming after the shared runtime has been verified. Import
// ordinary CLI code without resources, factories, sessions or model requests.
if (args.length === 1 && args[0] === '--pi-n-prepare-runtime-cache') {
  await Promise.all([preparePiCli(), prepareHostImports()]);
  flushRuntimeCompileCache();
  process.exit(0);
}
if (args[0] === '--pi-n-home') {
  const { runHomeSession } = await import('./command-drafts.ts');
  await runHomeSession(args.slice(1));
  process.exit(0);
}
if (args[0] === '--pi-n-acp-worker') {
  const { runAcpWorker } = await import('./acp/worker.ts');
  await runAcpWorker(args.slice(1));
  process.exit(0);
}
let preparedExtensions: PreparedExtensions;
if (args[0] === '--pi-n-prewarm') {
  if (args.length !== 2) throw new Error('Invalid prepared-host arguments');
  const { bindPreparedHost } = await import('./prepared-host.ts');
  const binding = await bindPreparedHost(args[1]);
  if (binding === null) process.exit(0);
  args = binding.args;
  preparedExtensions = binding.extensions;
}
if (args[0] === '--pi-n-run-result') {
  applyLaunchBinding();
  const launch = managedLaunch();
  if (!launch) throw new Error('Result execution requires a Runtime launch binding');
  const child = spawn(launch.entry, args.slice(1), { cwd: process.cwd(), env: managedBashOptions({ env: process.env }, true).env, stdio: 'inherit', windowsHide: true });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (process.platform === 'win32' && child.pid) {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else {
        try { child.kill(signal); } catch {}
      }
    });
  }
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : signal ? 143 : 1)));
  });
  process.exit(code);
}
// Pi decides whether this invocation needs a session. Even --help can
// load extensions to obtain their flags, while auth and version need none.
applyLaunchBinding();
if (process.env.PI_N_MODE) bindBashOutputDirectory(parsePiArgs(args));
const discover = executionResourcePlan(args, resolveAgentDir(), process.env.PI_N_MODE || 'node', preparedExtensions);
preparedExtensions = undefined;
await runPiCli(args, { discover, mailbox: !!process.env.PI_N_MODE });
