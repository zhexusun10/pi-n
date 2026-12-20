import assert from "node:assert/strict";
import test from "node:test";
import {
  cacheFileChangeSummary,
  getCachedFileChangeSummary,
  invalidateFileChangeSummaryCache,
} from "../src/services/fileChanges.ts";
import { highlightDiffLines } from "../src/lib/diffSyntax.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "../src/services/transcriptParser.ts";
import { applyPlannerToolExecutionEnd, initialPlannerStream } from "../src/services/plannerStream.ts";
import { translate } from "../src/i18n/index.ts";

import { fixtureFileChangeSummary } from "./fixtures/current-api.mjs";

test("file-change summary cache is run-scoped and invalidated per Run or globally", () => {
  const first = fixtureFileChangeSummary([{ path: "src/a.ts", status: "added", additions: 1, deletions: 0 }]);
  const second = fixtureFileChangeSummary([{ path: "src/b.ts", status: "modified", additions: 2, deletions: 1 }]);
  cacheFileChangeSummary("cache-test:scope-a", "cache-test", first);
  cacheFileChangeSummary("other-run:scope-a", "other-run", second);
  assert.equal(getCachedFileChangeSummary("cache-test:scope-a"), first);

  invalidateFileChangeSummaryCache("cache-test");
  assert.equal(getCachedFileChangeSummary("cache-test:scope-a"), undefined);
  assert.equal(getCachedFileChangeSummary("other-run:scope-a"), second);

  cacheFileChangeSummary("cache-test:scope-b", "cache-test", first);
  invalidateFileChangeSummaryCache();
  assert.equal(getCachedFileChangeSummary("cache-test:scope-b"), undefined);
  assert.equal(getCachedFileChangeSummary("other-run:scope-a"), undefined);
});

test("file-change summaries bound retained payloads and keep recently read scopes", () => {
  invalidateFileChangeSummaryCache();
  const small = fixtureFileChangeSummary([{ path: "kept.ts", status: "added", additions: 1, deletions: 0 }]);
  // Real reviews may contain generated trees with long paths and many owners.
  const huge = fixtureFileChangeSummary(Array.from({ length: 20_000 }, (_, i) => ({
    path: `${"directory/".repeat(50)}${i}.ts`, status: "modified", additions: 1, deletions: 1,
    nodes: ["worker"], executionIds: ["attempt"],
  })));
  try {
    cacheFileChangeSummary("huge", "run", huge);
    assert.ok(getCachedFileChangeSummary("huge") === undefined, "oversized reviews remain view-owned, not globally pinned");
    const large = fixtureFileChangeSummary(huge.files.slice(0, 4_000));
    cacheFileChangeSummary("large-first", "run", large);
    assert.equal(getCachedFileChangeSummary("large-first"), large);
    cacheFileChangeSummary("large-second", "run", large);
    assert.ok(getCachedFileChangeSummary("large-first") === undefined, "aggregate payload pressure evicts older scopes");
    assert.equal(getCachedFileChangeSummary("large-second"), large);
    invalidateFileChangeSummaryCache();
    cacheFileChangeSummary("active", "run", small);
    for (let i = 0; i < 80; i++) {
      assert.equal(getCachedFileChangeSummary("active"), small);
      cacheFileChangeSummary(`other-${i}`, "run", small);
    }
    assert.equal(getCachedFileChangeSummary("active"), small, "reads refresh recency");
  } finally { invalidateFileChangeSummaryCache(); }
});

function replayWrite(result: Record<string, unknown>) {
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
    pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
  };
  const { currentItems } = parseTranscriptChunkLines([
    { type: "tool_execution_start", toolName: "write", toolCallId: "call", args: { path: "requested.txt" } },
    { type: "tool_execution_end", toolName: "write", toolCallId: "call", ...result },
  ].map(event => JSON.stringify(event)), [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  return summarizeActivityGroup(currentItems, (key, ...values) => translate("en", key, ...values));
}

test("file activity preserves literal spaces and backslashes in the observed path", () => {
  const path = " folder\\name.txt ";
  const row = { path, status: "modified" };
  for (const evidence of [{ piNFileEvidence: { [path]: { item: row } } }, { piNFileChanges: [row] }]) {
    assert.equal(replayWrite(evidence).text, `Wrote ${path}`);
  }
});

test("file activity creation agrees across raw and compact output", () => {
  const row = { path: "actual.txt", status: "added" };
  for (const evidence of [{ piNFileEvidence: { [row.path]: { item: row } } }, { piNFileChanges: [row] }]) {
    assert.equal(replayWrite(evidence).text, "Created actual.txt");
    assert.equal(replayWrite({ ...evidence, result: { details: { piNCreatedFile: false } } }).text, "Wrote actual.txt");
    assert.equal(replayWrite({ ...evidence, piNFileCoverageIncomplete: true }).text, "Wrote actual.txt");
    const filtered = replayWrite({ ...evidence, isError: true, piNFileMutationApplied: true });
    assert.equal(filtered.text, "Created actual.txt");
    const failed = replayWrite({ ...evidence, isError: true });
    assert.equal(failed.text, "Wrote requested.txt");
    assert.equal(failed.hasError, false);
  }
  assert.equal(replayWrite({ piNFileEvidence: { [row.path]: { item: row }, "noop.txt": null } }).text, "Wrote actual.txt");
  assert.equal(replayWrite({ piNFileChanges: [row, null] }).text, "Wrote actual.txt");
});

test("live Planner writes use the same creation status as replay", () => {
  const result = { details: { piNCreatedFile: true } };
  const planner = applyPlannerToolExecutionEnd(initialPlannerStream, {
    toolName: "write", toolCallId: "call", result,
  }, "ok", null, false, false, { path: "requested.txt" });
  const live = summarizeActivityGroup(planner.items, (key, ...values) => translate("en", key, ...values));
  assert.equal(live.text, "Created requested.txt");
  assert.equal(live.text, replayWrite({ result }).text);
});

test("highlightDiffLines handles Windows backslash paths and trailing backslash escapes", () => {
  const winNoExt = highlightDiffLines(
    "dir.ts\\Makefile",
    [{ kind: "added", content: "const x = 1;" }],
    ["const x = 1;"],
  );
  assert.deepEqual(winNoExt, [[]]);

  const winTs = highlightDiffLines(
    "src\\dir\\file.ts",
    [{ kind: "added", content: 'const s = "abc\\' }],
    ['const s = "abc\\'],
  );
  assert.equal(winTs.length, 1);
  assert.deepEqual(winTs[0][0], { start: 0, end: 5, kind: "keyword" });
  const strSpan = winTs[0].find(span => span.kind === "string");
  assert.deepEqual(strSpan, { start: 10, end: 15, kind: "string" });
});
