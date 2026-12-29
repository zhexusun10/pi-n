import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { marked } from "marked";
import { appendItemDelta } from "../src/services/transcriptUpdates.ts";
import { appendStreamDelta, createStreamPace, nextStreamBatch, streamBatchEnd } from "../src/hooks/useSmoothStreamText.ts";
import { closeThinkingItems, updateThinkingItems, finalizeThinkingItems } from "../src/services/thinkingTranscript.ts";
import { shareById, shareJson } from "../src/services/structuralSharing.ts";
import { StreamingMarkdownCache, repairStreamingMarkdown, sanitizeHtml } from "../src/services/streamingMarkdown.ts";
import { mapWithConcurrency } from "../src/services/boundedRequests.ts";
import { transcriptRetry } from "../src/services/transcriptRetry.ts";
import { ReadTransportError, responseError } from "../src/services/apiErrors.ts";
import { RequestTimeoutError } from "../src/services/requestTimeout.ts";
import { liveOutputDelay, startVisibilityPolling } from "../src/services/visibilityPolling.ts";
import { advanceCursor, wireSnapshot } from "./fixtures/wire-snapshot.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import {
  dispatchOutputAvailableForTest,
  dispatchSnapshotChangedForTest,
  enableRuntimeEvents,
  isRuntimeEventsConnected,
  RUNTIME_EVENTS_OUTPUT_WATCHDOG_MS,
  RUNTIME_EVENTS_RETRY_MS,
  RUNTIME_EVENTS_WATCHDOG_MS,
  setRuntimeEventsConnectedForTest,
  subscribeExecutionOutput,
  subscribeRuntimeEventsStatus,
  subscribeSnapshotChanges,
} from "../src/services/runtimeEvents.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { historyApi } from "../src/services/backend/history.ts";
import { emptySnapshot, type Snapshot, type TranscriptItem } from "../src/types.ts";

const fullMarkdown = (text: string, streaming: boolean) => sanitizeHtml(marked.parse(streaming ? repairStreamingMarkdown(text) : text,
  { gfm: true, breaks: true }) as string);

test("stream deltas preserve completed objects and never mutate frozen history", () => {
  const history: TranscriptItem[] = Array.from({ length: 2000 }, (_, i) => Object.freeze({ id: String(i), type: "text", content: `completed ${i}`, status: "success" }));
  const tail = Object.freeze({ id: "tail", type: "text" as const, role: "assistant" as const, content: "A", status: "running" as const });
  const previous = Object.freeze([...history, tail]) as unknown as TranscriptItem[];
  const next = appendItemDelta(previous, "text", "中文🚀");
  assert.equal(next.at(-1)?.content, "A中文🚀");
  assert.equal(previous.at(-1)?.content, "A");
  assert.equal(next.filter((item, index) => item !== previous[index]).length, 1);
  assert.equal(appendItemDelta(previous, "text", ""), previous);
  assert.equal(closeThinkingItems(previous), previous);
  const thinking = appendItemDelta(previous, "thinking", "reasoning");
  const final = appendItemDelta(thinking, "text", "answer");
  assert.equal(final.at(-2)?.status, "success");
  assert.equal(thinking.at(-1)?.status, "running");
  assert.equal(final[1000], previous[1000]);
  // The lazy close path must not let helpers push/write into an unchanged caller array.
  const empty = Object.freeze([]) as unknown as TranscriptItem[];
  const started = updateThinkingItems(empty, { type: "thinking_start", contentIndex: 0 });
  assert.equal(empty.length, 0);
  const ended = updateThinkingItems(started, { type: "thinking_end", contentIndex: 0, content: "summary" });
  Object.freeze(ended); Object.freeze(ended[0]);
  assert.equal(finalizeThinkingItems(ended, [{ type: "thinking", thinking: "summary extended" }])[0].content, "summary extended");
  assert.equal(ended[0].content, "summary");
});

test("snapshot sharing preserves every backend field, deletions, order and changed subtrees", () => {
  const previous = { ...emptySnapshot, runId: "run", originalGoal: "goal", graph: { nodes: [{ id: "a", task: "task" }], edges: [] },
    executions: [{ id: "exec", output: "", outputBytes: 10, status: "running" }], extra: { important: true } };
  const same = shareJson(previous, structuredClone(previous));
  assert.equal(same, previous);
  const incoming = structuredClone(previous); incoming.executions[0].outputBytes = 20;
  const next = shareJson(previous, incoming);
  assert.deepEqual(next, incoming);
  assert.equal(next.graph, previous.graph); assert.equal(next.nodes, previous.nodes);
  assert.notEqual(next.executions, previous.executions);
  assert.equal(next.executions[0].outputBytes, 20);
  assert.deepEqual(shareJson({ a: 1, b: 2 }, { a: 1 }), { a: 1 });
  const special = JSON.parse('{"__proto__":{"safe":true},"missing":null}');
  assert.deepEqual(shareJson({}, special), special);
  assert.equal(Object.getPrototypeOf(shareJson({}, special)), Object.prototype);
  assert.deepEqual(shareJson([1, 2], [2, 1]), [2, 1]);
});

test("snapshot commits preserve event order in both response directions", () => {
  const snapshot = (sequence: number, phase: Snapshot["phase"], runId = "run-order") => ({
    ...wireSnapshot(runId, sequence),
    phase,
    events: [{ sequence, timestamp: sequence, type: "status" }],
  });
  const older = snapshot(4, "running");
  const newer = snapshot(5, "completed");
  const store = new RunSnapshotStore(older);
  assert.equal(store.commit(newer), true);
  assert.equal(store.commit(older), false);
  assert.equal(store.commit(snapshot(4, "running", "another-run")), true);
  assert.equal(store.getView().phase, "completed");
});

