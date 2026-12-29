// One-use process preparation. Do not construct a Pi session or run extension
// factories until Rust supplies the actual Run's binding.
import { isAbsolute } from 'node:path';
import { verifyHostBinding } from './execution-host.ts';
import { EXECUTION } from './contracts/execution.generated.ts';
import sessionEnvironment from './session-environment.json' with { type: 'json' };
import { applyDisabledProviders, resolveAgentDir } from './agent-dir.mjs';
import { prepareHostExtensions } from './global-extensions.ts';
import { prepareHostImports } from './pi-compat.ts';
import { preparePiCli } from './pi-cli-services.ts';
import { samePath } from './path-identity.mjs';
import { flushRuntimeCompileCache } from '../scripts/pi-baseline.mjs';

const roles = new Set(['planner', 'node']);
// Rust uses the same keys when building cold launches. The task may bind
// its own Run and Planner state, but never an idle command's target.
const parentSessionEnvironment = [...sessionEnvironment.clearOnly, ...sessionEnvironment.task];
const bindingEnvironment = new Set([
  ...sessionEnvironment.task,
  'PI_N_EXECUTION_CONTRACT', 'PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_SOURCE_ALIAS', 'PI_N_SOURCE_CASE_INSENSITIVE',
  'PI_N_WORKSPACE_ROOT', 'PI_N_ORIGINAL_ROOT', 'PI_CODING_AGENT_DIR', 'PI_N_TRUSTED_GIT',
  'PI_N_BASELINE_CONTEXT', 'PI_N_VERIFIED_BASELINE', 'PI_N_UPSTREAM_PI_MODELS', 'PYTHONDONTWRITEBYTECODE',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_RUNTIME_DIR',
]);
const clearedEnvironment = new Set([
  ...parentSessionEnvironment,
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS', 'GIT_CEILING_DIRECTORIES', 'PI_N_SOURCE_CASE_INSENSITIVE',
  'PI_N_BASELINE_CONTEXT', 'PI_N_VERIFIED_BASELINE', 'PI_N_RUNTIME_CACHE_DIR', 'PI_N_EXECUTION_KIND',
]);
const valueArguments = new Set([
  '--mode', '--model', '--thinking', '--session-id', '--session-dir', '--system-prompt',
  '--append-system-prompt', '--extension', '--skill', '--tools', '--exclude-tools',
]);
const switches = new Set([
  '--no-prompt-templates', '--no-themes', '--approve', '--no-approve',
  '--no-extensions', '--no-skills', '--no-tools', '--no-context-files',
]);
// Unlike readline, this consumes exactly one line, even when the next RPC
// command shares the same pipe chunk. Leave all later bytes for Pi's RPC reader.
export function controlLine(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      process.stdin.off('readable', read);
      process.stdin.off('end', end);
      process.stdin.off('error', error);
    };
    const error = (cause: Error) => { cleanup(); reject(cause); };
    const end = () => {
      cleanup();
      if (length) reject(new Error('Incomplete prepared-host command'));
      else resolve(null);
    };
    const read = () => {
      let chunk: Buffer | null;
      while ((chunk = process.stdin.read()) !== null) {
        const newline = chunk.indexOf(10);
        const part = newline < 0 ? chunk : chunk.subarray(0, newline);
        length += part.length;
        if (length > 1024 * 1024) { error(new Error('Prepared-host command exceeded 1 MiB')); return; }
        chunks.push(part);
        if (newline < 0) continue;
        cleanup();
        // Return any pipelined RPC bytes before handing stdin to Pi. Decode
        // only the whole line: a UTF-8 code point can span pipe reads.
        if (newline + 1 < chunk.length) process.stdin.unshift(chunk.subarray(newline + 1));
        resolve(Buffer.concat(chunks, length).toString('utf8'));
        return;
      }
    };
    process.stdin.on('readable', read);
    process.stdin.once('end', end);
    process.stdin.once('error', error);
    if (process.stdin.readableEnded) end(); else read();
  });
}
const respond = (command: any, success: boolean, error?: string) => new Promise<void>((resolve, reject) => {
  process.stdout.write(`${JSON.stringify({ type: 'response', id: command?.id, command: command?.type, success, ...(error ? { error } : {}) })}\n`,
    cause => cause ? reject(cause) : resolve());
});

