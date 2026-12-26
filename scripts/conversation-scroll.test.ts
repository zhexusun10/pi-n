import assert from "node:assert/strict";
import test from "node:test";
import { smoothScrollToLatest } from "../src/services/smoothConversationScroll.ts";
import { ConversationScrollLifecycle, createTranscriptLoading } from "../src/services/scrollLifecycle.ts";
import { ConversationReader } from "../src/services/conversationReader.ts";
import {
  FOLLOW_LATEST_EVENT, LATEST_SCROLL_FINISHED_EVENT, historyPageAction, isNestedScrollGesture, isScrollbarPointer,
  observeHistoryGestures, observeScrollGestures, syncOverscrollContainment, transcriptPosition, transcriptScrollKey,
} from "../src/services/transcriptScroll.ts";
import {
  CONVERSATION_BOTTOM_THRESHOLD,
  calculateExpandedCardScrollDelta,
  captureViewScrollState,
  distanceFromBottom,
  gestureAnchorTop,
  resolveViewScroll,
  calculateWorkspaceDetailsScrollDelta,
  type ScrollMetrics,
} from "../src/services/conversationScroll.ts";

const metrics = (scrollTop: number, scrollHeight: number, clientHeight: number): ScrollMetrics =>
  ({ scrollTop, scrollHeight, clientHeight });

test("nested cards chain vertically and only contain real horizontal overflow", () => {
  // `overscroll-behavior: contain` on a box with no scroll range makes Chromium
  // swallow the wheel instead of chaining it to the conversation.
  const box = (height: number, width: number) => ({
    clientHeight: 50, scrollHeight: height, clientWidth: 100, scrollWidth: width,
    style: {} as CSSStyleDeclaration,
  }) as unknown as HTMLElement;
  const short = box(50, 100);
  syncOverscrollContainment(short);
  assert.equal(short.style.overscrollBehaviorY, "auto");
  assert.equal(short.style.overscrollBehaviorX, "auto");
  const tall = box(80, 100);
  syncOverscrollContainment(tall);
  assert.equal(tall.style.overscrollBehaviorY, "auto");
  assert.equal(tall.style.overscrollBehaviorX, "auto");
  const wide = box(50, 160);
  syncOverscrollContainment(wide);
  assert.equal(wide.style.overscrollBehaviorY, "auto");
  assert.equal(wide.style.overscrollBehaviorX, "contain");
  syncOverscrollContainment(null);
});

test("nested gestures chain only at the boundary in their scroll direction", () => {
  const original = globalThis.getComputedStyle;
  const outer = { closest() {}, parentElement: null };
  const middle = { closest() {}, parentElement: outer, scrollTop: 0, scrollHeight: 200, clientHeight: 100,
    overflowY: "auto", overscrollBehaviorY: "auto" };
  const inner = { closest() {}, parentElement: middle, scrollTop: 50, scrollHeight: 200, clientHeight: 100,
    overflowY: "auto", overscrollBehaviorY: "auto" };
  globalThis.getComputedStyle = ((node: typeof inner) => node) as unknown as typeof getComputedStyle;
  const scroller = outer as unknown as HTMLElement;
  const gesture = (type: string, details: object = {}) => ({ type, target: inner, ...details }) as unknown as Event;
  try {
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: -20 }), scroller), true);
    inner.scrollTop = 5;
    middle.scrollTop = 0;
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: -40 }), scroller), false,
      "a wheel delta larger than the remaining inner room chains to the conversation");
    inner.scrollTop = 0;
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: -20 }), scroller), false);
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: 20 }), scroller), true);
    middle.scrollTop = 40;
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: -20 }), scroller), true, "another nested scroller can consume it");
    middle.scrollTop = 0;
    assert.equal(isNestedScrollGesture(gesture("keydown", { key: "Home" }), scroller), false);
    assert.equal(isNestedScrollGesture(gesture("touchmove"), scroller, -10), false);
    assert.equal(isNestedScrollGesture(gesture("touchmove"), scroller, 10), true);
    assert.equal(isNestedScrollGesture(gesture("touchstart"), scroller), true, "direction is not known on touchstart");
    inner.scrollTop = 99;
    middle.scrollTop = 100;
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: 20 }), scroller), false, "rounded dimensions tolerate a 1px discrepancy");
    assert.equal(isNestedScrollGesture(gesture("keydown", { key: "ArrowUp" }), scroller), true);
    inner.scrollTop = 0;
    inner.overscrollBehaviorY = "contain";
    assert.equal(isNestedScrollGesture(gesture("wheel", { deltaY: -20 }), scroller), true, "other contained scrollers still own their edges");
  } finally { globalThis.getComputedStyle = original; }
});