test("Run shards fence actions, equal-sequence navigation reads and deleted background polls", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const running = { ...wireSnapshot("a"), phase: "running" as const };
  const since = store.capture(), poll = store.beginPoll("a")!;
  store.commit({ ...running, phase: "completed" });
  const reply = { version: "stale", snapshot: running, activity: [] };
  store.finishPoll(poll, reply);
  assert.equal(store.selectRead(running, since, () => true)?.phase, "completed");
  assert.equal(store.indicators.get().a.working, false);
  store.updateView(emptySnapshot);
  const late = store.beginPoll("a")!;
  store.remove("a");
  store.finishPoll(late, reply);
  store.push("a", "later");
  assert.equal(store.selectRead(running, store.capture(), () => true), null);
  assert.equal(store.beginPoll("a"), null);
  assert.equal(store.latest("a"), undefined);
  assert.equal(store.indicators.get().a, undefined);
  assert.equal(store.getView(), emptySnapshot);
});

test("stale poll responses back off only their own Run and never acknowledge a newer push", () => {
  const older = { ...wireSnapshot("a"), phase: "running" as const };
  const newer: Snapshot = { ...older, ...advanceCursor("a", 2), phase: "completed" as const, events: [{ type: "status", sequence: 1, timestamp: 1 }] };
  const store = new RunSnapshotStore(newer);
  store.finishPoll(store.beginPoll("a", 100)!, { version: "accepted", snapshot: newer, activity: [] }, "", 100);
  store.push("a", "stale");
  const ticket = store.beginPoll("a", 200)!;
  store.push("a", "newer-push");
  const result = { version: "stale", snapshot: older, activity: [] };
  store.finishPoll(ticket, result, "", 200);
  const retryAt = store.status("a").retryAt;
  assert.equal(store.getView().phase, "completed");
  assert.ok(retryAt > 250, "a rejected snapshot cannot run at the dirty cadence");
  assert.equal(store.beginPoll("a", retryAt - 1), null);
  assert.ok(store.beginPoll("other", retryAt - 1), "another Run is not delayed");
  const retry = store.beginPoll("a", retryAt)!;
  assert.equal(retry.version, null);
  assert.equal(retry.pending?.version, "newer-push");
  store.finishPoll(retry, result, "", retryAt);
  const next = store.status("a").retryAt;
  assert.ok(next - retryAt > retryAt - 200, "repeated stale reads increase backoff");
  store.finishPoll(store.beginPoll("a", next)!, { ...result, version: "newer-push", snapshot: newer }, "", next);
  assert.equal(store.status("a").pending, null);
  assert.equal(store.beginPoll("a", next)?.version, "newer-push");
});

test("failed polls retain their base and pushes, cap retries, and ignore superseded failures", () => {
  const snapshot = { ...wireSnapshot("retry"), phase: "running" as const };
  const store = new RunSnapshotStore(snapshot);
  store.finishPoll(store.beginPoll("retry", 0)!, { version: "base", snapshot, activity: [] }, "", 0);
  let now = 100;
  for (const delay of [750, 1500, 3000, 6000, 8000, 8000]) {
    const ticket = store.beginPoll("retry", now)!;
    assert.equal(ticket.version, "base");
    assert.equal(ticket.base?.snapshot, snapshot);
    store.push("retry", "newer");
    store.failPoll(ticket, now);
    store.push("retry", "latest");
    store.seedSummaries([{ runId: "retry", phase: "running", repository: "/repo", title: "Updated" }], store.capture());
    assert.equal(store.status("retry").pending?.version, "latest");
    assert.equal(store.status("retry").retryAt, now + delay);
    assert.equal(store.beginPoll("retry", now + delay - 1), null);
    assert.ok(store.beginPoll("healthy", now));
    now += delay;
  }
  const ticket = store.beginPoll("retry", now)!;
  store.finishPoll(ticket, { version: "latest", snapshot, activity: [] }, "", now);
  assert.equal(store.status("retry").pending, null);
  const stale = store.beginPoll("retry", now)!;
  store.commit(snapshot);
  store.failPoll(stale, now);
  assert.equal(store.status("retry").retryAt, 0, "an accepted action supersedes the failed read");
  store.failPoll(store.beginPoll("retry", now)!, now);
  assert.equal(store.status("retry").retryAt, now + 750, "successful reads reset the retry series");
});

test("oversized viewed snapshots keep only their versioned durable delta base until navigation", () => {
  const runId = "large";
  const store = new RunSnapshotStore(wireSnapshot(runId));
  const snapshot: Snapshot = { ...wireSnapshot(runId, 2), phase: "running",
    events: [{ sequence: 1, timestamp: 1, type: "node_messaged", queued: true, node: "task", instruction: "x".repeat(16 * 1024 * 1024) }] };
  store.finishPoll(store.beginPoll(runId)!, { version: "one", snapshot, activity: [] });
  const durable = store.latest(runId)!;
  store.updateView(view => ({ ...view, title: "preview" }));
  const ticket = store.beginPoll(runId)!;
  assert.ok(ticket.base?.snapshot === durable);
  assert.notEqual(ticket.base?.snapshot, store.getView());
  assert.equal(ticket.base?.version, "one");
  assert.ok(ticket.base!.bytes > 16 * 1024 * 1024);
  store.finishPoll(ticket, { version: "two", snapshot: { ...durable, title: "updated" }, activity: [],
    delta: { baseVersion: "one", version: "two", afterSequence: 1, set: { title: "updated" }, removed: [], events: [] } });
  const next = store.beginPoll(runId)!;
  assert.equal(next.base?.version, "two");
  assert.equal(next.base?.snapshot.title, "updated");
  assert.ok(next.base!.bytes > ticket.base!.bytes);
  assert.equal(store.beginPoll("")?.base, undefined);
  store.finishPoll(next, { version: "two", snapshot: null, activity: [] }, runId);
  assert.equal(store.beginPoll(runId)?.base?.snapshot, next.base?.snapshot, "the durable cursor survives a held view");
  store.updateView(emptySnapshot);
  assert.equal(store.latest(runId), undefined, "oversized bases are not retained after leaving");
});

