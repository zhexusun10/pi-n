import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { watchLibtestProgress } from './cargo.mjs';
import { compileRuntime } from '../engine/headless/native-runtime.mjs';
import { checkInventory, root, runSteps, sanitizedTestEnv } from './test.mjs';
import { browserGate, smokeAdmission, suiteSteps } from './test-suites.mjs';
import { scopeForPaths } from './ci-scope.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-tests-中文 space-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'scripts'));
  // macOS may expose its temporary directory through the /var symlink.
  return realpathSync.native(directory);
}

function inventoryFixture(t) {
  const directory = fixture(t);
  const catalog = { small: { steps: [['--test', 'scripts/one.test.mjs']] } };
  const scripts = { 'test:small': 'node scripts/test.mjs small' };
  const save = () => writeFileSync(join(directory, 'package.json'), JSON.stringify({ scripts }));
  writeFileSync(join(directory, 'scripts/one.test.mjs'), 'throw new Error("must not execute during inventory");');
  save();
  return { directory, catalog, scripts, save, check: () => checkInventory({ directory, catalog }) };
}

const cli = (...args) => spawnSync(process.execPath, [join(root, 'scripts/test.mjs'), ...args], {
  // The entry point must work from outside the repository too.
  cwd: tmpdir(), encoding: 'utf8',
});

test('every script test has an executable suite and every suite has an npm entry point', () => {
  const inventory = checkInventory();
  assert.ok(inventory.suites > 0);
  assert.ok(inventory.tests > 0);
});

test('production acceptance suites share one Cargo build without fixture features', async () => {
  const build = ['scripts/cargo.mjs', 'build', '--manifest-path', 'backend/Cargo.toml', '--bin', 'pi-n'];
  for (const suite of ['hardening', 'extensions', 'bindings', 'prewarm', 'prewarm:smoke', 'merger', 'windows-native',
    'macos-browser', 'graph-workspace', 'acp-compile', 'desktop']) {
    const builds = suiteSteps(suite).filter(([runner, cmd]) => runner === 'scripts/cargo.mjs' && cmd === 'build');
    assert.deepEqual(builds, [build], suite);
  }
  assert.ok(suiteSteps('bindings').some(([entry]) => entry === 'scripts/check-project-binding.mjs'),
    'the bindings gate must exercise the production HTTP decoder');
  const desktop = suiteSteps('desktop');
  assert.deepEqual(desktop.at(-2), build);
  assert.deepEqual(desktop.at(-1), ['scripts/cargo.mjs', 'test', '--manifest-path', 'src-tauri/Cargo.toml']);
  const [native, ...transports] = suiteSteps('acp-compile');
  assert.deepEqual(native, build);
  // Check which native Compile cases the runner actually selects, without
  // duplicating their descriptions or counting transport-only unit tests.
  const ts = (await import('typescript')).default;
  for (const file of ['scripts/acp-compile.test.mjs', 'scripts/a2a.test.mjs']) {
    const args = transports.find(step => step.includes(file));
    assert.ok(args, file);
    const flag = '--test-name-pattern=';
    const pattern = args.find(arg => arg.startsWith(flag))?.slice(flag.length);
    const source = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest);
    const titles = [];
    for (const statement of source.statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
      const { expression, arguments: [title, ...args] } = statement.expression;
      if (ts.isIdentifier(expression) && expression.text === 'test' && ts.isStringLiteralLike(title) &&
          /^(ACP|A2A) Compile /.test(title.text) && args.at(-1)?.getText(source).includes('await fixture()')) {
        titles.push(title.text);
      }
    }
    assert.ok(titles.length, `No native Compile tests found in ${file}`);
    if (pattern) for (const title of titles) assert.match(title, new RegExp(pattern), file);
  }
});