test("shared touch tracking hands a nested drag to the conversation once per crossing and releases listeners", () => {
  const original = globalThis.getComputedStyle;
  const listeners = new Map<string, Set<EventListener>>();
  const scroller = {
    addEventListener(type: string, listener: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) { listeners.get(type)?.delete(listener); },
  } as unknown as HTMLElement;
  const card = { closest() {}, parentElement: scroller, scrollTop: 5, scrollHeight: 200, clientHeight: 100, overflowY: "auto" };
  globalThis.getComputedStyle = ((node: typeof card) => node) as unknown as typeof getComputedStyle;
  const send = (type: string, y: number) => {
    for (const receive of listeners.get(type)!) receive({ type, target: card, touches: [{ clientY: y }], deltaY: y } as unknown as Event);
  };
  try {
    const inputs: number[] = [], anchors: number[] = [], paging: string[] = [];
    const releasePaging = observeHistoryGestures(scroller, event => paging.push(event.type));
    const releasePane = observeScrollGestures(scroller, ({ deltaY }) => inputs.push(deltaY));
    const releaseList = observeScrollGestures(scroller, ({ deltaY, entered }) => { if (entered) anchors.push(deltaY); });
    assert.equal(listeners.get("touchmove")?.size, 1);
    send("touchstart", 10);
    send("touchmove", 16);
    card.scrollTop = 0;
    send("touchmove", 20);
    send("touchmove", 25);
    send("touchmove", 21); // Back into the card.
    send("touchmove", 24);
    releaseList();
    send("wheel", -10);
    assert.deepEqual(inputs, [-4, -5, -3, -10]);
    assert.deepEqual(anchors, [-4, -3]);
    releasePane();
    releasePaging();
    assert.deepEqual(paging, ["touchmove", "touchmove", "touchmove", "wheel"]);
    assert.ok([...listeners.values()].every(set => !set.size));
  } finally { globalThis.getComputedStyle = original; }
});

test("gesture anchors subtract the browser's own motion before compensating row growth", () => {
  const anchor = { visualTop: 70, scrollTop: 135 };
  assert.equal(gestureAnchorTop(anchor, 85), 120);
  assert.equal(gestureAnchorTop(anchor, 155.5), 49.5);
});

test("scrollbar hit testing excludes mirrored gutters and buttons under an overlay scrollbar", () => {
  const scroller = { offsetWidth: 400, clientWidth: 370, clientLeft: 15,
    getBoundingClientRect: () => ({ right: 500 }) } as HTMLElement;
  const pointer = (clientX: number, target: EventTarget = scroller) => ({ clientX, target }) as PointerEvent;
  assert.equal(isScrollbarPointer(scroller, pointer(484)), false);
  assert.equal(isScrollbarPointer(scroller, pointer(485)), true);
  Object.assign(scroller, { clientWidth: 400, clientLeft: 0 });
  assert.equal(isScrollbarPointer(scroller, pointer(495, new EventTarget())), false);
  assert.equal(isScrollbarPointer(scroller, pointer(495)), true);
});

test("distanceFromBottom measures the remaining scroll range", () => {
  assert.equal(distanceFromBottom(metrics(0, 1000, 200)), 800);
  assert.equal(distanceFromBottom(metrics(800, 1000, 200)), 0);
  assert.equal(distanceFromBottom(metrics(850, 1000, 200)), -50);
});

test("a view at the bottom is remembered as following the output", () => {
  const state = captureViewScrollState(metrics(800, 1000, 200), false);
  assert.deepEqual(state, { scrollTop: 800, isAtBottom: true, isUserScrolledUp: false });
});

test("position within the bottom threshold still counts as following", () => {
  // 20px from the bottom: measurement drift from the overlaid composer.
  const state = captureViewScrollState(metrics(780, 1000, 200), true);
  assert.equal(state.isAtBottom, true);
  // The stale scrolled-up flag is dropped because we are effectively at the bottom.
  assert.equal(state.isUserScrolledUp, false);
});

