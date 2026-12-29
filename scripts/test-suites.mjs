// Test composition lives here; package.json only exposes stable npm entry points.
// Keep explicit file lists: discovering every test at runtime would also launch
// platform-specific acceptance, browser builds and expensive stress probes.
const files = names => names.map(name => `scripts/${name}`);
const nodeTests = (...names) => ['--test', ...files(names)];
const uiTests = (concurrency, ...args) => ['scripts/run-ui-tests.mjs', `--test-concurrency=${concurrency}`,
  ...args.map(arg => arg.startsWith('--') ? arg : `scripts/${arg}`)];
const sourceTests = (...names) => ['scripts/node-ts.mjs', '--test', ...files(names)];
const tsxTests = (...names) => ['--import', 'tsx', '--test', ...files(names)];
const cargo = (command, ...args) => ['scripts/cargo.mjs', command, '--manifest-path', 'backend/Cargo.toml', ...args];
const desktopCargo = (command, ...args) => ['scripts/cargo.mjs', command, '--manifest-path', 'src-tauri/Cargo.toml', ...args];
// Even with default = [], Cargo fingerprints the default feature separately.
// Reuse the same production CLI across API, prewarm and native acceptance checks.
export const productionBuild = cargo('build', '--bin', 'pi-n');
const verifyPi = ['scripts/pi-baseline.mjs', 'verify'];