test('CI scopes only known presentation changes and keeps mixed or uncertain diffs native', () => {
  const docs = ['README.md', 'README.zh-CN.md', 'docs/architecture/runtime.md',
    'assets/windows/readme-home.webp', 'assets/readme-radius-zh.webp'];
  assert.equal(scopeForPaths(docs), 'docs');
  const ui = [...docs, 'CHANGELOG.md', 'src/styles/sidebar.css', 'src/App.tsx', 'scripts/bootstrap-settings-ui.test.mjs'];
  assert.equal(scopeForPaths(ui), 'frontend');
  assert.equal(scopeForPaths([]), 'native');
  for (const path of ['pi', 'package-lock.json', 'engine/pi-lock.json', 'backend/src/lib.rs',
    'src/lib/runPhases.generated.ts', 'src/services/apiContract.generated.ts', '.github/workflows/planner-source.yml',
    'scripts/ci-scope.mjs', 'assets/windows/installer.ico']) {
    assert.equal(scopeForPaths([...ui, path]), 'native', path);
  }
});

test('smoke prewarm filters only admission and every selected scenario exists', () => {
  const full = suiteSteps('prewarm');
  const smoke = suiteSteps('prewarm:smoke');
  const admission = 'scripts/first-turn-admission.test.mjs';
  const step = smoke.find(args => args.includes(admission));
  const flag = step.find(arg => arg.startsWith('--test-name-pattern='));
  assert.deepEqual(full.find(args => args.includes(admission)), ['--test', '--test-concurrency=1', admission]);
  assert.deepEqual(smoke.map(args => args.filter(arg => arg !== flag)), full);
  const filter = new RegExp(flag.slice('--test-name-pattern='.length));
  const titles = [...readFileSync(join(root, admission), 'utf8').matchAll(/\bscenario\('([^'\n]+)'/g)]
    .map(match => match[1]);
  for (const selector of smokeAdmission) {
    assert.ok(titles.some(title => title.includes(selector)), `Stale admission selector: ${selector}`);
    assert.match(selector, filter);
  }
  assert.ok(titles.some(title => !filter.test(title)));
});

test('headless Compile uses only the selected source build or the installed runtime', t => {
  const root = fixture(t);
  const binary = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';
  const add = dir => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, binary);
    writeFileSync(path, '');
    return path;
  };
  const stale = add(join(root, 'backend/target/debug'));
  const isolated = add(join(root, 'isolated build/debug'));
  const env = { CARGO_TARGET_DIR: 'isolated build' };
  assert.equal(compileRuntime(root, env), undefined, 'a package without its binary must fail closed');
  const bundled = add(root);
  assert.equal(compileRuntime(root, env), bundled, 'a distribution never uses Cargo output');
  writeFileSync(join(root, 'backend/Cargo.toml'), '');
  rmSync(bundled);
  assert.equal(compileRuntime(root, {}), stale);
  assert.equal(compileRuntime(root, env), isolated);
  assert.equal(compileRuntime(root, { CARGO_TARGET_DIR: join(root, 'missing') }), undefined);
  const triple = add(join(root, 'other', 'target-triple', 'debug'));
  assert.equal(compileRuntime(root, { CARGO_BUILD_TARGET_DIR: 'other', CARGO_BUILD_TARGET: 'target-triple' }), triple);
  assert.throws(() => compileRuntime(root, { CARGO_BUILD_TARGET: '../project' }), /target triple/);
});

test('libtest progress survives a slow build and a suite longer than ten minutes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdout = new PassThrough();
  const stalls = [];
  const minute = 60_000;
  watchLibtestProgress(stdout, 5 * minute, info => stalls.push(info));
  stdout.write('   Compiling pi-n\r\n');
  t.mock.timers.tick(7 * minute);
  stdout.write('running 3 tests\r\n');
  for (const result of ['\x1b[32mok\x1b[0m', 'ignored, fixture unavailable', 'ok']) {
    t.mock.timers.tick(4 * minute);
    stdout.write('test runtime::case ... ');
    stdout.write(result + '\r\n');
  }
  t.mock.timers.tick(6 * minute);
  assert.deepEqual(stalls, []);
  stdout.end();
});