test("a held Planner view is never the delta base and a push during its read stays pending", () => {
  const durable = { ...wireSnapshot("planner"), title: "durable" };
  const store = new RunSnapshotStore(durable);
  store.updateView(previous => ({ ...previous, graph: { ...previous.graph, nodes: [{ id: "preview", task: "Task" }] } }));
  store.push("planner", "before");
  const ticket = store.beginPoll("planner")!;
  store.push("planner", "during");
  const result = { version: "one", snapshot: durable, activity: [] };
  store.finishPoll(ticket, result, "planner");
  assert.equal(store.getView().graph.nodes[0].id, "preview");
  assert.equal(store.latest("planner")?.graph, durable.graph);
  const next = store.beginPoll("planner")!;
  assert.equal(next.version, "one");
  assert.equal(next.pending?.version, "during");
  assert.deepEqual(next.base?.snapshot, durable);
  store.finishPoll(next, { ...result, snapshot: null }, "planner");
  assert.equal(store.getView().graph.nodes[0].id, "preview");
  const newer = { ...durable, ...advanceCursor("planner", 2), graph: { ...durable.graph, nodes: [{ id: "committed", task: "Task" }] } };
  store.finishPoll(store.beginPoll("planner")!, { ...result, version: "two", snapshot: newer }, "planner");
  assert.equal(store.getView().graph.nodes[0].id, "preview");
  store.releaseDraft("planner");
  assert.deepEqual(store.getView(), newer);
  assert.equal(store.beginPoll("planner")?.version, "two");
});

test("graph cards share identities by ID through selection and insertions", () => {
  const previous = [{ id: "a", position: { x: 1, y: 2 }, data: { selected: false } },
    { id: "b", position: { x: 3, y: 4 }, data: { selected: false } }];
  assert.equal(shareById(previous, structuredClone(previous)), previous);
  const incoming = structuredClone(previous); incoming[1].data.selected = true;
  const shared = shareById(previous, incoming);
  assert.equal(shared[0], previous[0]); assert.notEqual(shared[1], previous[1]);
  assert.equal(shared[1].position, previous[1].position);
  const reordered = shareById(previous, [structuredClone(previous[1]), structuredClone(previous[0])]);
  assert.equal(reordered[0], previous[1]); assert.equal(reordered[1], previous[0]);
});

const markdownCases = [
  "# Heading\n\nParagraph **bold**, *em*, ~~strike~~ and `code`.\nSecond line 中文🚀\n",
  "**结论：**检查**「权限」**和[`src/app.ts`](src/app.ts)。\n\n| 结果 | 耗时 |\n| :--- | ---: |\n| **成功🎉**继续 | 123 ms |\n",
  "Heading\n===\n\n---\n\n> Quote\n>\n> - Nested **list**\n> - Item two\n",
  "- [x] task\n- [ ] task\n\n1. first\n\n   loose continuation\n2. second\n",
  "- [x] repeated task\n\n- [ ] repeated task\n\n  loose continuation\n\n",
  "1. [x] ordered task\n\n2. [ ] ordered task\n\n   second paragraph\n\n",
  "| Left | Right |\n|:---|---:|\n| **a** | [link](https://example.test) |\n\n",
  "```ts\nconst text = '<script>code</script>';\n```\n\n~~~\nopen fence\n",
  "[early][ref]\n\n![image][ref]\n\n[ref]: https://example.test/a 'Title'\n",
  "<a>\n\nhttps://example.test\n\n</a>\n\nhttps://example.test\n",
  "<pre>\nraw **text**\n</pre>\n\n<script>\nalert('never');\n\n</script>\n\n<iframe>gone</iframe>\n",
  "[bad](javascript:alert)\n\n[bad](data:text/html,blocked)\n\n<div>raw\n\ntext</div>\n",
  "    indented code\n\n\tmore code\r\n\r\nUnicode 中文🚀 & < >\r\n",
];

test("incremental Markdown is exactly equivalent at every streaming prefix, completion and replacement", () => {
  for (const content of markdownCases) {
    const cache = new StreamingMarkdownCache();
    for (let offset = 0; offset <= content.length; offset++) {
      const prefix = content.slice(0, offset);
      assert.equal(cache.render(prefix, true), fullMarkdown(prefix, true), `prefix ${offset}: ${JSON.stringify(content)}`);
    }
    assert.equal(cache.render(content, false), fullMarkdown(content, false));
    assert.equal(cache.render("shorter **replacement**", true), fullMarkdown("shorter **replacement**", true));
    assert.equal(cache.render("", false), "");
  }
  const cache = new StreamingMarkdownCache();
  for (const content of ["[a][ref]\n\nTail", "[a][ref]\n\nTail\n\n[ref]: /one", "[a][ref]\n\nTail\n\n[ref]: /two", "[a][ref]\n\nTail"]) {
    assert.equal(cache.render(content, true), fullMarkdown(content, true), "reference changes invalidate cached prefix links");
  }
});

