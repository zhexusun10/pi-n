#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { suites, suiteSteps } from './test-suites.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const isTestFile = path => scriptFile.test(path) && /\.(?:test|spec)\.[^.]+$/.test(path);
const commandText = args => `node ${args.map(arg => /[\s"']/u.test(arg) ? JSON.stringify(arg) : arg).join(' ')}`;

function checkedSteps(name, catalog = suites) {
  const steps = suiteSteps(name, catalog);
  if (!steps.length) throw new Error(`Empty test suite: ${name}`);
  for (const args of steps) {
    if (!args.length || args.some(arg => typeof arg !== 'string' || !arg)) {
      throw new Error(`Invalid command in test:${name}`);
    }
    // An empty Node file list enables discovery across the whole checkout.
    const nodeTest = args[0] === 'scripts/run-ui-tests.mjs' ||
      (args[0] !== 'scripts/cargo.mjs' && args.includes('--test'));
    if (nodeTest && !args.some(arg => arg.startsWith('scripts/') && isTestFile(arg))) {
      throw new Error(`No explicit test files in test:${name}`);
    }
  }
  return steps;
}

// Validate wiring, not test outcomes. Never import tests or launch prerequisites.
export function checkInventory({ directory = root, catalog = suites } = {}) {
  const scripts = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).scripts;
  const registered = new Set();
  for (const name of Object.keys(catalog)) {
    if (scripts[`test:${name}`] !== `node scripts/test.mjs ${name}`) {
      throw new Error(`Missing or stale npm entry point: test:${name}`);
    }
    const seen = new Set();
    for (const args of checkedSteps(name, catalog)) {
      for (const path of args.filter(arg => arg.startsWith('scripts/') && scriptFile.test(arg))) {
        if (!existsSync(join(directory, path))) throw new Error(`Missing script in test:${name}: ${path}`);
        if (!isTestFile(path)) continue;
        if (seen.has(path)) throw new Error(`Duplicate test in test:${name}: ${path}`);
        seen.add(path);
        registered.add(path);
      }
    }
  }
  for (const [name, command] of Object.entries(scripts)) {
    const match = /^node scripts\/test\.mjs ([\w:-]+)$/.exec(command);
    if (match && !match[1].startsWith('--') && !Object.hasOwn(catalog, match[1])) {
      throw new Error(`Unknown suite in ${name}: ${match[1]}`);
    }
  }
  const discovered = readdirSync(join(directory, 'scripts'), { recursive: true })
    .map(path => `scripts/${path.replaceAll('\\', '/')}`).filter(isTestFile);
  const missing = discovered.filter(path => !registered.has(path));
  if (missing.length) throw new Error(`Tests without a suite:\n${missing.join('\n')}`);
  return { suites: Object.keys(catalog).length, tests: registered.size };
}

const PRESERVED_TEST_PI_N_KEYS = new Set([
  'PI_N_BROWSER_CHANNEL',
  'PI_N_TEST_BROWSER_WS_ENDPOINT',
  'PI_N_TEST_LIBTEST_IDLE_MINUTES',
  'PI_N_UI_SCREENSHOTS',
  'PI_N_ENV_SEAL_PROBE_REPORT',
]);

export function sanitizedTestEnv(source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith('PI_N_') &&
      !PRESERVED_TEST_PI_N_KEYS.has(upper) &&
      !upper.startsWith('PI_N_ENV_PROBE_') &&
      !upper.startsWith('PI_N_ENV_TEST_')
    ) {
      delete env[key];
    } else if (/^PI_(?:SESSION_ID|SESSION_FILE|CODING_AGENT_DIR|CODING_AGENT|MODEL|PROVIDER|REASONING_LEVEL|THINKING)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

export function runSteps(steps, { cwd = root, env = process.env, spawn = spawnSync,
  log = console.log, error = console.error } = {}) {
  for (const args of steps) {
    log(`\n> ${commandText(args)}`);
    const result = spawn(process.execPath, args, { cwd, env, stdio: 'inherit', shell: false });
    if (result.error) {
      error(result.error.message);
      return 1;
    }
    if (result.signal) return 128 + (constants.signals[result.signal] ?? 1);
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

function main(args) {
  if (args.length === 1 && args[0] === '--check') {
    const inventory = checkInventory();
    console.log(`Test inventory OK: ${inventory.tests} files in ${inventory.suites} suites.`);
    return 0;
  }
  if (args.length === 1 && args[0] === '--list') {
    for (const [name, suite] of Object.entries(suites)) console.log(`test:${name}\t${suite.description}`);
    return 0;
  }
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/test.mjs <suite> [--list] | --list | --check');
    console.log('Use --list to inspect commands without building or running tests. No default/all suite.');
    return 0;
  }
  const [name, option, ...extra] = args;
  if (!name || name.startsWith('-') || (option && option !== '--list') || extra.length) {
    console.error('Usage: node scripts/test.mjs <suite> [--list] | --list | --check');
    console.error('For a single case, invoke its test file directly or use --list to preview a suite.');
    return 2;
  }
  if (!Object.hasOwn(suites, name)) {
    console.error(`Unknown test suite: ${name}. Use --list to see available suites.`);
    return 2;
  }
  const steps = checkedSteps(name);
  if (option === '--list') {
    for (const step of steps) console.log(commandText(step));
    return 0;
  }
  return runSteps(steps, { env: sanitizedTestEnv(process.env) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