test('libtest progress catches a stall before the first case finishes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdout = new PassThrough();
  const stalls = [];
  watchLibtestProgress(stdout, 300_000, info => stalls.push(info));
  stdout.write('running 1 test\r\n');
  t.mock.timers.tick(300_000);
  assert.deepEqual(stalls, [{ completed: 0, total: 1, last: undefined }]);
  stdout.end();
});

test('libtest progress reports a stalled run despite warnings and partial lines', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdout = new PassThrough();
  const stalls = [];
  watchLibtestProgress(stdout, 300_000, info => stalls.push(info));
  stdout.write('running 3 tests\ntest a ... ok\n');
  t.mock.timers.tick(240_000);
  stdout.write('test b ... FAILED\n');
  t.mock.timers.tick(240_000);
  stdout.write('test c has been running for over 60 seconds\ntest c ... ');
  t.mock.timers.tick(59_999);
  assert.deepEqual(stalls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(stalls, [{ completed: 2, total: 3, last: 'b' }]);
  stdout.end();
});

test('libtest progress preserves Cargo output and failure status without leaking the setting', t => {
  const cwd = fixture(t);
  // Stand in for `cargo test` with `node test`.
  writeFileSync(join(cwd, 'test'), `
    console.log('running 1 test');
    console.log('test regression ... FAILED');
    console.error('assertion failed');
    process.exitCode = process.env.PI_N_TEST_LIBTEST_IDLE_MINUTES ? 2 : 101;
  `);
  const env = sanitizedTestEnv({ ...process.env, CARGO: process.execPath, PI_N_TEST_LIBTEST_IDLE_MINUTES: '5' });
  assert.equal(env.PI_N_TEST_LIBTEST_IDLE_MINUTES, '5');
  const result = spawnSync(process.execPath, [join(root, 'scripts/cargo.mjs'), 'test'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 101, result.stderr);
  assert.match(result.stdout, /test regression \.\.\. FAILED/);
  assert.match(result.stderr, /assertion failed/);
});

test('suite expansion preserves step order and does not mutate shared commands', () => {
  const catalog = {
    small: { steps: [['--test', 'small.test.mjs']] },
    broad: { steps: [['build.mjs'], { suite: 'small' }, ['accept.mjs']] },
  };
  const steps = suiteSteps('broad', catalog);
  assert.deepEqual(steps, [['build.mjs'], ['--test', 'small.test.mjs'], ['accept.mjs']]);
  steps[1].push('extra');
  assert.deepEqual(suiteSteps('small', catalog), [['--test', 'small.test.mjs']]);
  assert.throws(() => suiteSteps('missing', catalog), /Unknown test suite/);
  assert.throws(() => suiteSteps('toString', catalog), /Unknown test suite/);
  catalog.small.steps = [{ suite: 'broad' }];
  assert.throws(() => suiteSteps('broad', catalog), /cycle: broad -> small -> broad/);
});

test('inventory is read-only and detects unregistered tests, including nested files', t => {
  const f = inventoryFixture(t);
  assert.deepEqual(f.check(), { suites: 1, tests: 1 });
  mkdirSync(join(f.directory, 'scripts/nested'));
  writeFileSync(join(f.directory, 'scripts/nested/two.test.ts'), '');
  assert.throws(f.check, /Tests without a suite:\nscripts\/nested\/two.test.ts/);
  f.catalog.small.steps[0].push('scripts/nested/two.test.ts');
  assert.deepEqual(f.check(), { suites: 1, tests: 2 });
});

test('inventory catches JS and TS variants and refuses implicit Node test discovery', t => {
  const f = inventoryFixture(t);
  for (const name of ['two.test.js', 'three.test.cjs', 'four.spec.mts', 'five.test.tsx']) {
    const path = `scripts/${name}`;
    writeFileSync(join(f.directory, path), 'throw new Error("inventory must not load test code")');
    assert.throws(f.check, /Tests without a suite/);
    f.catalog.small.steps[0].push(path);
  }
  assert.deepEqual(f.check(), { suites: 1, tests: 5 });
  for (const args of [['--test'], ['--import', 'tsx', '--test'], ['scripts/node-ts.mjs', '--test'],
    ['scripts/run-ui-tests.mjs', '--test-concurrency=3']]) {
    f.catalog.small.steps.push(args);
    assert.throws(f.check, /No explicit test files in test:small/);
    f.catalog.small.steps.pop();
  }
});

test('inventory rejects missing files, duplicate execution and broken npm wiring', t => {
  const f = inventoryFixture(t);
  f.catalog.small.steps.push(['scripts/missing.mjs']);
  assert.throws(f.check, /Missing script/);
  f.catalog.small.steps.pop();
  f.catalog.small.steps.push(['--test', 'scripts/one.test.mjs']);
  assert.throws(f.check, /Duplicate test/);
  f.catalog.small.steps.pop();
  f.scripts['test:small'] = 'node scripts/test.mjs typo';
  f.save();
  assert.throws(f.check, /stale npm entry point/);
  f.scripts['test:small'] = 'node scripts/test.mjs small';
  f.scripts['test:typo'] = 'node scripts/test.mjs typo';
  f.save();
  assert.throws(f.check, /Unknown suite in test:typo/);
});

test('inventory rejects empty suites and invalid argument arrays', t => {
  const f = inventoryFixture(t);
  f.catalog.small.steps = [];
  assert.throws(f.check, /Empty test suite/);
  for (const args of [[], [''], [42]]) {
    f.catalog.small.steps = [args];
    assert.throws(f.check, /Invalid command/);
  }
});

test('CLI lists suites and expanded build prerequisites without executing them', () => {
  const list = cli('--list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /test:frontend/);
  assert.match(list.stdout, /test:environment/);
  const preview = cli('native', '--list');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /workspace-paths.test.mjs/);
  assert.match(preview.stdout, /planner-workspace-runtime.test.ts/);
  assert.match(preview.stdout, /scripts\/cargo.mjs test/);
  assert.doesNotMatch(preview.stdout, /prewarm/);
  const inventory = cli('--check');
  assert.equal(inventory.status, 0, inventory.stderr);
  assert.match(inventory.stdout, /Test inventory OK/);
});

test('CLI never defaults to all tests or silently ignores unsupported arguments', () => {
  for (const args of [[], ['missing'], ['--unknown'], ['frontend', '--unknown'],
    ['frontend', '--list', 'extra'], ['--list', 'frontend']]) {
    const result = cli(...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage:|Unknown test suite/);
  }
  assert.equal(cli('--help').status, 0);
});

test('steps preserve arguments/environment/cwd and stop at the first failure', t => {
  const cwd = fixture(t);
  const evidence = join(cwd, 'result.json');
  const sentinel = join(cwd, 'must-not-run');
  const argument = 'spaces 中文 & $HOME "quotes"';
  const code = runSteps([
    ['-e', 'require("node:fs").writeFileSync(process.argv[1],JSON.stringify({cwd:process.cwd(),arg:process.argv[2],target:process.env.CARGO_TARGET_DIR})); process.exit(7)', evidence, argument],
    ['-e', 'require("node:fs").writeFileSync(process.argv[1],"unexpected")', sentinel],
  ], { cwd, env: { ...process.env, CARGO_TARGET_DIR: 'caller-owned target' }, log() {} });
  assert.equal(code, 7);
  assert.deepEqual(JSON.parse(readFileSync(evidence, 'utf8')), { cwd, arg: argument, target: 'caller-owned target' });
  assert.equal(existsSync(sentinel), false);
});

test('the TypeScript runner needs Pi sources only for Pi imports', t => {
  const cwd = fixture(t);
  // The local resolver imports the installed output binding, even without
  // a Pi checkout. Exercise its real dependency graph in the isolated tree.
  mkdirSync(join(cwd, 'engine'));
  copyFileSync(join(root, 'engine/pi-lock.json'), join(cwd, 'engine/pi-lock.json'));
  for (const file of ['node-ts.mjs', 'ts-resolver-enhanced.ts', 'pi-baseline.mjs',
    'cargo.mjs', 'pi-dependencies.mjs', 'model-data-manifest.mjs']) {
    copyFileSync(join(root, 'scripts', file), join(cwd, 'scripts', file));
  }
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(cwd, 'local.ts'), 'export const value: number = 42;');
  const run = source => {
    writeFileSync(join(cwd, 'entry.ts'), source);
    return spawnSync(process.execPath, ['scripts/node-ts.mjs', 'entry.ts'], { cwd, encoding: 'utf8' });
  };
  const local = run('import { value } from "./local"; console.log(value);');
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stdout.trim(), '42');

  const piImport = 'import { value } from "@earendil-works/mock"; console.log(value);';
  assert.notEqual(run(piImport).status, 0);
  mkdirSync(join(cwd, 'pi'));
  writeFileSync(join(cwd, 'pi', 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@earendil-works/mock': ['./mock.ts'] } } }));
  writeFileSync(join(cwd, 'pi', 'mock.ts'), 'export const value: number = 7;');
  const resolved = run(piImport);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(resolved.stdout.trim(), '7');
});

test('steps use the current Node without a shell and preserve spawn/signal failures', () => {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0 };
  };
  assert.equal(runSteps([['one.mjs'], ['two.mjs']], { spawn, log() {} }), 0);
  assert.deepEqual(calls.map(call => call.args), [['one.mjs'], ['two.mjs']]);
  for (const call of calls) {
    assert.equal(call.command, process.execPath);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.cwd, root);
    assert.equal(call.options.env, process.env);
  }
  const errors = [];
  assert.equal(runSteps([['missing']], {
    spawn: () => ({ error: new Error('spawn failed') }), log() {}, error: message => errors.push(message),
  }), 1);
  assert.deepEqual(errors, ['spawn failed']);
  assert.equal(runSteps([['interrupted']], {
    spawn: () => ({ status: null, signal: 'SIGTERM' }), log() {},
  }), 143);
  assert.equal(runSteps([['unknown exit']], {
    spawn: () => ({ status: null }), log() {},
  }), 1);
});

