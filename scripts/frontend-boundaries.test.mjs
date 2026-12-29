import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = path.join(root, "src");
const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config;
const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);
const name = file => path.relative(src, file).replaceAll("\\", "/");

// Include re-exports, type dependencies and literal dynamic imports. Resolve
// aliases through the project's compiler options, not string prefixes alone.
function imports(file) {
  return ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles.map(({ fileName }) => {
    if (fileName.startsWith("/src/")) fileName = `@/${fileName.slice(5)}`;
    if (!fileName.startsWith(".") && !fileName.startsWith("@/")) return fileName;
    const resolved = ts.resolveModuleName(fileName, file, options, ts.sys).resolvedModule;
    assert.ok(resolved, `Unresolved dependency: ${name(file)} -> ${fileName}`);
    return name(resolved.resolvedFileName);
  });
}

const layers = readdirSync(path.join(src, "features"), { recursive: true })
  .map(entry => `features/${entry.replaceAll("\\", "/")}`)
  .filter(entry => /\/(domain|selectors|application)\/.*\.tsx?$/.test(entry));
const ui = /^(?:react(?:-dom)?|motion|@xyflow|components|hooks|app)(?:\/|$)|^App\.tsx$|^features\/.*\/use[A-Z]/;

test("Planner domain and workbench selectors cannot reach UI or transport through helper modules", () => {
  const seen = new Set();
  function visit(file, chain) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const dependency of imports(path.join(src, file))) {
      const route = [...chain, file, dependency].join(" -> ");
      assert.doesNotMatch(dependency, ui, route);
      assert.doesNotMatch(dependency, /^(?:features\/[^/]+\/application\/|services\/(?:backend\/|(?:runtime|apiClient|apiBase|planningTransport)\.ts$))/, route);
      if (/\.tsx?$/.test(dependency)) visit(dependency, [...chain, file]);
    }
  }
  for (const entry of layers.filter(entry => /\/(domain|selectors)\//.test(entry))) visit(entry, []);
  assert.ok(seen.has("features/planner/domain/plannerTurn.ts"));
  assert.ok(seen.has("features/workbench/selectors/conversationProjection.ts"));
});

test("application handlers and scroll coordination do not import React views or hooks", () => {
  const entries = [...layers.filter(entry => entry.includes("/application/")),
    "services/transcriptScroll.ts", "services/conversationScroll.ts"];
  for (const entry of entries) {
    for (const dependency of imports(path.join(src, entry))) {
      assert.doesNotMatch(dependency, ui, `${entry} -> ${dependency}`);
    }
  }
});

test("Direct and shared conversation controllers are independent of Planner modules and graph adapters", () => {
  const entries = [
    "features/direct/useDirectStart.ts", "features/direct/application/launch.ts",
    "features/conversation/useConversationWorkbench.ts", "features/conversation/useConversationSession.ts",
    "features/conversation/useConversationControls.ts", "features/conversation/useRunInterrupt.ts",
    "features/conversation/application/openingLifecycle.ts", "features/conversation/application/nodeCommands.ts",
    "features/conversation/application/runCommands.ts", "hooks/useConversationOpening.ts",
  ];
  for (const entry of entries) {
    for (const dependency of imports(path.join(src, entry))) {
      assert.doesNotMatch(dependency,
        /^(features\/planner\/|hooks\/usePlanner|services\/(?:backend\/(?:graph|planner)\.ts|planning|planner))/,
        `${entry} -> ${dependency}`);
    }
  }
});
