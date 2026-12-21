import assert from 'node:assert/strict';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const local = file => relative(root, file.fileName).replaceAll('\\', '/');
const report = diagnostics => {
  if (diagnostics.length) assert.fail(ts.formatDiagnostics(diagnostics, {
    getNewLine: () => '\n', getCurrentDirectory: () => root, getCanonicalFileName: name => name,
  }));
};

// Reuse the same compiler program for ordinary type checking and the Pi
// access check. The engine project inherits Pi's package resolution.
const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.engine.json'), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => report([error]),
});
report(config.errors);
const program = ts.createProgram(config.fileNames, config.options);

test('the engine type-checks against the pinned Pi sources', () => {
  report(ts.getPreEmitDiagnostics(program));
});

// TypeScript accepts session['privateMethod'] even under strict mode. Use
// the declaring class, including when the receiver or key is an alias.
// The reasons for these exceptions live in docs/architecture/runtime.md.
const reviewed = {
  Agent: ['createLoopConfig'],
  AgentSession: ['_preparePromptAndToolLoadout', '_emit', '_startRun', '_queueSteer', '_queueFollowUp',
    '_steeringMessages', '_followUpMessages', '_emitQueueUpdate'],
  DefaultPackageManager: ['getLegacyGlobalNpmInstallPath'],
  SessionManager: ['_setSessionFile', '_loadEntries', '_rewriteFile', 'customSessionDir', 'sessionDir', 'sessionFile', 'persist'],
};

test('private Pi members stay inside the reviewed compatibility operations', () => {
  const checker = program.getTypeChecker();
  const violations = [];
  const unused = new Set(Object.entries(reviewed).flatMap(([owner, keys]) => keys.map(key => `${owner}.${key}`)));
  for (const file of program.getSourceFiles()) {
    const path = local(file);
    if (!path.startsWith('engine/')) continue;
    function check(node, receiver, key, unchecked = false) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
      for (const item of type.isUnion() ? type.types : [type]) {
        const symbol = item.getProperty(key);
        for (const decl of symbol?.declarations ?? []) {
          if (!(ts.getCombinedModifierFlags(decl) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) continue;
          if (!local(decl.getSourceFile()).startsWith('pi/packages/')) continue;
          const owner = decl.parent.name?.text;
          if (!unchecked && path === 'engine/pi-compat.ts' && reviewed[owner]?.includes(key)) {
            unused.delete(`${owner}.${key}`);
            continue;
          }
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          violations.push(`${path}:${line + 1} ${owner}.${key}` + (unchecked ? ' (unchecked write)' : ''));
        }
      }
    }
    function visit(node) {
      if (ts.isElementAccessExpression(node) || ts.isIndexedAccessTypeNode(node)) {
        const index = checker.getTypeAtLocation(node.argumentExpression ?? node.indexType);
        for (const key of index.isUnion() ? index.types : [index]) {
          if (key.isStringLiteral()) check(node, node.expression ?? node.objectType, key.value);
        }
      } else if (ts.isPropertyAccessExpression(node)) {
        check(node, node.expression, node.name.text);
      } else if (ts.isCallExpression(node)) {
        // Object.assign silently adds a new field when a pinned field is renamed.
        const method = checker.getResolvedSignature(node)?.declaration;
        if (method?.name?.text === 'assign' && method.parent.name?.text === 'ObjectConstructor') {
          const [target, ...sources] = node.arguments;
          for (const source of sources) {
            for (const prop of checker.getTypeAtLocation(source).getProperties()) check(node, target, prop.name, true);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  assert.deepEqual(violations, []);
  assert.deepEqual([...unused], [], 'Remove exceptions for private members the host no longer uses');
});