test("a deliberately scrolled-up view keeps its offset", () => {
  const state = captureViewScrollState(metrics(120, 1000, 200), true);
  assert.deepEqual(state, { scrollTop: 120, isAtBottom: false, isUserScrolledUp: true });
});

test("returning to a scrolled-up view restores the exact offset", () => {
  const saved = captureViewScrollState(metrics(120, 1000, 200), true);
  const resolved = resolveViewScroll(saved, 2000);
  assert.deepEqual(resolved, { restoreSaved: true, scrollTop: 120, isUserScrolledUp: true });
});

test("first visits and bottom-anchored views land on the newest output", () => {
  const firstVisit = resolveViewScroll(undefined, 1234);
  assert.deepEqual(firstVisit, { restoreSaved: false, scrollTop: 1234, isUserScrolledUp: false });

  const atBottom = resolveViewScroll(captureViewScrollState(metrics(800, 1000, 200), false), 2000);
  assert.deepEqual(atBottom, { restoreSaved: false, scrollTop: 2000, isUserScrolledUp: false });
});

test("a view nudged off the bottom by content growth still follows new output", () => {
  // Not scrolled up, but no longer within the threshold after rows were measured.
  const saved = captureViewScrollState(metrics(400, 2000, 200), false);
  assert.equal(saved.isAtBottom, false);
  assert.equal(saved.isUserScrolledUp, false);
  // Because the user never chose to stop following, we resume at the bottom.
  assert.deepEqual(resolveViewScroll(saved, 3000),
    { restoreSaved: false, scrollTop: 3000, isUserScrolledUp: false });
});

test("switching away and back at the bottom re-anchors instead of keeping a stale offset", () => {
  // Capture while pinned to the newest output, then reselect the same conversation.
  const saved = captureViewScrollState(metrics(5000, 6000, 200), false);
  const resolved = resolveViewScroll(saved, 6000);
  assert.equal(resolved.restoreSaved, false);
  assert.equal(resolved.isUserScrolledUp, false);
  assert.ok(CONVERSATION_BOTTOM_THRESHOLD >= 1);
});

function fakeAnimation() {
  const originalRaf = globalThis.requestAnimationFrame, originalCancel = globalThis.cancelAnimationFrame;
  const pending = new Map<number, FrameRequestCallback>();
  let next = 0;
  globalThis.requestAnimationFrame = callback => { pending.set(++next, callback); return next; };
  globalThis.cancelAnimationFrame = id => { pending.delete(id); };
  return { pending, step(now: number) {
    const entry = pending.entries().next().value;
    if (entry) { pending.delete(entry[0]); entry[1](now); }
  }, restore() { globalThis.requestAnimationFrame = originalRaf; globalThis.cancelAnimationFrame = originalCancel; } };
}

function fakeScroller() {
  return Object.assign(new EventTarget(), { scrollTop: 100, scrollHeight: 20_000, clientHeight: 600,
    dataset: {} as Record<string, string>, style: { scrollBehavior: "smooth" } }) as unknown as HTMLElement;
}

test("a reopened conversation ignores prior loading completions for the same execution", () => {
  const outgoing = createTranscriptLoading();
  const reopened = createTranscriptLoading();
  let changes = 0;
  const detach = reopened.subscribe(() => changes++);
  const initial = reopened.getSnapshot();
  assert.equal(initial, reopened.getSnapshot());
  for (const visit of [outgoing, reopened]) {
    visit.setExecution("shared", true);
    visit.setPlanner(true);
  }
  const filling = reopened.getSnapshot();
  assert.equal(changes, 2);
  outgoing.setExecution("shared", false);
  outgoing.setPlanner(false);
  reopened.setExecution("shared", true);
  reopened.setPlanner(true);
  assert.equal(reopened.getSnapshot(), filling, "stale and idempotent changes preserve snapshot identity");
  assert.equal(changes, 2);
  assert.equal(filling.planner, true);
  assert.deepEqual([...filling.executions], ["shared"]);
  assert.equal(initial.executions.size, 0);
  detach();
  reopened.setPlanner(false);
  assert.equal(changes, 2);
});