test('PR browser filters select existing titles from the full UI suites', async () => {
  const ts = (await import('typescript')).default;
  const [step] = suiteSteps('ui:gate');
  const flag = '--test-name-pattern=';
  const pattern = step.find(arg => arg.startsWith(flag))?.slice(flag.length);
  assert.ok(pattern, 'the PR gate must select individual cases');
  const filter = new RegExp(pattern);
  assert.doesNotMatch('', filter, 'an empty alternative selects every browser case');
  const weekly = new Set([...suiteSteps('ui'), ...suiteSteps('ui:audit')].flat());
  // Inspect titles without importing any browser fixtures. A literal can
  // belong to a plain, interpolated or conditional parameterized test name.
  function fragments(expr) {
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isTemplateExpression(expr)) return [expr.head.text, ...expr.templateSpans.map(span => span.literal.text)];
    if (ts.isConditionalExpression(expr)) return [...fragments(expr.whenTrue), ...fragments(expr.whenFalse)];
    return [];
  }
  for (const [file, selectors] of Object.entries(browserGate)) {
    const path = `scripts/${file}`;
    assert.ok(step.includes(path) && weekly.has(path), path);
    const source = ts.createSourceFile(file, readFileSync(join(root, path), 'utf8'), ts.ScriptTarget.Latest);
    const titles = [];
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
          node.expression.text === 'test' && node.arguments.length) {
        titles.push(...fragments(node.arguments[0]));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const selector of selectors) {
      assert.ok(selector && titles.some(title => title.includes(selector)), `Stale browser gate in ${file}: ${selector}`);
      assert.match(selector, filter, file);
    }
  }
});