// Literal fragments of test titles, including the stable part of each parameterized
// title. test-runner.test.mjs checks them against their source files: node --test
// would otherwise report success when a renamed case no longer matches.
export const browserGate = {
  'graph-planning-fit.test.mjs': ['literal task IDs and colliding Merger cards',
    'prototype-like and Unicode task IDs', 'Merger history stays separate'],
  'frontend-performance-ui.test.mjs': ['output-only updates keep node messages stable', 'a delayed Stop response'],
  'snapshot-polling-ui.test.mjs': ['a stale poll cannot overwrite an action with equal event sequence'],
  'bootstrap-settings-ui.test.mjs': ['Direct failed recovery remains manual', 'Direct recovery waits for pending navigation to select its owner',
    'a confirmed graph ', 'Direct admission confirmed without its projection',
    'a paused node intervention keeps the original pause', 'Graph and Serial replay place the shared response'],
  'planner-recovery-ui.test.mjs': ['planner revision'],
  'node-followups-ui.test.mjs': ['an image edit cannot resume a later pause', 'a delayed receipt follows its Run',
    'late node sends and edits cannot overwrite another workspace'],
  'topology-controls-ui.test.mjs': ['confirming a running task edit', 'opening a task editor pins',
    'server permissions bind topology controls', 'newer polls preserve graph editing'],
  'composer-continuation-ui.test.mjs': ['empty composer continues without submitting a message'],
  'manual-node-ui.test.mjs': ['graph background menu creates nodes with explicit completed-result confirmation'],
  'edit-scroll-position-ui.test.mjs': ['opening a message editor pins', 'scrolling while an edit is pending',
    "scrolling during an edit's image conversion", "scrolling during a new send's image conversion"],
  'conversation-history-scroll-ui.test.mjs': ['delayed prepend and simultaneous append preserve the current visible row',
    'attempt reveal gives control back to the reader'],
  'conversation-planner-turns-ui.test.mjs': ['Planner scrollback reads the retained end',
    'mounted Planner history retires unavailable and removed sources', 'actual App renders an edited Planner',
    'cold Planner recovery starts an image-only replacement'],
  'planner-handoff-ui.test.mjs': ['a delayed follow-up replay keeps mounted history', 'post-task review output'],
  'workspace-ui.test.mjs': ['workspace preview loads once per hover', 'new workspace refreshes Git locally'],
  'background-settings-ui.test.mjs': ['Codex quota refreshes on the active and idle clocks'],
};
const casePattern = titles => titles.map(title =>
  title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const gatePattern = casePattern(Object.values(browserGate).flat());

// Keep process ownership, child services, native handoff and restart paths on
// every desktop push. Full admission coverage runs on Linux and all audits.
export const desktopAdmission = [
  'Prepared Home keeps startup UI', 'Direct fences stale bindings',
  'Direct protects a localhost service', 'Direct history edit preserves the ',
  'LRU cannot publish a late child', 'Direct failed follow-up preserves an earlier ',
  'A Direct child server keeps its state', 'Compile protects a ',
  'Compile source node protects the serving host', 'A stalled resident cancellation',
  'Saved Direct launch after worker failure', 'Only a retired source parent',
  'Compile keeps the sibling launch pinned', 'Native image openings keep their exact input',
  'Direct edit restart after retirement', 'Direct D2 a lost response is recovered',
];

function prewarmSteps(admission) {
  // Native processes compete for disk and startup budgets. Run serially,
  // and scope the filter to first-turn tests, never the other host suites.
  return [
    cargo('test', '--no-default-features', '--lib', 'prewarm', '--', '--include-ignored', '--test-threads=1'),
    productionBuild,
    ['--test', '--test-concurrency=1', ...files([
      'prewarm-http.test.mjs', 'prepared-host.test.mjs', 'probe-prewarm.test.mjs', 'shared-native-runtime.test.mjs',
    ])],
    ['--test', '--test-concurrency=1', ...(admission ? ['--test-name-pattern=' + casePattern(admission)] : []),
      'scripts/first-turn-admission.test.mjs'],
  ];
}

// Each array is passed directly to the current Node executable, without a shell.
// A { suite } entry reuses another suite's steps without duplicating its list.
export const suites = {
  direct: {
    description: 'Direct lifecycle, Compile approval, SQLite faults, real Pi with a loopback model and browser.',
    steps: [
      cargo('test', '--locked', '--no-default-features', '--features', 'fixture', '--lib', '--', 'direct_',
        'server::direct::tests::', 'server::controls::command::tests::direct_tests::', '--test-threads=3'),
      // Only production builds own real parked writers and Home bindings.
      cargo('test', '--locked', '--lib', '--', 'server::controls::command::tests::direct_tests::',
        'planning_preflight', 'direct_preflight', 'explicit_node_model_is_checked', '--test-threads=2'),
      sourceTests('execution-route.test.mjs', 'graph-command-lifecycle.test.ts', 'api-protocol.test.ts', 'run-navigation.test.ts'),
      tsxTests('conversation-edits.test.ts'),
      productionBuild,
      ['--test', '--test-concurrency=1', '--test-name-pattern=Direct D|Direct fences stale|A rejected native opening|A restarted Direct|A settled Direct|Compile admission', 'scripts/first-turn-admission.test.mjs'],
      uiTests(1, 'direct-lifecycle-ui.test.mjs'),
      uiTests(1, '--test-name-pattern=a lost Direct intervention reply|Direct opening edit waits|Direct releases the composer|Direct Stop returns one draft|serial: in-flight recall',
        'node-followups-ui.test.mjs', 'steer-order-ui.test.mjs'),
    ],
  },
  scripts: {
    description: 'Test inventory, repo contracts, setup/dev helpers, build isolation and release packaging (no backend build).',
    steps: [nodeTests('test-runner.test.mjs', 'repo-contracts.test.mjs', 'ensure-deps.test.mjs', 'dev.test.mjs'),
      { suite: 'build-cache' }, { suite: 'release' }],
  },
  frontend: {
    description: 'Frontend state, graph projection and transcript logic; no browser or production build.',
    steps: [
      nodeTests('frontend-boundaries.test.mjs'),
      sourceTests(
        'display-preferences.test.ts', 'app-storage.test.ts', 'landing-draft.test.ts', 'model-thinking-memory.test.ts', 'graph-elements.test.ts',
        'file-changes.test.ts', 'workspace-branch.test.ts', 'planner-user-turns.test.ts', 'planner-graph-edits.test.ts', 'planner-events.test.ts',
        'conversation-branch.test.ts', 'conversation-scroll.test.ts', 'transcript-window.test.ts',
        'tool-output.test.ts', 'planner-branch.test.ts',
        'node-working.test.ts', 'pending-steers.test.ts', 'frontend-i18n.test.ts',
        'workbench-split-ratio.test.ts', 'workspace-conversations.test.ts', 'workspace-store.test.ts', 'run-navigation.test.ts',
        'workspace-path-display.test.ts', 'runtime-completions.test.ts',
        'request-timeout.test.ts', 'extension-settings.test.ts',
        'desktop-api-transport.test.ts', 'api-protocol.test.ts', 'terminal-transport.test.ts',
        'graph-command-lifecycle.test.ts', 'operation-identity.test.ts',
      ),
      tsxTests(
        'model-settings.test.ts', 'transcript-cache.test.ts', 'thinking-transcript.test.ts', 'conversation-edits.test.ts',
        'markdown-code-copy.test.ts', 'markdown-image-stack.test.ts', 'math-markdown.test.ts', 'markdown-safety.test.ts',
        'transcript-coalescing.test.ts', 'transcript-compaction.test.ts', 'transcript-settle.test.ts',
        'attachment-card.test.ts', 'frontend-performance.test.ts', 'execution-time-took.test.ts',
        'session-token-usage.test.ts', 'planner-launch.test.ts', 'updater.test.ts', 'autostart.test.ts', 'external-link.test.ts', 'context-menu-guard.test.ts',
        'file-drop.test.ts', 'completion-notifications.test.ts',
      ),
    ],
  },
  'ui:gate': {
    description: 'PR and main browser checks for delayed actions, edits, approval, history, Git and quotas. Install Chromium with npx playwright install chromium.',
    steps: [uiTests(1, '--classic-scrollbars', `--test-name-pattern=${gatePattern}`,
      ...Object.keys(browserGate))],
  },
  ui: {
    description: 'Mocked-API feature browser flows. Weekly or manually via Browser Audit. Requires Chromium/PI_N_BROWSER_CHANNEL.',
    steps: [uiTests(3,
      'background-settings-ui.test.mjs', 'workspace-ui.test.mjs', 'workspace-search-ui.test.mjs', 'sidebar-copy-prompt-ui.test.mjs',
      'manual-node-ui.test.mjs', 'workspace-changes-ui.test.mjs', 'diff-cache-version-ui.test.mjs', 'bootstrap-settings-ui.test.mjs',
      'transcript-summary-loading-ui.test.mjs', 'transcript-summary-motion-ui.test.mjs',
      'dialog-accessibility.test.mjs', 'steer-order-ui.test.mjs', 'composer-continuation-ui.test.mjs',
      'composer-commands-ui.test.mjs', 'planner-handoff-ui.test.mjs', 'graph-switching.test.mjs',
      'graph-planning-fit.test.mjs', 'responsive-layout.test.mjs', 'workbench-details-ui.test.mjs',
      'frontend-performance-ui.test.mjs', 'desktop-transport-ui.test.mjs', 'workspace-terminal-ui.test.mjs',
      'thinking-summary-expand-ui.test.mjs', 'card-toggle-ui.test.mjs', 'run-notifications-ui.test.mjs',
    )],
  },
  'ui:audit': {
    description: 'Deep transcript and history browser flows. Weekly or manually via Browser Audit. Requires Chromium/PI_N_BROWSER_CHANNEL.',
    steps: [uiTests(3,
      '--classic-scrollbars',
      'frontend-audit.test.mjs', 'markdown-rendering-ui.test.mjs', 'provider-auth-ui.test.mjs',
      'composer-input-ui.test.mjs', 'composer-attachments-ui.test.mjs', 'thinking-stream-ui.test.mjs',
      'transcript-following-ui.test.mjs', 'transcript-scrollbar-gutters-ui.test.mjs', 'snapshot-polling-ui.test.mjs',
      'planner-recovery-ui.test.mjs', 'topology-controls-ui.test.mjs', 'node-followups-ui.test.mjs', 'edit-scroll-position-ui.test.mjs',
      'conversation-history-ui.test.mjs', 'conversation-history-cache-ui.test.mjs', 'conversation-history-scroll-ui.test.mjs',
      'conversation-session-details-ui.test.mjs', 'conversation-planner-turns-ui.test.mjs', 'conversation-navigation-ui.test.mjs',
    )],
  },
  'ui-polish': {
    description: 'Opt-in bilingual home/settings viewport sweep; optional PI_N_UI_SCREENSHOTS output.',
    steps: [nodeTests('ui-polish.test.mjs')],
  },
  bundle: {
    description: 'Temporary production frontend build and deferred-loading browser checks.',
    steps: [nodeTests('frontend-bundle.test.mjs')],
  },
  backend: {
    description: 'Full Rust fixture suite (builds Rust test targets).',
    steps: [['scripts/cargo.mjs', 'test', '--manifest-path', 'crates/host/Cargo.toml', '--lib'],
      cargo('test', '--no-default-features', '--features', 'fixture')],
  },
  'compile-scheduling': {
    description: 'Compile node dispatch, workspace placement, write-back, feedback and retry (Rust fixtures, Git, Node and Python).',
    steps: [cargo('test', '--locked', '--no-default-features', '--features', 'fixture', '--lib', '--',
      'workspace_policy::planner_workspaces::', 'batch_workspace_tests::driver_dag_',
      'environment::tests::dag_', 'publication_driver::tests::dag_merger_',
      'store::checkpoint::tests::',
      'runtime_pipeline_failure_kind', '--test-threads=2')],
  },
  'pi:host': {
    description: 'Check engine types, private Pi access, session lifetimes and edit markers against the pinned SDK.',
    steps: [
      nodeTests('engine-boundaries.test.mjs'),
      sourceTests('execution-retry.test.ts', 'session-startup.test.ts', 'pi-tree-branch.test.ts'),
    ],
  },
  pi: {
    description: 'Pinned Pi verification, setup helpers, transport and SDK compatibility.',
    steps: [
      verifyPi,
      { suite: 'pi:host' },
      nodeTests('adopt-pi.test.mjs', 'pi-baseline.test.mjs', 'agent-dir.test.mjs',
        'model-visibility.test.mjs', 'ensure-deps.test.mjs', 'dev.test.mjs',
        'planning-trajectory.test.mjs', 'pi-process-contract.test.mjs', 'acp.test.mjs', 'a2a.test.mjs', 'radius.test.mjs'),
      sourceTests('pi-compat.test.ts', 'codemode-freeform.test.ts', 'codex-branch-affinity.test.ts', 'provider-usage.test.ts', 'tool-dispatch.test.ts', 'tool-lifecycle.test.ts', 'tool-result-policy.test.ts',
        'global-extensions.test.ts', 'extension-commands.test.ts', 'search-credentials.test.ts', 'continuation-context.test.ts'),
      tsxTests('continuity-boundary.test.ts'),
    ],
  },
  'native:scripts': {
    description: 'Native paths, storage, workspace tools and source Planner binding; Git/Bash and pinned Pi.',
    steps: [nodeTests('workspace-paths.test.mjs', 'native-runtime-storage.test.mjs'),
      sourceTests('workspace-tools.test.ts', 'planner-workspace-runtime.test.ts')],
  },
  native: {
    description: 'Native script suite plus Rust native/runtime-storage/Linux-sandbox tests.',
    steps: [{ suite: 'native:scripts' },
      cargo('test', '--lib', '--', 'native::tests', 'native_runtime_storage::tests', 'linux_sandbox::tests')],
  },
  filesystem: {
    description: 'Focused native ACLs, path identity, links and versioned snapshot integrity; Rust/Git, no browser or model calls.',
    steps: [cargo('test', '--no-default-features', '--features', 'fixture', '--lib', '--',
      'path_identity::tests', 'workspace_symlinks::', 'workspace_metadata::',
      'workspace_view::acl_tests', 'workspace_view::equality::tests',
      'prepared_reuse_rejects_corrupt_view', 'snapshot_does_not_repair',
      '--test-threads=2', '--nocapture')],
  },
  prewarm: {
    description: 'Ignored Rust prewarm tests, headless backend build and HTTP/native acceptance.',
    steps: prewarmSteps(),
  },
  'prewarm:desktop': {
    description: 'Desktop prewarm and native lifecycle checks for pushes and pull requests.',
    steps: prewarmSteps(desktopAdmission),
  },
  'planner-bash': {
    description: 'Cross-platform Planner Bash semantics with the real host shell.',
    steps: [sourceTests('planner-bash.test.ts')],
  },
  'environment:acceptance': {
    description: 'Native environment fixtures, binary build and real-Pi lifecycle acceptance (without repeating backend unit tests).',
    steps: [
      verifyPi,
      nodeTests('environment-native-fixtures.test.mjs'),
      ['scripts/environment-build.mjs'],
      sourceTests('environment-native.test.ts'),
    ],
  },
  environment: {
    description: 'Native environment admission/lifecycle; builds Rust, needs Python/Git/Bash/platform boundary.',
    steps: [
      nodeTests('environment-launch.test.mjs'),
      cargo('test', '--no-default-features', '--features', 'fixture', '--lib', 'environment', '--', '--test-threads=1'),
      cargo('test', '--no-default-features', '--lib', 'process_control::tests::managed_drain', '--', '--nocapture'),
      cargo('test', '--no-default-features', '--lib', 'native_copy::tests', '--', '--test-threads=1', '--nocapture'),
      { suite: 'environment:acceptance' },
    ],
  },
  'environment-chain': {
    description: 'Graph-chain environment discovery with a local model; native environment prerequisites.',
    steps: [verifyPi, ['scripts/environment-build.mjs'], sourceTests('environment-chain.test.ts')],
  },
  'acp-compile': {
    description: 'Headless ACP and A2A Planner streaming, automatic graph execution and review with loopback inference.',
    // test:pi runs before the native binary exists on a clean Linux runner.
    // Exercise the same transport contracts again with a production runtime.
    steps: [
      productionBuild,
      nodeTests('acp-compile.test.mjs'),
      ['--test', '--test-name-pattern=^A2A Compile ', 'scripts/a2a.test.mjs'],
    ],
  },
  'graph-workspace': {
    description: 'Private Graph path acceptance through native launch, source Planner inspection, recovery and background-job hold; scripted loopback responses.',
    // Both files drive heavy native launches with fixed deadlines; serialize them.
    steps: [productionBuild, ['--test', '--test-concurrency=1', ...files(['graph-workspace-acceptance.test.mjs', 'graph-background-acceptance.test.mjs'])]],
  },
  merger: {
    description: 'Production backend build and native Git composition/publication acceptance.',
    steps: [productionBuild, sourceTests('merger-native.test.ts')],
  },
  bindings: {
    description: 'Production HTTP control and edit version checks, project bindings and execution routing. Runs on PRs and main.',
    steps: [productionBuild, ['scripts/check-project-binding.mjs'], sourceTests('execution-route.test.mjs')],
  },
  extensions: {
    description: 'Planner TypeScript checking, production backend build and Pi role/tool contracts.',
    steps: [
      ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck',
        '--moduleResolution', 'bundler', '--module', 'esnext', '--target', 'es2022',
        '--types', 'node', 'backend/resources/planner.ts'],
      productionBuild, ['scripts/node-ts.mjs', 'scripts/check-pi-extension.ts'],
      ['scripts/node-ts.mjs', 'scripts/planner-rpc.test.ts'],
    ],
  },
  hardening: {
    description: 'Production backend build and HTTP/filesystem hardening acceptance.',
    // The 60s case timeout ends before worker shutdown. Bound the file too,
    // without charging a cold Cargo build against the test deadline.
    steps: [productionBuild, ['--test', '--test-timeout=90000', ...files(['platform-hardening.test.mjs'])]],
  },
  'windows-native': {
    description: 'Production backend build and Windows-only native acceptance.',
    // Force exit: a leaked descendant holding a pipe must not hang CI after the test passes.
    steps: [productionBuild, ['scripts/node-ts.mjs', '--test', '--test-force-exit', ...files(['windows-native.test.ts'])]],
  },
  'macos-browser': {
    description: 'Headless backend build and macOS-only acceptance; needs a browser.',
    steps: [productionBuild, nodeTests('macos-browser-acceptance.test.mjs')],
  },
  concurrent: {
    description: 'Fixture backend build and concurrent HTTP runs; /bin/sh, skipped on Windows.',
    steps: [cargo('build', '--no-default-features', '--features', 'fixture', '--bin', 'pi-n'),
      ['scripts/concurrent-runs.test.mjs']],
  },
  'conversation-acceptance': {
    description: 'Opt-in current-format log, restart and browser acceptance.',
    steps: [['--expose-gc', 'scripts/conversation-acceptance.mjs']],
  },
  'build-cache': {
    description: 'Temporary Cargo target ownership and safe cleanup; no Rust compilation.',
    steps: [nodeTests('temporary-target.test.mjs')],
  },
  release: {
    description: 'Release launcher, updater manifest, signing, and workflow contracts; no archive build.',
    steps: [nodeTests('release-perf.test.mjs', 'release-launchers.test.mjs', 'desktop-updater-manifest.test.mjs', 'desktop-signing.test.mjs')],
  },
  desktop: {
    description: 'Tauri v2 desktop shell tests, sidecar lifecycle, signing, and packaging contracts.',
    steps: [
      nodeTests('native-acceptance.test.mjs', 'desktop-packaging.test.mjs', 'windows-upgrade-cleanup.test.mjs', 'desktop-updater-manifest.test.mjs', 'desktop-signing.test.mjs'),
      productionBuild, // The real sidecar test must not silently use a stale or missing binary.
      desktopCargo('test'),
    ],
  },
};

export function suiteSteps(name, catalog = suites, parents = []) {
  if (!Object.hasOwn(catalog, name)) throw new Error(`Unknown test suite: ${name}`);
  if (parents.includes(name)) throw new Error(`Test suite cycle: ${[...parents, name].join(' -> ')}`);
  return catalog[name].steps.flatMap(step => Array.isArray(step)
    ? [[...step]]
    : suiteSteps(step.suite, catalog, [...parents, name]));
}