for (const cause of ["layout", "gesture", "history", "drag", "dispose"]) {
  test(`queued final output respects the viewport owner after ${cause}`, () => {
    const frames = fakeAnimation();
    const reader = new ConversationReader();
    const el = reader.scrollRef.current = fakeScroller() as HTMLDivElement;
    reader.preparing = false;
    try {
      reader.setReading(true);
      reader.schedulePin(false);
      reader.schedulePin(true);
      assert.equal(frames.pending.size, 1);
      const queued = [...frames.pending.values()][0];
      if (cause === "gesture") reader.gesture(-2);
      if (cause === "history") reader.prependHistory();
      if (cause === "drag") reader.beginScrollbar(4);
      if (cause === "dispose") reader.dispose();
      queued(1);
      assert.equal(el.scrollTop, cause === "layout" ? el.scrollHeight : 100);
      if (cause === "dispose") assert.equal(frames.pending.size, 0);
    } finally { reader.dispose(); frames.restore(); }
  });
}

test("a replacement restores a reader once after resizing, but yields to a later gesture", () => {
  for (const gesture of [false, true]) {
    const reader = new ConversationReader();
    const el = reader.scrollRef.current = fakeScroller() as HTMLDivElement;
    reader.preparing = false;
    reader.holdPosition();
    reader.lifecycle.captureExecution("one", null);
    reader.lifecycle.captureExecution("two", 800);
    if (gesture) reader.gesture(-1);
    reader.onResize();
    assert.equal(el.scrollTop, gesture ? 100 : 800);
    el.scrollTop = 150;
    reader.onResize();
    assert.equal(el.scrollTop, 150);
    reader.dispose();
  }
});

for (const owner of ["attempt", "card", "details", "cards", "pane", "latest"] as const) {
  test(`${owner} releases resources once and cannot move a later owner's scroll position`, () => {
    const frames = fakeAnimation();
    const original = globalThis.ResizeObserver;
    let notifyResize!: ResizeObserverCallback;
    let disconnected = 0, writes = 0;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) { notifyResize = callback; }
      observe() {}
      disconnect() { disconnected++; }
      unobserve() {}
    };
    try {
      const lifecycle = new ConversationScrollLifecycle();
      const previous = lifecycle.begin(owner);
      const write = () => { writes++; };
      previous.observeResize(write, fakeScroller());
      previous.frame(write);
      const lateFrame = [...frames.pending.values()][0];
      const replacement = lifecycle.begin("details");
      assert.equal(frames.pending.size, 0);
      lateFrame(12);
      notifyResize([], {} as ResizeObserver);
      previous.end();
      assert.equal(writes, 0);
      assert.equal(disconnected, 1);
      assert.equal(lifecycle.suppressed, true);
      lifecycle.dispose();
      assert.equal(replacement.active, false);
      assert.equal(lifecycle.suppressed, false);
    } finally { frames.restore(); globalThis.ResizeObserver = original; }
  });
}

for (const stop of ["reader", "pointer", "follow", "dispose"] as const) {
  test(`${stop} revokes pending submission, execution restore and attempt reveal as one`, () => {
    const lifecycle = new ConversationScrollLifecycle();
    lifecycle.captureExecution("outgoing", null);
    lifecycle.captureExecution("incoming", 700);
    assert.equal(lifecycle.canRestoreView, true);
    const receipt = lifecycle.prepareSubmissionFollow(() => assert.fail("stale receipt followed"));
    const reveal = lifecycle.begin("attempt");
    const resize = reveal.guard(() => assert.fail("stale resize moved viewport"));
    assert.equal(lifecycle.takeExecutionOffset(metrics(120, 500, 300)), null, "short replacement is not ready");
    if (stop === "follow" || stop === "dispose") lifecycle[stop]();
    else lifecycle.readerIntent(stop === "pointer");
    resize();
    receipt();
    assert.equal(lifecycle.canRestoreView, false);
    assert.equal(lifecycle.takeExecutionOffset(metrics(120, 1200, 300)), null);
    assert.equal(lifecycle.suppressed, false);
  });
}

for (const interrupted of [true, false]) {
  test(`an execution handoff with an empty commit ${interrupted ? "respects a gesture" : "retains the original offset"}`, () => {
    const lifecycle = new ConversationScrollLifecycle();
    const enough = metrics(50, 1200, 300);
    lifecycle.captureExecution("previous", null);
    lifecycle.captureExecution(undefined, 700);
    assert.equal(lifecycle.takeExecutionOffset(enough), null);
    if (interrupted) lifecycle.readerIntent();
    lifecycle.captureExecution("replacement", 50);
    assert.equal(lifecycle.takeExecutionOffset(enough), interrupted ? null : 700);
  });
}