test('frontend UI suites share a single Playwright browser server and never launch per test', () => {
  for (const name of ['ui', 'ui:audit', 'ui:gate']) {
    for (const step of suiteSteps(name)) {
      assert.equal(step[0], 'scripts/run-ui-tests.mjs', `${name} must use scripts/run-ui-tests.mjs`);
    }
  }
  const uiFiles = [...new Set([
    ...['ui', 'ui:audit', 'ui-polish', 'bundle'].flatMap(name =>
      suiteSteps(name).flatMap(step => step.filter(arg => arg.startsWith('scripts/') && arg.endsWith('.test.mjs'))),
    ),
    ...readdirSync(join(root, 'scripts'))
      .filter(name => name.endsWith('-ui.test.mjs'))
      .map(name => `scripts/${name}`),
  ])];
  assert.ok(uiFiles.length > 0);
  for (const file of uiFiles) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /\bchromium\.launch\s*\(/,
      `${file} must use connectOrLaunchBrowser from ./fixtures/ui-browser.mjs instead of chromium.launch`);
    const defaultConnects = [...source.matchAll(/\bconnectOrLaunchBrowser\s*\(\s*\)/g)];
    assert.ok(defaultConnects.length <= 1,
      `${file} must connect/launch the default browser at most once (found ${defaultConnects.length})`);
  }
});