test("Markdown caching preserves mixed/repeated blocks and loose task-list replacements", () => {
  let seed = 12345;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
  const cache = new StreamingMarkdownCache();
  for (let sample = 0; sample < 60; sample++) {
    const content = Array.from({ length: 4 }, () => markdownCases[random() % markdownCases.length]).join("\n\n");
    for (let offset = 0; offset <= content.length; offset += 7) {
      const prefix = content.slice(0, offset);
      assert.equal(cache.render(prefix, true), fullMarkdown(prefix, true), `mixed sample ${sample}, prefix ${offset}`);
    }
    assert.equal(cache.render(content, false), fullMarkdown(content, false));
  }
  for (const content of ["- [x] same\n\n- [ ] same\n", "- [ ] same\n\n- [x] same\n", "- [x] same\n- [ ] same\n"]) {
    assert.equal(cache.render(content, true), fullMarkdown(content, true));
  }
});

test("stream batches keep pending graphemes, words and closing punctuation together", () => {
  const queue = ["already painted"];
  for (const part of ["👩", "🏽‍", "\uD83D", "\uDCBB", "🇨", "🇳", "e", "\u0301", "好", "。", "Mark", "down", "！"]) {
    appendStreamDelta(queue, 1, part);
  }
  assert.deepEqual(queue.slice(0, 6), ["already painted", "👩🏽‍💻", "🇨🇳", "é", "好", "。"]);
  assert.equal(streamBatchEnd(queue, 1, 4), 6);
  assert.equal(streamBatchEnd(queue, 6, 2), queue.length);
  assert.equal(streamBatchEnd(Array(100).fill("a"), 0, 5), 5, "do not drain an entire ID in one frame");
  const bold = Array.from("**重点**。下一段");
  for (const end of [4, 5, 6]) assert.equal(streamBatchEnd(bold, 0, end), 7, "keep closing punctuation with bold text");
  assert.equal(streamBatchEnd(Array.from("风险（高）**，注意"), 0, 3), 8, "keep brackets and closing markers together");
});

test("stream batches prefer whole clauses and paragraphs without a single-glyph tail", () => {
  for (const [text, first] of [
    ["先展示短句，然后接着展示。", "先展示短句，"],
    ["第一段文字。\n\n接着展示下一段。", "第一段文字。\n\n"],
    ["最后几个字了", "最后几个字了"],
    ["Stream Markdown with words", "Stream Markdown"],
  ]) {
    const queue = Array.from(text);
    assert.equal(queue.slice(0, nextStreamBatch(createStreamPace(), queue, 0)).join(""), first);
  }
});

test("large bursts drain in steady chunks instead of accelerating a character at a time", () => {
  for (const glyph of ["文", "a"]) {
    const queue = Array(20_000).fill(glyph);
    for (const thinking of [false, true]) {
      const pace = createStreamPace();
      const sizes: number[] = [];
      for (let start = 0; start < queue.length;) {
        const end = nextStreamBatch(pace, queue, start, thinking);
        assert.ok(end > start && end <= queue.length);
        sizes.push(end - start);
        start = end;
      }
      assert.ok(sizes.length > 1 && sizes.length <= (thinking ? 7 : 36));
      assert.ok(sizes.slice(0, -1).every(size => size === sizes[0]));
    }
  }
});

test("growing Markdown tables and fences reparse only the live suffix and safely exit on structural edits", () => {
  for (const [initial, updates] of [
    ["| A | B |\n| :- | -: |\n" + "| 中文 | x |\n".repeat(150) + "| end | y", ["2", " |\n| **more** | 3 |", "\n| next | `x` |", "\n\n[ref]: https://example.org"]],
    ["```html\n" + "<p>x & y</p>\n".repeat(300) + "<b", [">", "next\n<", "script>alert(1)</script>", "\n```\n\n<script>hidden</script>"]],
  ] as const) {
    let text: string = initial;
    const cache = new StreamingMarkdownCache();
    cache.render(text, true);
    for (const addition of updates) {
      text += addition;
      assert.equal(cache.render(text, true), fullMarkdown(text, true));
    }
    assert.equal(cache.stats.tailUpdates, 3);
    assert.equal(cache.render(text, false), fullMarkdown(text, false));
    assert.equal(cache.render("unrelated", true), "<p>unrelated</p>\n");
  }
});

test("long Markdown only redoes changed inline text and block HTML", () => {
  const history = Array.from({ length: 500 }, (_, i) => `Paragraph ${i}: **bold** [link](https://example.test/${i}).\n\n`).join("");
  const cache = new StreamingMarkdownCache();
  cache.render(history + "Tail", true);
  const before = { ...cache.stats };
  const next = history + "Tail appended 中文🚀";
  assert.equal(cache.render(next, true), fullMarkdown(next, true));
  assert.ok(cache.stats.inlineCharacters - before.inlineCharacters < 50);
  assert.ok(cache.stats.parsedBlocks - before.parsedBlocks <= 2);
  console.log(`Markdown acceptance: 500 unchanged paragraphs; appended update inline=${cache.stats.inlineCharacters - before.inlineCharacters} chars, blocks=${cache.stats.parsedBlocks - before.parsedBlocks}`);
});

test("metadata requests stay bounded, preserve result order and reuse slots without a batch barrier", async () => {
  let active = 0, maximum = 0;
  const released: Array<() => void> = [];
  const started: number[] = [];
  const pending = mapWithConcurrency([0, 1, 2, 3, 4], 2, async id => {
    started.push(id); active++; maximum = Math.max(maximum, active);
    await new Promise<void>(resolve => { released[id] = resolve; });
    active--; return id * 10;
  });
  assert.deepEqual(started, [0, 1]);
  released[1](); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2], "a slow first request cannot leave free slots idle");
  released[2](); await new Promise(resolve => setImmediate(resolve));
  released[3](); await new Promise(resolve => setImmediate(resolve));
  released[4](); released[0]();
  assert.deepEqual(await pending, [0, 10, 20, 30, 40]); assert.equal(maximum, 2);
});