test("only the latest submission may follow and execution restores are consumed once", () => {
  const lifecycle = new ConversationScrollLifecycle();
  lifecycle.captureExecution("outgoing", null);
  lifecycle.captureExecution("incoming", 700);
  const enough = metrics(120, 1200, 300);
  assert.equal(lifecycle.takeExecutionOffset(enough), 700);
  assert.equal(lifecycle.takeExecutionOffset(enough), null);
  let commits = 0;
  const stale = lifecycle.prepareSubmissionFollow(() => assert.fail("old submission followed"));
  const receipt = lifecycle.prepareSubmissionFollow(() => { commits++; });
  const pane = lifecycle.begin("pane", false);
  stale();
  assert.equal(pane.active, true);
  receipt();
  receipt();
  assert.equal(commits, 1);
  assert.equal(pane.active, false);
});

test("only a follow request releases the reading anchor, interrupting its animation only wakes paging", () => {
  const frames = fakeAnimation(), element = fakeScroller();
  const events: string[] = [];
  for (const type of [FOLLOW_LATEST_EVENT, LATEST_SCROLL_FINISHED_EVENT]) {
    element.addEventListener(type, event => events.push(event.type));
  }
  try {
    const stop = smoothScrollToLatest(element, () => assert.fail("interrupted"), false);
    stop();
    stop();
    assert.deepEqual(events, [FOLLOW_LATEST_EVENT, LATEST_SCROLL_FINISHED_EVENT]);
  } finally { frames.restore(); }
});

for (const flag of ["transcriptPreparing", "transcriptFollowing"]) {
  test(`paging rechecks ${flag} against the current reader and Latest before committing`, () => {
    const element = fakeScroller();
    element.dataset[flag] = "true";
    const action = (distance: number, approaching = false, held = true) =>
      historyPageAction(transcriptPosition(element), distance, 600, approaching, held);
    assert.equal(action(1800), "commit");
    element.dataset.transcriptDisclosureAnimating = "true";
    assert.equal(action(1800), "wait");
    element.dataset.transcriptHistoryReading = "true";
    assert.equal(transcriptPosition(element), "history");
    assert.equal(action(1800, true, false), "prefetch");
    assert.equal(action(1800, false, false), "wait");
    assert.equal(action(500, true), "commit");
    assert.equal(action(500, false), "wait");
    assert.equal(action(0), "commit");
    element.dataset.transcriptScrollMode = "latest";
    assert.equal(action(0, true), "wait");
    assert.equal(action(1800, true, false), "wait");
  });
}

test("history, viewport and virtualizer ignore editor keys and button activations consistently", () => {
  const key = (key: string, target?: string) => ({ key, shiftKey: true, target: {
    closest: (selector: string) => target && selector.includes(target),
  } }) as unknown as KeyboardEvent;
  const element = fakeScroller();
  assert.equal(transcriptScrollKey(key(" ", "button"), element), 0);
  assert.equal(transcriptScrollKey(key(" "), element), -1);
  assert.equal(transcriptScrollKey(key("PageUp", "textarea"), element), 0);
  assert.equal(transcriptScrollKey(key("End"), element), 1);
});

test("Latest animates the full distance and chases a growing bottom instead of pre-jumping", () => {
  const frames = fakeAnimation(), element = fakeScroller();
  let complete = 0;
  try {
    smoothScrollToLatest(element, () => { complete++; }, false);
    assert.equal(element.scrollTop, 100, "clicking must not pre-jump near the bottom");
    const samples: number[] = [];
    for (let now = 0; now <= 3000 && frames.pending.size; now += 16) {
      if (now === 320) Object.assign(element, { scrollHeight: element.scrollHeight + 5000 });
      frames.step(now); samples.push(element.scrollTop);
    }
    assert.ok(samples[1] < 1000, "the first visible movement is only a small fraction of a long conversation");
    assert.ok(samples.filter(value => value > 100 && value < 19_000).length >= 10);
    assert.ok(samples.every((value, index) => !index || value >= samples[index - 1]));
    assert.ok(Math.abs(element.scrollTop - (element.scrollHeight - element.clientHeight)) <= 1);
    assert.equal(complete, 1);
    assert.equal(element.dataset.transcriptScrollMode, undefined);
    assert.equal(element.style.scrollBehavior, "smooth");
  } finally { frames.restore(); }
});