test('run-ui-tests forwards SIGTERM cleanly and waits for child cleanup', {
  skip: process.platform === 'win32' && 'Windows kill terminates the runner without delivering SIGTERM',
}, async t => {
  const dir = fixture(t);
  const readyFile = join(dir, 'ready.txt');
  const cleanedFile = join(dir, 'cleaned.txt');
  const fakeTest = join(dir, 'fake-ui.test.mjs');
  // Let node --test supervise a plain worker. A nested node:test reporter
  // can still be writing to the supervisor when SIGTERM closes its pipe;
  // EPIPE would kill the fixture before its cleanup handler can run.
  writeFileSync(fakeTest, `
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {
  // Keep the worker alive past the node --test supervisor's exit.
  setTimeout(() => {
    writeFileSync(${JSON.stringify(cleanedFile)}, 'ok');
    process.exit(0);
  }, 200);
});
setTimeout(() => process.exit(1), 15000);
writeFileSync(${JSON.stringify(readyFile)}, 'ready');
`);
  const env = { ...process.env, PI_N_TEST_BROWSER_WS_ENDPOINT: 'ws://127.0.0.1:1/unused' };
  delete env.NODE_TEST_CONTEXT;
  // Reproduce the transient macOS group-probe error on any POSIX runner.
  // Only preload in the supervisor; neither the worker nor real signals are mocked.
  const preload = join(dir, 'probe.mjs');
  writeFileSync(preload, `
const kill = process.kill;
process.kill = function (pid, signal) {
  if (pid < 0 && signal === 0) {
    process.kill = kill;
    throw Object.assign(new Error('group still exiting'), { code: 'EPERM' });
  }
  return kill.call(this, pid, signal);
};
`);
  const runner = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(root, 'scripts/run-ui-tests.mjs'), fakeTest], {
    env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  runner.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const deadline = Date.now() + 10000;
  while (!existsSync(readyFile) && Date.now() < deadline) {
    assert.equal(runner.exitCode, null, stderr || 'runner exited before test started');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(existsSync(readyFile), 'fake UI test never started');
  // A worker can inherit stderr. Check the supervisor's exit, not the last pipe closing.
  const exited = once(runner, 'exit');
  runner.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 143, stderr);
  assert.equal(readFileSync(cleanedFile, 'utf8'), 'ok');
});
