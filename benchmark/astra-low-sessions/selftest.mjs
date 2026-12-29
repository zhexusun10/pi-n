import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = import.meta.dirname;
const temp = mkdtempSync(join(root, ".selfcheck-"));
const work = join(temp, "work");
const answer = join(temp, "answer.txt");
const report = join(work, "report.mjs");
const cli = join(work, "cli.mjs");
function test(id, expected) {
  const result = spawnSync(process.execPath, [join(root, "verify.mjs"), id, work, answer],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, expected, result.stderr || result.stdout);
  console.log(id, expected ? "negative control rejected" : "positive control passed");
}
try {
  cpSync(join(root, "project"), work, { recursive: true });
  const src = readFileSync(report, "utf8");
  const entry = readFileSync(cli, "utf8");
  writeFileSync(answer, '[{"team":"design","minutes":17},{"team":"ops","minutes":39},{"team":"support","minutes":57}]');
  test("read", 0);
  writeFileSync(answer, "[]");
  test("read", 1);
  writeFileSync(answer, "Changes complete. Tests passed.");
  test("fix", 1);
  test("feature", 1);
  writeFileSync(report, src.replace("minutes ||", "minutes ??"));
  test("fix", 1);
  writeFileSync(join(work, "test", "zero.test.mjs"), [
    'import { report } from "../report.mjs"',
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    'test("zero", () => assert.equal(report([{team: "ops", status: "approved", minutes: 0}])[0].minutes, 0))',
  ].join(";\n"));
  test("fix", 0);
  rmSync(join(work, "test", "zero.test.mjs"));
  writeFileSync(report, src.replace("report(entries)", "report(entries, { team } = {})")
    .replace("const duration", "if (team !== undefined && entry.team !== team) continue;\n    const duration"));
  writeFileSync(cli, entry.replace("const entries", [
    'const [flag, team] = process.argv.slice(2);',
    'if (flag === "--team" && team === undefined) { console.error("usage: --team NAME"); process.exit(2); }',
    "const entries",
  ].join("\n")).replace("report(entries)", "report(entries, { team })"));
  test("feature", 0);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