test("Latest cancellation stops frames and reduced-motion reaches the bottom without animation", () => {
  const frames = fakeAnimation(), element = fakeScroller();
  let complete = 0;
  try {
    const stop = smoothScrollToLatest(element, () => { complete++; }, false);
    frames.step(0); frames.step(100);
    const before = element.scrollTop; stop(); frames.step(200);
    assert.equal(element.scrollTop, before);
    assert.equal(complete, 0);
    assert.equal(frames.pending.size, 0);
    assert.equal(element.dataset.transcriptScrollMode, undefined);
    smoothScrollToLatest(element, () => { complete++; }, true);
    for (let now = 0; now < 100 && frames.pending.size; now += 16) frames.step(now);
    assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
    assert.equal(complete, 1);
  } finally { frames.restore(); }
});

test("expanding a tall card keeps an already-visible header in place", () => {
  // A short conversation pane cannot show the whole card. Pulling its header
  // to the top would drag the reader away from where they clicked.
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 320, bottom: 356 },
    { top: 320, bottom: 950 },
    100,
    500,
  );
  assert.equal(delta, 0);
});

test("expanding a card reveals a header that opened below the visible area", () => {
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 510, bottom: 546 },
    { top: 510, bottom: 990 },
    100,
    500,
  );
  // The header moves just above the composer; the tall body stays scrollable.
  assert.equal(delta, 58);
});

test("a partially visible header is not pulled into view", () => {
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 480, bottom: 516 },
    { top: 480, bottom: 960 },
    100,
    500,
  );
  assert.equal(delta, 0);
});

test("expanding a card never pulls an offscreen header back down", () => {
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 70, bottom: 106 },
    { top: 70, bottom: 720 },
    100,
    500,
  );
  assert.equal(delta, 0);
});

test("a card that fits still reveals its body from the bottom", () => {
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 420, bottom: 456 },
    { top: 420, bottom: 600 },
    100,
    500,
  );
  assert.equal(delta, 112);
  // Revealing the body moves the header up but keeps it inside the viewport.
  assert.ok(420 - delta >= 100 + 12);
});

test("a card that already fits fully does not scroll", () => {
  const delta = calculateExpandedCardScrollDelta(
    true,
    { top: 200, bottom: 236 },
    { top: 200, bottom: 380 },
    100,
    500,
  );
  assert.equal(delta, 0);
});

test("no card reveal is attempted without room for the header", () => {
  const noViewport = calculateExpandedCardScrollDelta(
    true,
    { top: 480, bottom: 516 },
    { top: 480, bottom: 960 },
    500,
    460,
  );
  assert.equal(noViewport, 0);

  const noHeaderRoom = calculateExpandedCardScrollDelta(
    true,
    { top: 0, bottom: 36 },
    { top: 0, bottom: 400 },
    0,
    30,
  );
  assert.equal(noHeaderRoom, 0);
});

test("collapsing a card never scrolls the conversation", () => {
  assert.equal(calculateExpandedCardScrollDelta(
    false,
    { top: 320, bottom: 356 },
    { top: 320, bottom: 950 },
    100,
    500,
  ), 0);
});

test("workspace details panel toggle does not scroll on collapse", () => {
  // Collapsing must never scroll the viewport up or down
  const delta = calculateWorkspaceDetailsScrollDelta(
    false, // nextOpen = false
    180,   // current animator height
    0,     // target height
    200,   // anchor top
    600,   // panel bottom
    0,     // visible top
    500,   // visible bottom
  );
  assert.equal(delta, 0);
});

test("workspace details panel toggle scrolls only overflow on expand", () => {
  // When panel bottom + growth exceeds visible bottom, scroll by the difference
  const delta = calculateWorkspaceDetailsScrollDelta(
    true, // nextOpen = true
    0,    // current animator height
    180,  // target height
    200,  // anchor top
    400,  // panel bottom (before expand)
    0,    // visible top
    500,  // visible bottom
  );
  // futurePanelBottom = 400 + 180 = 580. visibleBottom = 500. Overflow = 80.
  assert.equal(delta, 80);

  // If panel already fits completely inside visible viewport, delta is 0
  const noOverflowDelta = calculateWorkspaceDetailsScrollDelta(
    true,
    0,
    180,
    100, // anchor top
    250, // panel bottom
    0,   // visible top
    500, // visible bottom
  );
  assert.equal(noOverflowDelta, 0);
});