function validateBinding(value: any, role: string, cwd: string): asserts value is {
  args: string[]; environment: Record<string, string | null>; cwd: string;
} {
  if (value?.type !== 'pi_n_bind' || value.role !== role || typeof value.cwd !== 'string' || !samePath(value.cwd, cwd)) {
    throw new Error('Prepared process role/project mismatch');
  }
  if (!Array.isArray(value.args) || !value.args.every((arg: unknown) => typeof arg === 'string' && !arg.includes('\0'))) {
    throw new Error('Invalid task arguments');
  }
  let rpc = false;
  let session = false;
  for (let index = 0; index < value.args.length; index++) {
    const arg = value.args[index];
    if (valueArguments.has(arg)) {
      const parameter = value.args[++index];
      if (typeof parameter !== 'string') throw new Error(`Missing ${arg} value`);
      if (arg === '--mode') { if (parameter !== 'rpc') throw new Error('Prepared tasks require RPC'); rpc = true; }
      if (arg === '--session-dir') session = !!parameter;
    } else if (!switches.has(arg) && !arg.startsWith('@')) throw new Error(`Unsupported prepared-task argument: ${arg}`);
  }
  if (!rpc || !session) throw new Error('Task requires RPC and its owned session directory');
  if (!value.environment || typeof value.environment !== 'object' || Array.isArray(value.environment)) throw new Error('Invalid task environment');
  for (const [key, entry] of Object.entries(value.environment)) {
    if (clearedEnvironment.has(key) && entry === null) continue;
    if (!bindingEnvironment.has(key) || typeof entry !== 'string' || entry.includes('\0')) throw new Error(`Unsupported task environment: ${key}`);
  }
  verifyHostBinding(value.environment.PI_N_EXECUTION_CONTRACT);
  if (value.environment.PI_N_MODE !== role || value.environment.PI_N_EXECUTION_KIND !== 'source') throw new Error('Task role/source binding required');
  if (role === 'node' && !['serial', 'node'].includes(value.environment.PI_N_AGENT_KIND ?? '')) {
    throw new Error('Node agent identity required');
  }
  if (role !== 'node' && value.environment.PI_N_AGENT_KIND != null) {
    throw new Error('Only Node roles may bind a node agent identity');
  }
  const mcpRoot = value.environment.PI_N_PLANNER_MCP_ROOT;
  if (mcpRoot != null && (role !== 'planner' || !isAbsolute(mcpRoot) || !samePath(mcpRoot, cwd))) {
    throw new Error('Invalid Planner MCP project');
  }
  for (const key of ['PI_N_WORKSPACE_ROOT', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS']) {
    if (!value.environment[key] || !samePath(value.environment[key], cwd)) throw new Error(`Invalid ${key}`);
  }
}

export function applySourceBinding(binding: unknown, role: string, cwd: string): string[] {
  validateBinding(binding, role, cwd);
  for (const [key, entry] of Object.entries(binding.environment)) {
    if (entry === null) delete process.env[key]; else process.env[key] = entry;
  }
  applyDisabledProviders(process.env);
  process.chdir(binding.cwd);
  process.argv = [process.argv[0], process.argv[1], ...binding.args];
  return binding.args;
}

// A Home binds a project and a fresh session, never a Run, an attempt or
// credentials. Do not accept an arbitrary task environment or extension path.
// Rust sends the same argv used by a cold launch, minus its private marker.
function bindHome(binding: any, role: string, cwd: string): string[] {
  if ((role !== 'direct' && role !== 'planner') || binding.role !== role ||
      typeof binding.cwd !== 'string' || !isAbsolute(binding.cwd) ||
      (role === 'planner' && !samePath(binding.cwd, cwd)) ||
      typeof binding.caseInsensitive !== 'boolean' ||
      Object.keys(binding).some(key => !['type', 'id', 'role', 'cwd', 'args', 'caseInsensitive'].includes(key))) {
    throw new Error('Invalid prepared Home owner');
  }
  const args: string[] = binding.args;
  const required = new Set(['--mode', '--session-id', '--session-dir', '--no-session',
    '--no-prompt-templates', '--no-themes', '--offline',
    ...(role === 'planner' ? ['--no-approve', '--no-context-files'] : ['--approve'])]);
  const allowed = new Set([...required, '--model', '--thinking']);
  if (!Array.isArray(args)) throw new Error('Invalid prepared Home arguments');
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!allowed.delete(flag)) throw new Error('Unexpected prepared Home argument');
    required.delete(flag);
    if (!valueArguments.has(flag)) continue;
    const value = args[++i];
    if (typeof value !== 'string' || !value || value.startsWith('-') || value.includes('\0') ||
        (flag === '--session-dir' && !isAbsolute(value)) || (flag === '--mode' && value !== 'rpc')) {
      throw new Error('Invalid prepared Home parameter');
    }
  }
  if (required.size) throw new Error('Incomplete prepared Home binding');
  process.chdir(binding.cwd);
  process.env.PI_N_MODE = role === 'planner' ? 'planner' : 'node';
  process.env.PI_N_SOURCE_CASE_INSENSITIVE = binding.caseInsensitive ? '1' : '0';
  if (role === 'planner') process.env.PI_N_PLANNER_MCP_ROOT = binding.cwd;
  applyDisabledProviders(process.env);
  const home = ['--pi-n-home', ...args];
  process.argv = [process.argv[0], process.argv[1], ...home];
  return home;
}

