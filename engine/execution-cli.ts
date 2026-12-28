// Install Pi^n's process-local policy before upstream constructs a session.
import { verifyHostBinding } from './execution-host.ts';
import { bindBashOutputDirectory } from './bash-output-path.mjs';
import { flushRuntimeCompileCache } from '../scripts/pi-baseline.mjs';
import type { PreparedExtensions } from './global-extensions.ts';
import { applyLaunchBinding, managedLaunch, managedBashOptions } from './launch-binding.mjs';
import { resolveAgentDir } from './agent-dir.mjs';
import { spawn } from 'node:child_process';
import { killProcessTree } from './process-tree.mjs';

process.env.PYTHONDONTWRITEBYTECODE = '1';
let args = process.argv.slice(2);
// A role alone does not grant access to the private mailbox. Standalone
// CLI, extension and peer RPC sessions keep their native transport.
const managed = process.env.PI_N_EXECUTION_CONTRACT !== undefined;
const resultProgram = args[0] === '--pi-n-run-result';
if (managed || resultProgram || args[0] === '--pi-n-home' || args[0] === '--pi-n-prewarm' ||
    process.env.PI_N_NODE_EXECUTION_ID || process.env.PI_N_CONTINUE_INTERRUPTED === 'true') {
  verifyHostBinding(process.env.PI_N_EXECUTION_CONTRACT);
}
// Result programs and accelerator probes need the verified launch environment,
// not Pi's CLI, providers or extension discovery.
if (resultProgram) {
  applyLaunchBinding();
  const launch = managedLaunch();
  if (!launch) throw new Error('Result execution requires a Runtime launch binding');
  const child = spawn(launch.entry, args.slice(1), { cwd: process.cwd(), env: managedBashOptions({ env: process.env }, true).env, stdio: 'inherit', windowsHide: true });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (process.platform === 'win32') killProcessTree(child.pid);
      else { try { child.kill(signal); } catch {} }
    });
  }
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : signal ? 143 : 1)));
  });
  process.exit(code);
}

const [{ parsePiArgs, prepareHostImports }, { preparePiCli, runPiCli }, { executionResourcePlan }] = await Promise.all([
  import('./pi-compat.ts'), import('./pi-cli-services.ts'), import('./global-extensions.ts'),
]);
if (process.env.PI_N_RUNTIME_TRACE === '1') performance.mark('pi-n:loaded');

// Host-only cache priming after the shared runtime has been verified. Import
// ordinary CLI code without resources, factories, sessions or model requests.
if (args.length === 1 && args[0] === '--pi-n-prepare-runtime-cache') {
  await Promise.all([preparePiCli(), prepareHostImports()]);
  flushRuntimeCompileCache();
  process.exit(0);
}
if (args[0] === '--pi-n-acp-worker') {
  const { runAcpWorker } = await import('./headless/worker.ts');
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
// Cold and prepared Home take exactly the same discovery and session path.
if (args[0] === '--pi-n-home') {
  const { runHomeSession } = await import('./command-drafts.ts');
  await runHomeSession(args.slice(1), preparedExtensions);
  process.exit(0);
}
// Pi decides whether this invocation needs a session. Even --help can
// load extensions to obtain their flags, while auth and version need none.
applyLaunchBinding();
// Attempt credentials arrive only after the corresponding turn is admitted.
const betweenAttempts = managed && args[0] === '--pi-n-between-attempts';
const initiallyParked = managed && args[0] === '--pi-n-resident';
if (betweenAttempts || initiallyParked) args = args.slice(1);
// Only a managed Planner receives this private bootstrap frame. The marker
// carries no secrets and is removed before Pi or command extensions see it.
const clientServers = args[0] === '--pi-n-planner-mcp';
if (clientServers) {
  if (!managed || process.env.PI_N_MODE !== 'planner') throw new Error('Expected a managed Planner');
  args.shift();
}
if (process.env.PI_N_MODE) bindBashOutputDirectory(parsePiArgs(args));
const resources = executionResourcePlan(args, resolveAgentDir(), process.env.PI_N_MODE || 'node', preparedExtensions);
let discover = resources;
if (clientServers) {
  const { controlLine } = await import('./prepared-host.ts');
  const { clientMcp } = await import('./headless/client-mcp.ts');
  const line = await controlLine();
  if (!line) process.exit(0);
  const extension = clientMcp(JSON.parse(line));
  discover = async context => {
    const loaded = await resources(context);
    loaded.extensionFactories.push(extension);
    return loaded;
  };
}
preparedExtensions = undefined;
if (betweenAttempts) {
  const { runBetweenAttempts } = await import('./command-drafts.ts');
  await runBetweenAttempts(args);
} else {
  await runPiCli(args, { discover, transport: managed ? 'mailbox' : 'rpc', initiallyParked });
}