test("only in-flight histories are deduplicated; failure and success both allow fresh reads", async () => {
  const original = globalThis.fetch;
  let calls = 0, release!: () => void, fail = true;
  let gate = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async () => {
    calls++; await gate;
    return Response.json(fail ? { error: "failed" } : { result: wireSnapshot("perf-dedupe") }, { status: fail ? 500 : 200 });
  };
  try {
    const first = historyApi.history("perf-dedupe");
    const second = historyApi.history("perf-dedupe");
    assert.equal(first, second); release();
    await assert.rejects(first); assert.equal(calls, 1);
    fail = false; gate = Promise.resolve();
    await historyApi.history("perf-dedupe"); await historyApi.history("perf-dedupe");
    assert.equal(calls, 3, "settled state must not be cached across actions");
  } finally { release(); globalThis.fetch = original; }
});

test("history deduplication never crosses a mutating action or lets old cleanup remove a newer request", async () => {
  const original = globalThis.fetch;
  const releases: Array<() => void> = [];
  const dispatched = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const headers = { "X-Pi-N-Instance": "11111111-1111-4111-8111-111111111111" };
  globalThis.fetch = async url => {
    if (String(url).endsWith("/operation_epoch")) return Response.json({ result: null }, { headers });
    if (String(url).endsWith("/control")) {
      dispatched.resolve();
      await finish.promise;
    } else {
      assert.ok(String(url).endsWith("/history"));
      await new Promise<void>(resolve => { releases.push(resolve); });
    }
    return Response.json({ result: wireSnapshot("action-dedupe") }, { headers });
  };
  try {
    const before = historyApi.history("action-dedupe");
    const action = conversationApi.control("pause", { runId: "action-dedupe" });
    const during = historyApi.history("action-dedupe");
    assert.notEqual(during, before);
    await Promise.race([dispatched.promise, action]);
    finish.resolve(); await action;
    const after = historyApi.history("action-dedupe");
    assert.notEqual(after, during);
    releases[0](); releases[1](); await before; await during;
    assert.equal(historyApi.history("action-dedupe"), after, "older finally handlers must leave the new request indexed");
    releases[2](); await after;
  } finally { finish.resolve(); releases.forEach(release => release()); globalThis.fetch = original; }
});

// Promise continuations and SSE microtasks schedule timers too. Drain them on
// both sides of each virtual clock step, without a wall-clock sleep/deadline.
async function advanceTimers(context: TestContext, milliseconds = 0) {
  await new Promise<void>(resolve => setImmediate(resolve));
  context.mock.timers.tick(milliseconds);
  await new Promise<void>(resolve => setImmediate(resolve));
}

test("visibility polling wakes cursors, never overlaps requests and cleans up terminal/unmounted work", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  class Visibility extends EventTarget { hidden = false; }
  const visibility = new Visibility();
  let calls = 0, release: (() => void) | undefined;
  let stopTerminal: (() => void) | undefined;
  const stop = startVisibilityPolling(async () => {
    calls++;
    await new Promise<void>(resolve => { release = resolve; });
    return 1000;
  }, 0, visibility as unknown as Document, 10_000);
  context.after(() => { stop(); stopTerminal?.(); release?.(); });

  await advanceTimers(context); assert.equal(calls, 1);
  visibility.hidden = true; visibility.dispatchEvent(new Event("visibilitychange"));
  visibility.hidden = false; visibility.dispatchEvent(new Event("visibilitychange"));
  await advanceTimers(context, 10_000);
  assert.equal(calls, 1, "elapsed time and visibility changes cannot overlap an in-flight pull");
  release!();
  await advanceTimers(context);
  assert.equal(calls, 2, "the queued visibility wake runs without waiting for the normal cadence");
  stop(); release!();
  visibility.dispatchEvent(new Event("visibilitychange"));
  await advanceTimers(context, 20_000); assert.equal(calls, 2);
  let terminal = 0;
  stopTerminal = startVisibilityPolling(async () => { terminal++; return null; }, 0, visibility as unknown as Document);
  await advanceTimers(context);
  visibility.dispatchEvent(new Event("visibilitychange"));
  await advanceTimers(context, 10_000); assert.equal(terminal, 1);
  assert.deepEqual([0, 1, 2, 3, 20].map(liveOutputDelay), [150, 300, 600, 1200, 1200]);
});

test("visibility polling consumes timer failures and reports them without an unhandled rejection", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  class Visibility extends EventTarget { hidden = false; }
  const visibility = new Visibility();
  const failure = new Error("poll failed");
  const reported: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const stop = startVisibilityPolling(async () => { throw failure; }, 0, visibility as unknown as Document, Infinity,
    error => { reported.push(error); });
  try {
    await advanceTimers(context);
    assert.deepEqual(reported, [failure]);
    assert.deepEqual(unhandled, []);
    visibility.dispatchEvent(new Event("visibilitychange"));
    await advanceTimers(context);
    assert.deepEqual(reported, [failure], "a failed poller is stopped after reporting the error");
  } finally {
    stop();
    process.off("unhandledRejection", onUnhandled);
  }
});

