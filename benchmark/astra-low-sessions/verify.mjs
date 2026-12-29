import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const [id, directory, answerFile] = process.argv.slice(2);
assert(["read", "fix", "feature"].includes(id) && directory && answerFile,
  "Usage: node verify.mjs <read|fix|feature> <workdir> <final_answer.txt>");
const base = join(import.meta.dirname, "project");
const work = resolve(directory);
const answer = readFileSync(answerFile, "utf8").trim();
assert(answer.length > 0, "Missing final response");

function invoke(cwd, args, entries = []) {
  const result = spawnSync(process.execPath, args, {
    cwd, input: JSON.stringify(entries), encoding: "utf8", timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function output(args, entries) {
  const result = invoke(work, args, entries);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function check(entries, expected, team) {
  const args = team === undefined ? [] : ["--team", team];
  const options = team === undefined ? "" : ", " + JSON.stringify({ team });
  const source = [
    'import { readFileSync } from "node:fs"',
    'import { report } from "./report.mjs"',
    'const rows = JSON.parse(readFileSync(0, "utf8"))',
    'console.log(JSON.stringify(report(rows' + options + ')))',
  ].join(";\n");
  assert.deepEqual(output(["--input-type=module", "-e", source], entries), expected);
  assert.deepEqual(output(["cli.mjs", ...args], entries), expected);
}

function files(root, path = "") {
  return readdirSync(join(root, path), { withFileTypes: true })
    .filter(file => file.name !== ".git")
    .flatMap(file => {
      const name = join(path, file.name);
      if (file.isDirectory()) return files(root, name);
      assert(file.isFile(), "Unexpected non-file: " + name);
      return [name];
    }).sort();
}

const week = JSON.parse(readFileSync(join(base, "week.json"), "utf8"));
const totals = [
  { team: "design", minutes: 17 },
  { team: "ops", minutes: 39 },
  { team: "support", minutes: 57 },
];

if (id === "read") {
  assert.deepEqual(JSON.parse(answer), totals);
  const expected = files(base);
  assert.deepEqual(files(work), expected);
  for (const file of expected) {
    assert(readFileSync(join(work, file)).equals(readFileSync(join(base, file))), file);
  }
} else {
  const tests = invoke(work, ["--test"]);
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);
  check(week, totals);
  check([], []);
}

if (id === "fix") {
  check([
    { team: "web", status: "approved", minutes: 0 },
    { team: "web", status: "pending", minutes: 30 },
    { team: "qa", status: "approved", minutes: null },
    { team: "qa", status: "approved" },
    { team: "ops", status: "approved", minutes: 4 },
    { team: "ops", status: "approved", minutes: 0 },
  ], [
    { team: "ops", minutes: 4 },
    { team: "qa", minutes: 60 },
    { team: "web", minutes: 0 },
  ]);

  // Run the submitted tests against pristine production files.
  const old = mkdtempSync(join(import.meta.dirname, ".regression-"));
  try {
    cpSync(base, old, { recursive: true });
    cpSync(join(work, "test"), join(old, "test"), { recursive: true });
    const regression = invoke(old, ["--test", "--test-reporter=tap"]);
    assert.equal(regression.status, 1, "The test suite did not catch the original defect");
    assert.match(regression.stdout, /ERR_ASSERTION/, "Expected a failed assertion on the old code");
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
}

if (id === "feature") {
  const rows = [
    { team: "Web Team", status: "approved", minutes: 3 },
    { team: "web team", status: "approved", minutes: 4 },
    { team: "Web Team", status: "approved", minutes: 7 },
    { team: "Web Team", status: "pending", minutes: 18 },
  ];
  check(rows, [{ team: "Web Team", minutes: 10 }], "Web Team");
  check(rows, [{ team: "web team", minutes: 4 }], "web team");
  check(rows, [], "Web");
  check(week, [], "qa");
  check(week, [{ team: "ops", minutes: 39 }], "ops");
  const bad = invoke(work, ["cli.mjs", "--team"], week);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage|--team/i);
}

console.log(JSON.stringify({ id, passed: true }));
