import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(dir, { excludeDirs = new Set(), extensions = null } = {}) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name)) continue;
      results.push(...walkFiles(full, { excludeDirs, extensions }));
    } else if (entry.isFile()) {
      if (!extensions || extensions.some(ext => entry.name.endsWith(ext))) {
        results.push(full);
      }
    }
  }
  return results;
}

function rel(filePath) {
  return relative(root, filePath).replaceAll('\\', '/');
}

test('architecture boundaries keep domain code independent of HTTP, React views and shell source paths', () => {
  const violations = [];
  for (const file of walkFiles(join(root, 'backend/src'), { extensions: ['.rs'] })) {
    const name = rel(file).slice('backend/src/'.length);
    if (!/^(?:(?:runtime|store|engine|model)(?:\.rs|\/)|(?:api_contract|attachment_inputs|session_branch|hook_resources)\.rs$)/.test(name)) continue;
    if (/\b(?:crate|super)::server\b/.test(readFileSync(file, 'utf8'))) violations.push(rel(file));
  }
  for (const file of walkFiles(join(root, 'src/services'), { extensions: ['.ts', '.tsx'] })) {
    const source = readFileSync(file, 'utf8');
    for (const [, specifier] of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g)) {
      if (/^src\/(?:app|components|features|hooks)\//.test(rel(resolve(dirname(file), specifier)))) {
        violations.push(`${rel(file)} -> ${specifier}`);
      }
    }
  }
  for (const file of walkFiles(join(root, 'src-tauri/src'), { extensions: ['.rs'] })) {
    if (/\bpath\s*=\s*"[^"]*backend\/src\//.test(readFileSync(file, 'utf8'))) violations.push(rel(file));
  }
  assert.deepEqual(violations, [], 'See docs/architecture/runtime.md before introducing a reverse dependency');
});