test("SSE push-wake suspends empty polling at Infinity, ignores unwatched nodes and short-circuits already synced bytes", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  class Visibility extends EventTarget { hidden = false; }
  const visibility = new Visibility();
  let pulls = 0;
  let syncedBytes = 100;
  const stop = startVisibilityPolling(async () => {
    pulls++;
    return isRuntimeEventsConnected() ? Number.POSITIVE_INFINITY : 150;
  }, 0, visibility as unknown as Document, 10_000);
  setRuntimeEventsConnectedForTest(true);
  const unsubOutput = subscribeExecutionOutput("run-1", "watched-node", event => {
    if (!event.settled && syncedBytes >= event.totalBytes) return;
    syncedBytes = event.totalBytes;
    stop.wake();
  });
  let snapshotWakes = 0;
  const unsubSnapshot = subscribeSnapshotChanges(event => {
    if (event.runId === "run-1") snapshotWakes++;
  });
  try {
    await advanceTimers(context);
    assert.equal(pulls, 1, "initial pull runs once and suspends at Infinity");
    await advanceTimers(context, 10_000);
    assert.equal(pulls, 1, "no timer polling while SSE is connected and idle");

    // 1. Signal for another running node in the DAG is ignored before reaching watched-node.
    dispatchOutputAvailableForTest({ runId: "run-1", executionId: "other-parallel-node", totalBytes: 5000 });
    await advanceTimers(context, 10_000);
    assert.equal(pulls, 1, "unwatched node output never triggers a pull");

    // 2. Signal for watched-node with totalBytes <= syncedBytes is swallowed in memory.
    dispatchOutputAvailableForTest({ runId: "run-1", executionId: "watched-node", totalBytes: 100 });
    await advanceTimers(context, 10_000);
    assert.equal(pulls, 1, "already synced byte offset is swallowed in memory");

    // 3. Signal for watched-node with new bytes wakes the poller in 0ms.
    dispatchOutputAvailableForTest({ runId: "run-1", executionId: "watched-node", totalBytes: 240 });
    await advanceTimers(context);
    assert.equal(pulls, 2, "new bytes wake the poller immediately");
    assert.equal(syncedBytes, 240);

    // 4. Snapshot signal routes to snapshot subscribers.
    dispatchSnapshotChangedForTest({ runId: "run-1", version: "1:2" });
    assert.equal(snapshotWakes, 1);
  } finally {
    unsubOutput();
    unsubSnapshot();
    stop();
    setRuntimeEventsConnectedForTest(false);
  }
});

test("a failed push channel wakes suspended pollers and recreates a dead stream", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  // Infinite suspension is only safe while pushes actually arrive; a fallback
  // that is never rescheduled leaves the transcript and Run status frozen.
  assert.ok(Number.isFinite(RUNTIME_EVENTS_WATCHDOG_MS));
  assert.ok(RUNTIME_EVENTS_WATCHDOG_MS <= 2_000, "missed status pushes must self-heal within two seconds");
  assert.ok(RUNTIME_EVENTS_OUTPUT_WATCHDOG_MS <= RUNTIME_EVENTS_WATCHDOG_MS,
    "streamed text must recover at least as fast as status");
  const original = (globalThis as { EventSource?: unknown }).EventSource;
  class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    static instances: FakeEventSource[] = [];
    readyState = FakeEventSource.CONNECTING;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(readonly url: string) { FakeEventSource.instances.push(this); }
    addEventListener() {}
    close() { this.closed = true; this.readyState = FakeEventSource.CLOSED; }
  }
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  const statuses: boolean[] = [];
  const unsubscribeStatus = subscribeRuntimeEventsStatus(status => statuses.push(status.connected));
  const unsubscribeSnapshot = subscribeSnapshotChanges(() => {});
  try {
    enableRuntimeEvents();
    const first = FakeEventSource.instances.at(-1);
    assert.ok(first, "subscribing opens the shared event stream");
    first.readyState = FakeEventSource.OPEN;
    first.onopen!();
    await advanceTimers(context);
    assert.equal(isRuntimeEventsConnected(), true);
    assert.deepEqual(statuses, [true]);

    // Browser-managed reconnect: status listeners must stop trusting the push channel.
    first.readyState = FakeEventSource.CONNECTING;
    first.onerror!();
    await advanceTimers(context);
    assert.equal(isRuntimeEventsConnected(), false);
    assert.deepEqual(statuses, [true, false]);

    // Fatal failure: EventSource stops retrying, so the app must recreate it.
    first.readyState = FakeEventSource.CLOSED;
    first.onerror!();
    await advanceTimers(context, RUNTIME_EVENTS_RETRY_MS - 1);
    assert.equal(FakeEventSource.instances.length, 1, "retry waits for its configured deadline");
    await advanceTimers(context, 1);
    const retried = FakeEventSource.instances.at(-1)!;
    assert.notEqual(retried, first, "fatal close is retried while subscribers exist");
    retried.readyState = FakeEventSource.OPEN;
    retried.onopen!();
    await advanceTimers(context);
    assert.equal(isRuntimeEventsConnected(), true);
    const transitions = statuses.filter((value, index) => index === 0 || value !== statuses[index - 1]);
    assert.deepEqual(transitions, [true, false, true]);

    retried.readyState = FakeEventSource.CLOSED;
    retried.onerror!();
    unsubscribeSnapshot();
    await advanceTimers(context, RUNTIME_EVENTS_RETRY_MS);
    assert.equal(FakeEventSource.instances.length, 2, "unmount cancels a pending reconnect");
  } finally {
    unsubscribeSnapshot();
    unsubscribeStatus();
    setRuntimeEventsConnectedForTest(false);
    if (original === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = original;
    FakeEventSource.instances = [];
  }
});