test("a disclosure taller than the viewport stops at its anchor", () => {
  // The bottom cannot be revealed without pushing the trigger offscreen, so
  // scroll no further than the anchor row. The list then opens at its first row
  // instead of jumping into the middle of thousands of changes.
  const delta = calculateWorkspaceDetailsScrollDelta(
    true,   // nextOpen = true
    0,      // current animator height
    1200,   // target height, taller than the 600px viewport
    300,    // anchor top
    340,    // panel bottom before expand
    100,    // visible top
    700,    // visible bottom
  );
  assert.equal(delta, 200);

  // An anchor already at the viewport top must not scroll itself away.
  const anchored = calculateWorkspaceDetailsScrollDelta(true, 0, 1200, 100, 140, 100, 700);
  assert.equal(anchored, 0);
});

test("a reveal never exceeds one viewport when the anchor measurement is stale", () => {
  // A stale anchor or collapsed composer must not turn a short disclosure into
  // a scroll across the middle of a long conversation.
  const delta = calculateWorkspaceDetailsScrollDelta(
    true, // nextOpen = true
    0,    // current animator height
    5000, // target height
    10000, // stale anchor far below the viewport
    10050, // panel bottom before expand
    0,    // visible top
    800,  // visible bottom
  );
  assert.equal(delta, 800);
});

test("workspace details panel re-expand mid-animation does not double-count height", () => {
  // Suppose animator is partially open at height 100 with target height 180.
  // panelBottom already includes the current 100px (e.g. 500px).
  // Remaining growth is only 80px, so futurePanelBottom should be 500 + 80 = 580px, NOT 500 + 180 = 680px.
  const delta = calculateWorkspaceDetailsScrollDelta(
    true, // nextOpen = true
    100,  // current animator height
    180,  // target height
    320,  // anchor top
    500,  // panel bottom (which already includes the 100px)
    0,    // visible top
    500,  // visible bottom
  );
  assert.equal(delta, 80);
});

test("repeated rapid expand and collapse cycles remain scroll-stable without ratcheting", () => {
  let scrollTop = 500;
  const panelDocumentTop = 1100;
  const triggerHeight = 24;
  const fullContentHeight = 180;
  const visibleBottom = 700;

  // Cycle 1: Expand from fully closed near the bottom of viewport
  let animatorHeight = 0;
  let anchorTopViewport = (panelDocumentTop - scrollTop); // 600
  let panelBottomViewport = (panelDocumentTop + triggerHeight + animatorHeight) - scrollTop; // 624
  let scrollDelta = calculateWorkspaceDetailsScrollDelta(
    true,
    animatorHeight,
    fullContentHeight,
    anchorTopViewport,
    panelBottomViewport,
    0,
    visibleBottom,
  );
  // futurePanelBottom = 624 + 180 = 804. visibleBottom = 700. Overflow = 104.
  assert.equal(scrollDelta, 104);
  scrollTop += scrollDelta; // 604
  animatorHeight = fullContentHeight;

  // Cycle 2: Collapse
  anchorTopViewport = (panelDocumentTop - scrollTop);
  panelBottomViewport = (panelDocumentTop + triggerHeight + animatorHeight) - scrollTop;
  scrollDelta = calculateWorkspaceDetailsScrollDelta(
    false,
    animatorHeight,
    0,
    anchorTopViewport,
    panelBottomViewport,
    0,
    visibleBottom,
  );
  assert.equal(scrollDelta, 0); // No scroll on collapse
  animatorHeight = 0;

  // Cycle 3: Expand again after collapse settles
  anchorTopViewport = (panelDocumentTop - scrollTop);
  panelBottomViewport = (panelDocumentTop + triggerHeight + animatorHeight) - scrollTop; // 1124 - 604 = 520
  scrollDelta = calculateWorkspaceDetailsScrollDelta(
    true,
    animatorHeight,
    fullContentHeight,
    anchorTopViewport,
    panelBottomViewport,
    0,
    visibleBottom,
  );
  // futurePanelBottom = 520 + 180 = 700 <= visibleBottom (700). Overflow = 0.
  assert.equal(scrollDelta, 0); // Doesn't over-scroll or ratchet!
});

