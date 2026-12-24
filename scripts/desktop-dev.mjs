// Desktop development launcher. Keeps existing browser `npm run dev` completely
// intact while running Vite (without opening a browser tab) alongside the Tauri
// v2 shell and debug backend binary.
import { execFileSync, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macosDesktopToolchainEnv } from './cargo.mjs';
import { loadDevEnvironment, prepareDevBackend } from './dev.mjs';
import { ensureDependencies, root } from './ensure-deps.mjs';
import { resolveTauriCliEntry } from './tauri-cli.mjs';

function spawnForwardingSignals(command, args, options) {
  const child = spawn(command, args, options);
  const forward = signal => {
    if (process.platform === 'win32' && child.pid) {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    } else {
      child.kill(signal);
    }
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  child.once('close', () => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  });
  return child;
}

function spawnInherited(command, args, env, cwd = root) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnForwardingSignals(command, args, {
      cwd,
      env,
      stdio: 'inherit',
    });
    child.once('error', rejectPromise);
    child.once('close', (code, signal) => resolvePromise(code ?? (signal === 'SIGINT' ? 130 : 143)));
  });
}

async function runViteForDesktop() {
  const env = {
    ...loadDevEnvironment(root, process.env),
    PI_N_DESKTOP_DEV: '1',
  };
  return spawnInherited(
    process.execPath,
    [join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '1420'],
    env,
  );
}

export async function runDesktopDev(extraArgs, {
  installationRoot = root, env: baseEnv = process.env, ensureReady = ensureDependencies,
} = {}) {
  const env = { ...loadDevEnvironment(installationRoot, baseEnv), PI_N_DESKTOP_DEV: '1' };
  await ensureReady({ installationRoot, env });
  const { binary } = await prepareDevBackend(installationRoot, env,
    (command, args, options) => spawnForwardingSignals(command, args, { cwd: installationRoot, env, ...options }),
    () => console.log('[desktop:dev] Building debug backend binary...'));
  // Tauri changes cwd and may also change its own Cargo target directory.
  // Use the backend artifact explicitly rather than its sidecar search fallback.
  const tauriEnv = macosDesktopToolchainEnv({
    ...env,
    PI_N_BACKEND_BIN: env.PI_N_BACKEND_BIN || binary,
    PI_N_INSTALLATION_ROOT: env.PI_N_INSTALLATION_ROOT || installationRoot,
  });
  if (process.platform === 'darwin' && tauriEnv.SDKROOT && tauriEnv.SDKROOT !== env.SDKROOT) {
    console.log(`[desktop:dev] Using macOS compatibility SDK (${tauriEnv.SDKROOT}).`);
  }
  console.log('[desktop:dev] Starting Tauri v2 desktop shell...');
  const tauriCli = resolveTauriCliEntry(installationRoot);
  return spawnInherited(tauriCli.command, [...tauriCli.prefixArgs, 'dev', ...extraArgs], tauriEnv, installationRoot);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  try {
    const code = args.includes('--vite-only')
      ? await runViteForDesktop()
      : await runDesktopDev(args);
    process.exitCode = code;
  } catch (error) {
    console.error(`[desktop:dev] ${error.message}`);
    process.exitCode = 1;
  }
}