test('upstream Pi SDK/CLI imports stay isolated inside the engine Pi compatibility bindings', () => {
  const piImportPattern = /(?:from\s+['"]|import\s*\(\s*['"]|require\s*\(\s*['"])([^'"]*(?:\/pi\/|@earendil-works\/)[^'"]*)['"]/g;
  const violations = [];

  const engineFiles = walkFiles(join(root, 'engine'), {
    excludeDirs: new Set(['pi-dependencies', 'model-data', 'model-data-local', 'node_modules']),
    extensions: ['.ts', '.mts', '.mjs', '.js'],
  });
  const backendFiles = walkFiles(join(root, 'backend/src'), { extensions: ['.rs'] });
  for (const file of [...engineFiles, ...backendFiles]) {
    const r = rel(file);
    if (r === 'engine/pi-compat.ts' || r === 'engine/pi-provider-compat.ts') continue;
    const text = readFileSync(file, 'utf8');
    // Worker launchers start a Piⁿ entrypoint, which installs the verified
    // resolver before loading Pi. A preload path bypasses that boundary.
    if (/['"`][^'"\n`]*pi\/packages\/[^'"\n`]*\/src\//.test(text)) {
      violations.push(`${r}: worker launcher depends on an upstream Pi source path`);
    }
    if (r.startsWith('engine/contracts/') && /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"]/.test(text)) {
      violations.push(`${r}: shared transcript contracts must be dependency-free`);
    }
    for (const match of text.matchAll(piImportPattern)) {
      violations.push(`${r}: forbidden Pi import "${match[1]}" (route through the appropriate engine Pi compatibility binding)`);
    }
  }

  const srcFiles = walkFiles(join(root, 'src'), {
    excludeDirs: new Set(['node_modules']),
    extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js'],
  });
  for (const file of srcFiles) {
    const r = rel(file);
    const text = readFileSync(file, 'utf8');
    for (const [, specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g)) {
      const target = rel(resolve(dirname(file), specifier));
      if (target.startsWith('engine/') && !target.startsWith('engine/contracts/')) {
        violations.push(`${r}: frontend may only import shared contracts from engine (${specifier})`);
      }
    }
    for (const match of text.matchAll(piImportPattern)) {
      violations.push(`${r}: frontend must not import Pi directly ("${match[1]}")`);
    }
  }

  assert.deepEqual(violations, []);
});

test('engine runtime dependencies have no cycles and the Pi binding cannot load host policy', async () => {
  const ts = await import('typescript');
  const files = walkFiles(join(root, 'engine'), {
    excludeDirs: new Set(['pi-dependencies', 'model-data', 'model-data-local', 'node_modules']),
    extensions: ['.ts', '.mts', '.mjs', '.js'],
  });
  const edges = new Map();
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    const dependencies = [];
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier?.text;
      if (!specifier?.startsWith('.')) continue;
      const clause = statement.importClause ?? statement;
      // Node strips individual type specifiers but still executes import {}.
      if (clause.isTypeOnly) continue;
      dependencies.push(rel(resolve(dirname(file), specifier)));
    }
    edges.set(rel(file), dependencies);
  }

  const done = new Set();
  function visit(file, path = []) {
    if (done.has(file)) return;
    assert.ok(!path.includes(file), [...path, file].join(' -> '));
    for (const next of edges.get(file) ?? []) visit(next, [...path, file]);
    done.add(file);
  }
  for (const file of edges.keys()) visit(file);

  for (const [file, dependencies] of edges) {
    if (dependencies.includes('engine/session-queue.ts')) assert.equal(file, 'engine/host-session.ts');
    if (dependencies.includes('engine/host-session.ts')) assert.equal(file, 'engine/pi-cli-services.ts');
  }

  // Importing the SDK for a standalone extension must not install the CLI,
  // load background jobs, or require the host's message dispatch machinery.
  for (const name of ['engine/pi-compat.ts', 'engine/pi-provider-compat.ts']) {
    const dependencies = edges.get(name).filter(file => file.startsWith('engine/'));
    for (const file of dependencies) {
      assert.match(file, /^engine\/(?:contracts\/|(?:agent-dir|model-config-overlay|model-visibility)\.mjs$|pi-provider-compat\.ts$)/,
        name + ' depends on ' + file);
    }
  }
});

test('local model overrides and credential/secret files are git-ignored and never tracked', () => {
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  for (const required of ['engine/model-data-local/', '.env*', '!.env.example', '*.key', '*.p12', '*.pfx', '.pi-n/']) {
    assert.ok(
      gitignore.split(/\r?\n/).some(line => line.trim() === required),
      `.gitignore must contain "${required}"`,
    );
  }

  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);

  const forbidden = [
    /^engine\/model-data-local\//,
    /(^|\/)\.env(\.local)?$/,
    /(^|\/)auth\.json$/,
    /(^|\/)better-web-search-auth\.json$/,
    /\.(key|p12|pfx|p8)$/,
  ];

  const leaks = tracked.filter(file =>
    !file.endsWith('.env.example') && forbidden.some(pattern => pattern.test(file)),
  );
  assert.deepEqual(leaks, [], `Tracked secret or local override files found: ${leaks.join(', ')}`);
});

test('backend production defaults exclude fixture/acceptance features and gate fixture command injection', () => {
  const cargoToml = readFileSync(join(root, 'backend/Cargo.toml'), 'utf8');
  const featuresSection = cargoToml.match(/\[features\][\s\S]*?(?=\n\[|$)/)?.[0] ?? '';
  assert.match(featuresSection, /^\s*default\s*=\s*\[\s*\]/m,
    'backend/Cargo.toml [features] must keep default = [] (never enable fixture or acceptance by default)');

  const modelRs = readFileSync(join(root, 'backend/src/model.rs'), 'utf8');
  for (const field of ['pub pi_command:', 'pub pi_args:']) {
    const idx = modelRs.indexOf(field);
    assert.notEqual(idx, -1, `Expected ${field} in backend/src/model.rs`);
    const preceding = modelRs.slice(Math.max(0, idx - 120), idx);
    assert.match(preceding, /#\[cfg\(feature\s*=\s*"fixture"\)\]/,
      `${field} in backend/src/model.rs must be gated behind #[cfg(feature = "fixture")]`);
  }
});

test('package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml versions stay synchronized', () => {
  const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const tauriConfVersion = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).version;
  const tauriCargo = readFileSync(join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const tauriCargoVersion = tauriCargo.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];

  assert.ok(pkgVersion, 'package.json version must be non-empty');
  assert.equal(tauriConfVersion, pkgVersion, 'src-tauri/tauri.conf.json version must match package.json');
  assert.equal(tauriCargoVersion, pkgVersion, 'src-tauri/Cargo.toml version must match package.json');
});

test('generated TypeScript API contract exists and CI enforces npm run api:check', () => {
  const generatedPath = join(root, 'src/services/apiContract.generated.ts');
  assert.ok(existsSync(generatedPath), 'src/services/apiContract.generated.ts must exist');
  const generated = readFileSync(generatedPath, 'utf8');
  assert.match(generated, /export_api|generated/i);

  const ciWorkflow = readFileSync(join(root, '.github/workflows/planner-source.yml'), 'utf8');
  assert.match(ciWorkflow, /\bnpm run api:check\b/,
    '.github/workflows/planner-source.yml must run `npm run api:check` to keep Rust and TS wire contracts aligned');
});

test('UI contracts: Sidebar cards/controls and overview chips omit native title tooltips; modals use shared focus and motion', () => {
  const sidebar = readFileSync(join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  // Native HTML elements (<button>, <a>, <div>, <span>, <aside>, <li>) in Sidebar must not carry title= hover bubbles.
  const htmlElementTitleRegex = /<(?:button|a|div|span|aside|li)\b[^>]*\btitle\s*=/g;
  const sidebarMatches = [...sidebar.matchAll(htmlElementTitleRegex)].map(m => m[0].slice(0, 80));
  assert.deepEqual(sidebarMatches, [],
    `Sidebar native elements must not add hover title= tooltips: ${sidebarMatches.join('; ')}`);

  const overview = readFileSync(join(root, 'src/components/views/workbench/ExecutionOverview.tsx'), 'utf8');
  const chipBlock = overview.match(/const renderSummaryNodeChip[\s\S]*?^\s*\};/m)?.[0] ?? '';
  assert.ok(chipBlock.includes('className="node-chip"'), 'Expected renderSummaryNodeChip in ExecutionOverview.tsx');
  assert.doesNotMatch(chipBlock, /\btitle\s*=/,
    'ExecutionOverview node chips must not add hover title= tooltips');

  const componentsJson = JSON.parse(readFileSync(join(root, 'components.json'), 'utf8'));
  assert.equal(componentsJson.aliases?.ui, '@/components/ui');

  const modalDir = join(root, 'src/components/modals');
  for (const file of readdirSync(modalDir).filter(f => f.endsWith('Modal.tsx'))) {
    const content = readFileSync(join(modalDir, file), 'utf8');
    assert.match(content, /\buseDialogFocus\b/, `src/components/modals/${file} must use useDialogFocus`);
  }
  for (const file of ['SettingsModal.tsx', 'EditorModal.tsx', 'SearchModal.tsx', 'ScopedModelsModal.tsx']) {
    const content = readFileSync(join(modalDir, file), 'utf8');
    assert.match(content, /\blargeDialogMotion\b/, `src/components/modals/${file} must use largeDialogMotion`);
    assert.match(content, /\bdialogVeilMotion\b/, `src/components/modals/${file} must use dialogVeilMotion`);
  }
});

test('every local relative markdown link across tracked documentation resolves to an existing path', () => {
  const trackedMd = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(f => f && f !== 'CHANGELOG.md' && !f.startsWith('pi/'));

  const broken = [];
  const linkPattern = /(?:\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|href="([^"]+)")/g;

  for (const file of trackedMd) {
    const fullPath = join(root, file);
    if (!existsSync(fullPath)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    // Strip fenced code blocks so code examples aren't treated as doc links.
    const text = raw.replace(/^```[\s\S]*?^```/gm, '');
    for (const match of text.matchAll(linkPattern)) {
      const target = match[1] || match[2];
      if (!target) continue;
      if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
      const [filePart] = target.split('#');
      if (!filePart) continue;
      const resolved = resolve(dirname(fullPath), decodeURIComponent(filePart));
      if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
        broken.push(`${file} -> ${target}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join('\n')}`);
});

test('Planner feedback-disabled warning suppression stays aligned across Rust RPC and TypeScript extension', () => {
  const rpc = readFileSync(join(root, 'backend/src/server/planner_rpc.rs'), 'utf8');
  const plannerTs = readFileSync(join(root, 'backend/resources/planner.ts'), 'utf8');

  const rpcFilter = rpc.match(/\.mutation_warnings[\s\S]*?\.filter\(([\s\S]*?)\)\s*\.map\(/)?.[1];
  const tsFilter = plannerTs.match(/\.mutationWarnings[\s\S]*?\.filter\(([\s\S]*?)\)\s*\.map\(/)?.[1];

  assert.ok(rpcFilter, 'Expected mutation_warnings filter in backend/src/server/planner_rpc.rs');
  assert.ok(tsFilter, 'Expected mutationWarnings filter in backend/resources/planner.ts');

  const extractCodes = block => [...new Set([...block.matchAll(/\bW\d{3}\b/g)].map(m => m[0]))].sort();
  assert.deepEqual(
    extractCodes(tsFilter),
    extractCodes(rpcFilter),
    'Filtered advisory warning codes must match between backend/src/server/planner_rpc.rs and backend/resources/planner.ts',
  );
});