test("hidden documents suspend visibility polling and pause SSE until visible again", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  class FakeDocument extends EventTarget { hidden = false; }
  const fakeDoc = new FakeDocument();
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    static instances: FakeEventSource[] = [];
    readyState = FakeEventSource.CONNECTING;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(readonly url: string) { FakeEventSource.instances.push(this); }
    addEventListener() {}
    close() { this.closed = true; this.readyState = FakeEventSource.CLOSED; }
  }
  (globalThis as { document?: unknown }).document = fakeDoc;
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

  let polls = 0;
  const stop = startVisibilityPolling(async () => {
    polls++;
    return 500;
  }, 0, fakeDoc as unknown as Document);

  const statuses: Array<{ connected: boolean; reconnected: boolean }> = [];
  const unsubStatus = subscribeRuntimeEventsStatus(status => statuses.push(status));
  const unsubSnapshot = subscribeSnapshotChanges(() => {});
  try {
    enableRuntimeEvents();
    const first = FakeEventSource.instances.at(-1)!;
    assert.ok(first, "EventSource opens while visible");
    first.readyState = FakeEventSource.OPEN;
    first.onopen!();
    await advanceTimers(context);
    assert.equal(polls, 1);
    assert.deepEqual(statuses, [{ connected: true, reconnected: false }]);

    // Hiding the document stops timer polling, ignores wakes, and closes SSE silently.
    fakeDoc.hidden = true;
    fakeDoc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(first.closed, true, "EventSource closes when window/tab hides");
    assert.equal(isRuntimeEventsConnected(), false);
    stop.wake();
    await advanceTimers(context, 60_000);
    assert.equal(polls, 1, "hidden document runs zero polls and ignores wake() calls");
    assert.equal(FakeEventSource.instances.length, 1, "hidden document never opens or retries SSE");
    assert.equal(statuses.length, 1, "hiding pauses SSE silently without waking fallback pollers");

    // Starting another poller while already hidden also stays suspended until visible.
    let latePolls = 0;
    const stopLate = startVisibilityPolling(async () => { latePolls++; return 500; }, 0, fakeDoc as unknown as Document);
    try {
      await advanceTimers(context, 60_000);
      assert.equal(latePolls, 0, "poller created while hidden waits until visible");

      // Becoming visible immediately runs catch-up polls and reconnects SSE with reconnected: true.
      fakeDoc.hidden = false;
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      assert.equal(FakeEventSource.instances.length, 2, "becoming visible reopens SSE");
      const reopened = FakeEventSource.instances.at(-1)!;
      reopened.readyState = FakeEventSource.OPEN;
      reopened.onopen!();
      await advanceTimers(context);
      assert.equal(polls, 2, "visible transition resumes suspended poller immediately");
      assert.equal(latePolls, 1, "poller created while hidden runs immediately on visible");
      assert.deepEqual(statuses, [
        { connected: true, reconnected: false },
        { connected: true, reconnected: true },
      ]);
    } finally {
      stopLate();
    }
  } finally {
    stop();
    unsubSnapshot();
    unsubStatus();
    setRuntimeEventsConnectedForTest(false);
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
    if (originalEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
    FakeEventSource.instances = [];
  }
});

test("assistant stream deltas never grow a user steer row", () => {
  const steer: TranscriptItem = { id: "steer", type: "text", role: "user", content: "STEER", timestamp: 1 };
  const next = appendItemDelta([steer], "text", "ASSISTANT REPLY");
  assert.equal(next.length, 2);
  assert.equal(next[0], steer);
  assert.equal(next[1].role, "assistant");
  assert.equal(next[1].content, "ASSISTANT REPLY");
  // A thinking card queued before the same steer is not treated as the text tail.
  const thinking = { id: "think", type: "thinking" as const, role: "assistant" as const, content: "thought", status: "running" as const, timestamp: 2 };
  const afterThinking = appendItemDelta([thinking, steer], "text", "reply");
  assert.equal(afterThinking[1], steer);
  assert.equal(afterThinking.at(-1)?.role, "assistant");
  assert.notEqual(afterThinking.at(-1)?.id, thinking.id);
});

test("streaming Markdown repair checks only the last two lines for setext markers", () => {
  const line = "中文长行".repeat(8000);
  assert.equal(repairStreamingMarkdown(line), line);
  assert.equal(repairStreamingMarkdown(`${line}\r\n   ==\t`), line);
  for (const suffix of ["\n    -", "\n \t\n---", "\n---\n", "\n-=-", "\n- next"]) {
    assert.equal(repairStreamingMarkdown(line + suffix), line + suffix);
  }
});

test("streaming Markdown repair prevents transient setext headings and partial closing-fence lines", () => {
  const cache = new StreamingMarkdownCache();
  for (const fragment of ["Summary:\n-", "Summary:\n- ", "Summary:\n--", "Summary:\n="]) {
    const html = cache.render(fragment, true);
    assert.doesNotMatch(html, /<h[12]>/, `${JSON.stringify(fragment)} must not flash as a setext heading`);
    assert.match(html, /<p>Summary:<\/p>/);
  }
  assert.match(cache.render("Summary:\n- first item", true), /<p>Summary:<\/p>\s*<ul>\s*<li>first item<\/li>/);
  assert.match(cache.render("Summary:\n---\n", true), /<h2>Summary:<\/h2>/);
  assert.match(cache.render("Summary:\n---", false), /<h2>Summary:<\/h2>/);
  assert.match(cache.render("\n---", true), /<hr\s*\/?>/);

  const openFence = cache.render("```ts\nconst x = 1;\n", true);
  assert.equal(cache.render("```ts\nconst x = 1;\n`", true), openFence);
  assert.equal(cache.render("```ts\nconst x = 1;\n``", true), openFence);
  assert.equal(cache.render("```ts\nconst x = 1;\n```", true), openFence);

  // CommonMark §4.5: 4-space indented fences inside a top-level fenced block do
  // not close the outer fence, so streaming repair must not emit an extra empty
  // code block when the outer fence closes.
  const nestedMarkdownFence = [
    "```markdown",
    "- Example:",
    "    ```json",
    '    {"a":1}',
    "    ```",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "```",
  ].join("\n");
  assert.equal(repairStreamingMarkdown(nestedMarkdownFence), nestedMarkdownFence);
  const streamedNested = cache.render(nestedMarkdownFence, true);
  assert.equal(streamedNested, cache.render(nestedMarkdownFence, false));
  assert.equal((streamedNested.match(/<pre>/g) || []).length, 1);
});

