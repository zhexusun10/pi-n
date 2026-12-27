import assert from "node:assert/strict";
import { test } from "node:test";
import cases from "./fixtures/path-semantics.json" with { type: "json" };
import { ordinaryWindowsPath } from "../engine/contracts/windows-path.ts";
import { normalizeWorkspacePath } from "../src/utils/workspacePath.ts";
import { workspacePathDisplay } from "../src/components/layout/workspacePathDisplay.ts";

test("shared path spellings separate native conversion from display", () => {
  for (const { input, ordinary, display } of cases.paths) {
    assert.equal(ordinaryWindowsPath(input) ?? null, ordinary, input);
    assert.equal(normalizeWorkspacePath(input), ordinary ?? input, input);
    assert.equal(workspacePathDisplay(input), display, input);
  }
});

test("formats Windows workspace paths consistently for display", () => {
  assert.equal(workspacePathDisplay("C:/Users/me/project"), "C:\\Users\\me\\project");
  assert.equal(workspacePathDisplay("C:\\Users/me\\project"), "C:\\Users\\me\\project");
  assert.equal(workspacePathDisplay("\\\\?\\C:\\Users/me"), "C:\\Users\\me");
  assert.equal(workspacePathDisplay("\\\\?\\UNC\\server\\share/project"), "\\\\server\\share\\project");
  assert.equal(workspacePathDisplay("//Server/share/Project"), "\\\\Server\\share\\Project");
});

test("leaves POSIX workspace paths unchanged", () => {
  assert.equal(workspacePathDisplay("/home/me/project"), "/home/me/project");
  assert.equal(workspacePathDisplay("/home/me/a\\b"), "/home/me/a\\b");
});