// Do not inherit an outer Run's identity into a new source process.
function clearRunBinding() {
  for (const key of parentSessionEnvironment) delete process.env[key];
}

export async function bindPreparedHost(role: string) {
  const direct = role === 'direct';
  if (!direct && !roles.has(role)) throw new Error('Unsupported prepared role');
  const cwd = process.cwd();
  clearRunBinding();
  const first = await controlLine();
  if (first === null) return null;
  let prepare = JSON.parse(first);
  if (prepare?.type === EXECUTION.opening.bootstrap) {
    // A verified CLI is already sufficient for ordinary cold Home
    // discovery. Only a full prepare may publish a ready task spare.
    if (prepare.role !== role || (!direct && role !== 'planner') || process.env.PI_N_RUNTIME_CACHE_DIR) {
      await respond(prepare, false, 'Invalid Home bootstrap');
      throw new Error('Invalid Home bootstrap');
    }
    await respond(prepare, true);
    const next = await controlLine();
    if (next === null) return null;
    prepare = JSON.parse(next);
    if (prepare?.type === EXECUTION.opening.bindHome) {
      return acceptBinding(prepare, role, cwd, undefined);
    }
  }
  if (prepare?.type !== 'pi_n_prepare' || prepare?.role !== role) {
    await respond(prepare, false, 'Expected matching pi_n_prepare');
    throw new Error('Invalid preparation handshake');
  }
  const [extensions] = await Promise.all([
    // A private runtime may consume the read-only code seed, but must not
    // populate Jiti caches in its task-local temp directory before binding.
    process.env.PI_N_RUNTIME_CACHE_DIR ? undefined : prepareHostExtensions(resolveAgentDir(), role),
    preparePiCli(),
    prepareHostImports(),
  ]);
  const trace = process.env.PI_N_RUNTIME_TRACE === '1';
  if (trace) performance.mark('pi-n:prepared');
  const flushed = flushRuntimeCompileCache();
  if (trace && flushed) performance.mark('pi-n:flushed');
  await respond(prepare, true);
  const line = await controlLine();
  return line === null ? null : acceptBinding(JSON.parse(line), role, cwd, extensions);
}

async function acceptBinding(binding: any, role: string, cwd: string,
  extensions: Awaited<ReturnType<typeof prepareHostExtensions>>) {
  let args: string[];
  try {
    if (binding?.type === EXECUTION.opening.bindHome) {
      args = bindHome(binding, role, cwd);
    } else if (role === 'direct') {
      // The dedicated Direct spare has never loaded a project. Accept exactly
      // one validated source binding, never a Graph node or private workspace.
      const root = binding?.environment?.PI_N_ORIGINAL_ROOT;
      if (binding?.environment?.PI_N_AGENT_KIND !== 'serial' || typeof root !== 'string' || !isAbsolute(root)
          || typeof binding.cwd !== 'string' || !isAbsolute(binding.cwd)) {
        throw new Error('Direct requires a source project and Serial identity');
      }
      args = applySourceBinding(binding, 'node', root);
    } else {
      args = applySourceBinding(binding, role, cwd);
    }
  } catch (error) { await respond(binding, false, String(error)); throw error; }
  await respond(binding, true);
  // One binding only. No control reader remains; execution-cli now builds the
  // exact Pi session. Home attaches its UI reader before probing get_state.
  return { args, extensions };
}