test("SSE runtimeEvents ignores malformed output_available frames and detaches visibility listener when idle", async () => {
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  let visibilityListeners = 0;
  const fakeDoc = {
    hidden: false,
    addEventListener(type: string) { if (type === "visibilitychange") visibilityListeners++; },
    removeEventListener(type: string) { if (type === "visibilitychange") visibilityListeners--; },
  };
  const listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = FakeEventSource.OPEN;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {}
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    close() { this.readyState = FakeEventSource.CLOSED; }
  }
  (globalThis as { document?: unknown }).document = fakeDoc;
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  let unsub: (() => void) | null = null;
  let unsubSnap: (() => void) | null = null;
  try {
    // Enabling SSE with no subscribers must not attach an idle visibility listener.
    enableRuntimeEvents();
    assert.equal(visibilityListeners, 0);

    const received: Array<{ runId: string; executionId: string; totalBytes: number }> = [];
    const snapshots: Array<{ runId: string; version: string }> = [];
    unsub = subscribeExecutionOutput("run-1", "exec-1", event => received.push(event));
    unsubSnap = subscribeSnapshotChanges(event => snapshots.push(event));
    assert.equal(visibilityListeners, 1);
    const emit = (type: string, payload: unknown) => {
      for (const fn of listeners.get(type) ?? []) {
        fn({ data: JSON.stringify(payload) } as MessageEvent);
      }
    };
    emit("output_available", { runId: "run-1", executionId: "exec-1", totalBytes: -5 });
    emit("output_available", { runId: "run-1", executionId: "exec-1", totalBytes: null });
    emit("output_available", { runId: 123, executionId: "exec-1", totalBytes: 10 });
    const first = { runId: "run-1", executionId: "exec-1", totalBytes: 42, firstText: true, settled: false };
    emit("output_available", { ...first, firstText: "true" });
    emit("output_available", { ...first, settled: "false" });
    emit("output_available", { ...first, totalBytes: 1.5 });
    emit("output_available", { ...first, executionId: "another" });
    emit("output_available", first);
    emit("snapshot_changed", { runId: "", version: "v1" });
    emit("snapshot_changed", { runId: "run-1", version: 123 });
    emit("snapshot_changed", { runId: "run-1", version: "v2" });
    await Promise.resolve();
    assert.deepEqual(received, [first]);
    assert.deepEqual(snapshots, [{ runId: "run-1", version: "v2" }]);
    unsub();
    unsub = null;
    assert.equal(visibilityListeners, 1);
    unsubSnap();
    unsubSnap = null;
    assert.equal(visibilityListeners, 0, "detaches visibilitychange listener when last subscriber leaves");
  } finally {
    unsub?.();
    unsubSnap?.();
    setRuntimeEventsConnectedForTest(false);
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
    if (originalEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
  }
});

test("transcript retries distinguish temporary reads from bad cursors and bound dormant work", () => {
  const retry = transcriptRetry();
  for (const error of [new Error("Invalid transcript byte range"), new DOMException("Cancelled", "AbortError"),
    responseError({}, 404, "missing"), responseError({}, 400, "bad")]) {
    assert.equal(retry.failed(error, true), null);
  }
  const outage = responseError({}, 503, "busy");
  assert.deepEqual([new ReadTransportError(), new RequestTimeoutError("timeout"), ...Array(5).fill(outage)]
    .map(error => retry.failed(error, true)), [250, 500, 1000, 2000, 4000, 5000, 5000]);
  assert.ok(retry.recovered());
  assert.equal(retry.remaining(), 0);
  assert.deepEqual([1, 2, 3].map(() => retry.failed(outage, false)), [250, 500, null]);
});

test("32 simultaneous execution readers isolate backoff under bursts of output pushes", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const counts = Array(32).fill(0);
  const cleanup = counts.map((_, i) => {
    const retry = transcriptRetry();
    const visibility = Object.assign(new EventTarget(), { hidden: false });
    const stop = startVisibilityPolling(async () => {
      const remaining = retry.remaining();
      if (remaining > 0) return remaining;
      if (++counts[i] === 1 && i % 4 === 0) return retry.failed(new ReadTransportError(), true);
      retry.recovered();
      return Infinity;
    }, 0, visibility as Document);
    const unsubscribe = subscribeExecutionOutput("parallel", String(i), () => stop.wake());
    return () => { unsubscribe(); stop(); };
  });
  try {
    await advanceTimers(context);
    for (let batch = 0; batch < 4; batch++) {
      for (let n = 1; n <= 100; n++) {
        for (let i = 0; i < counts.length; i++) dispatchOutputAvailableForTest({
          runId: "parallel", executionId: String(i), totalBytes: batch * 100 + n,
        });
      }
      now += 50;
      await advanceTimers(context, 50);
    }
    assert.deepEqual(counts, counts.map((_, i) => i % 4 === 0 ? 1 : 5));
    now += 50;
    await advanceTimers(context, 50);
    assert.deepEqual(counts, counts.map((_, i) => i % 4 === 0 ? 2 : 5));
  } finally { cleanup.forEach(stop => stop()); }
});
