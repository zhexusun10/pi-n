import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit, deferred, waitFor } from "./fixtures/frontend-audit-ui.mjs";

const { fixture: mount } = registerFrontendAudit(import.meta.url);

// Every persisted Run in this fixture has one event. The first SSE open now
// checks idle Runs too; matching watermarks must not add individual reads.
const baseline = [{ sequence: 1, timestamp: 1, type: "created" }];
function fixture(name, handle, ...options) {
  return mount(name, async (route, command, body) => {
    if (command !== "conversation_revisions") return handle(route, command, body);
    await route.fulfill({ json: { result: body.runIds.map(() => baseline[0].sequence) } });
    return true;
  }, ...options);
}

test("one unavailable Run cannot starve other polls, and a stale poll cannot overwrite an action with equal event sequence", { timeout: 30_000 }, async () => {
  let viewedRequests = 0, backgroundRequests = 0, oldReply = false;
  const gate = deferred(), freshGate = deferred();
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "broken") {
      await route.fulfill({ status: 404, json: { error: "Run unavailable" } });
      return true;
    }
    const make = goal => ({ runId: body.runId, config: { repository: "/a" }, phase: "running",
      originalGoal: goal, graph: { nodes: [], edges: [] }, events: [], nodes: {}, executions: [], approved: false });
    if (body.runId === "background") backgroundRequests += 1;
    const request = body.runId === "view" ? ++viewedRequests : 0;
    // An action may immediately supersede the blocked read. A newer reply
    // must not mask an incorrect commit of the stale response.
    if (request) await (request === 1 ? gate : freshGate).promise;
    const goal = request === 1 ? "Stale poll result" : request ? "Fresh poll result" : "Background";
    await route.fulfill({ json: { result: { version: `v-${request}`, snapshot: make(goal) } } });
    if (request === 1) oldReply = true;
    return true;
  });
  try {
    await waitFor(() => viewedRequests === 1 && backgroundRequests === 1);
    assert.equal(backgroundRequests, 1);
    await page.evaluate(() => window.audit.acceptAction());
    gate.resolve();
    await waitFor(() => oldReply);
    await page.waitForTimeout(100);
    assert.equal(await page.locator("[data-viewed-goal]").innerText(), "Action result");
    freshGate.resolve();
    await page.getByText("Fresh poll result").waitFor();
    await page.evaluate(() => window.audit.removeBroken());
    await waitFor(() => backgroundRequests >= 2);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); freshGate.resolve(); await context.close(); }
});

for (const version of ["background-v2", "", "deleted-run", "wrong-run"]) {
  const deleted = version === "deleted-run", mismatched = version === "wrong-run";
  test(deleted ? "a confirmed missing background Run does not retry its final push forever"
    : mismatched ? "a mismatched background snapshot retains its unversioned invalidation"
    : `a failed background refresh retains its ${version ? "versioned" : "unversioned"} push invalidation`, { timeout: 30_000 }, async () => {
    let backgroundReads = 0;
    const { context, page, errors } = await fixture("polling", async (route, command, body) => {
      if (command !== "snapshot_if_changed") return false;
      if (body.runId === "background" && ++backgroundReads === 2) {
        if (mismatched) {
          await route.fulfill({ json: { result: { version: "foreign-version", snapshot: { runId: "foreign-run" } } } });
          return true;
        }
        await route.fulfill({ status: deleted ? 400 : 503, json: { error: deleted ? "Run not found" : "Temporary outage" } });
        return true;
      }
      // Keep the viewed phase stable: this case exercises a push, not an
      // unrelated phase-change abort of the initial background request.
      const phase = body.runId === "view" || (body.runId === "background" && backgroundReads > 2) ? "running" : "completed";
      const resultVersion = body.runId === "background" && backgroundReads > 2 ? version || "background-v2" : `${body.runId}-${backgroundReads}`;
      await route.fulfill({ json: { result: { version: resultVersion, snapshot: {
        runId: body.runId, phase, config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
        originalGoal: "Retained view", graph: { nodes: [], edges: [] },
      } } } });
      return true;
    });
    try {
      await waitFor(() => backgroundReads === 1);
      await page.waitForFunction(() => window.audit.observed?.includes("background") &&
        document.querySelector("[data-viewed-goal]")?.textContent === "Retained view");
      await page.evaluate(async version => {
        // Keep a rerender/resubscription from creating a real /api/events GET.
        window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
        const events = await import("/src/services/runtimeEvents.ts");
        events.setRuntimeEventsConnectedForTest(true);
        window.audit.observed = [];
        events.dispatchSnapshotChangedForTest({ runId: "background", version });
      }, mismatched ? "" : version);
      await waitFor(() => backgroundReads >= 2);
      if (deleted) {
        await page.waitForTimeout(2300);
        assert.equal(backgroundReads, 2, "an explicit deletion must retire the invalidation, not keep the watchdog alive");
      } else {
        await page.waitForFunction(() => window.audit.observed?.includes("background"));
        assert.ok(backgroundReads >= 3, "retry without requiring another push or reconnect");
      }
      assert.equal(await page.locator("[data-viewed-goal]").innerText(), "Retained view");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const version of ["pending-version", ""]) {
  test(`an in-flight ${version ? "versioned" : "unversioned"} invalidation survives navigation without a duplicate read`, { timeout: 30_000 }, async () => {
    let backgroundReads = 0;
    const gate = deferred();
    const { context, page, errors } = await fixture("polling", async (route, command, body) => {
      if (command !== "snapshot_if_changed") return false;
      if (body.runId === "background" && ++backgroundReads === 2) await gate.promise;
      await route.fulfill({ json: { result: { version: `current-${backgroundReads}`, snapshot: {
        runId: body.runId, phase: body.runId === "view" ? "running" : "completed",
        config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
        originalGoal: "Resubscribed view", graph: { nodes: [], edges: [] },
      } } } });
      return true;
    });
    try {
      await page.waitForFunction(() => window.audit.observed?.includes("background"));
      await page.evaluate(async version => {
        window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
        const events = await import("/src/services/runtimeEvents.ts");
        events.setRuntimeEventsConnectedForTest(true);
        events.dispatchSnapshotChangedForTest({ runId: "background", version });
      }, version);
      await waitFor(() => backgroundReads === 2);
      await page.evaluate(() => {
        window.audit.observed = [];
        window.audit.setPollingRuns(["broken", "background", "view"]);
      });
      for (const id of ["broken", "view", "broken"]) {
        await page.evaluate(id => window.audit.setPollingView(id), id);
        await page.waitForTimeout(80);
      }
      gate.resolve();
      await page.waitForFunction(() => window.audit.observed.includes("background"));
      assert.equal(backgroundReads, 2, "the original in-flight response is still authoritative for this Run");
      assert.equal(await page.locator("[data-viewed-goal]").innerText(), "Resubscribed view");
      assert.deepEqual(errors, []);
    } finally { gate.resolve(); await context.close(); }
  });
}

for (const deletedRun of ["background", "view"]) {
  test(`a confirmed deleted active ${deletedRun} Run leaves watchdog and fallback polling`, { timeout: 30_000 }, async () => {
    let deletedReads = 0, otherReads = 0;
    const { context, page, errors } = await fixture("polling", async (route, command, body) => {
      if (command !== "snapshot_if_changed") return false;
      if (body.runId === deletedRun && ++deletedReads > 1) {
        await route.fulfill({ status: 400, json: { error: "Run not found" } });
        return true;
      }
      if (body.runId !== deletedRun) otherReads++;
      await route.fulfill({ json: { result: { version: "initial", snapshot: {
        runId: body.runId, phase: "running", config: { repository: "/a" }, events: [], nodes: {}, executions: [],
        originalGoal: "Active view", graph: { nodes: [], edges: [] },
      } } } });
      return true;
    });
    try {
      await page.waitForFunction(() => window.audit.observed?.includes("background") &&
        document.querySelector("[data-viewed-goal]")?.textContent === "Active view");
      await page.evaluate(async runId => {
        window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
        const events = await import("/src/services/runtimeEvents.ts");
        events.setRuntimeEventsConnectedForTest(true);
        events.dispatchSnapshotChangedForTest({ runId, version: "deleted" });
      }, deletedRun);
      await waitFor(() => deletedReads >= 2);
      await page.waitForTimeout(2400);
      assert.equal(deletedReads, 2, "the active phase must not keep a deleted Run on the watchdog");
      await page.evaluate(async () => {
        (await import("/src/services/runtimeEvents.ts")).setRuntimeEventsConnectedForTest(false);
        window.audit.setPollingRuns(["broken", "background", "view"]);
      });
      const before = otherReads;
      await waitFor(() => otherReads > before);
      await page.waitForTimeout(1600);
      assert.equal(deletedReads, 2, "fallback polling and resubscription must retain the deletion fence");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a single background push refreshes only its Run without postponing other active watchdogs", { timeout: 20_000 }, async () => {
  const reads = [];
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    const { runId } = body;
    reads.push(runId);
    await route.fulfill({ json: { result: { version: `read-${reads.length}`, snapshot: {
      runId, phase: "running", config: { repository: "/a" }, events: [], nodes: {}, executions: [],
      originalGoal: "Active", graph: { nodes: [], edges: [] },
    } } } });
    return true;
  });
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background") && window.audit.observed.includes("broken"));
    await page.evaluate(async () => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      window.audit.observed = [];
      events.setRuntimeEventsConnectedForTest(true);
      window.audit.pushOne = () => events.dispatchSnapshotChangedForTest({ runId: "background", version: "new" });
    });
    // Connecting reconciles all active Runs. Measure only subsequent invalidations.
    await page.waitForFunction(() => window.audit.observed.includes("background") && window.audit.observed.includes("broken"));
    reads.length = 0;
    for (let i = 1; i <= 3; i++) {
      await page.evaluate(() => window.audit.pushOne());
      await waitFor(() => reads.filter(id => id === "background").length >= i);
    }
    assert.deepEqual(reads.filter(id => id !== "view"), Array(3).fill("background"));
    // More frequent pushes must not keep restarting the other Run's watchdog.
    await page.evaluate(() => { window.audit.timer = setInterval(window.audit.pushOne, 150); });
    await page.waitForTimeout(2500);
    await page.evaluate(() => clearInterval(window.audit.timer));
    assert.equal(reads.filter(id => id === "broken").length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a missed background completion is caught on schedule across repeated foreground switches", { timeout: 20_000 }, async () => {
  let completed = false, reads = 0;
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "background") reads++;
    const phase = completed && body.runId === "background" ? "completed" : "running";
    await route.fulfill({ json: { result: { version: phase, snapshot: {
      runId: body.runId, phase, config: { repository: "/a" }, events: [], nodes: {}, executions: [],
      originalGoal: "Watchdog", graph: { nodes: [], edges: [] },
    } } } }).catch(() => {});
    return true;
  }, "reduce", undefined, new Date("2026-01-01T00:00:00Z"));
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background"));
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    await page.evaluate(async () => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      // Keep SSE connected across navigation, as with another active reader.
      window.audit.stopListener = events.subscribeSnapshotChanges(() => {});
      window.audit.observed = [];
      events.setRuntimeEventsConnectedForTest(true);
    });
    await page.clock.runFor(5);
    await page.waitForFunction(() => window.audit.observed.includes("background"), undefined, { polling: 20, timeout: 3000 });
    const before = reads;
    completed = true; // No SSE event. Only the two-second watchdog can observe this.
    for (const id of ["broken", "view", "broken"]) {
      await page.clock.runFor(600);
      await page.evaluate(id => window.audit.setPollingView(id), id);
    }
    assert.equal(reads, before, "navigation must not pull unrelated Runs early");
    const check = page.waitForRequest(request => request.url().endsWith("/api/snapshot_if_changed") &&
      request.postDataJSON().runId === "background", { timeout: 2500 });
    await page.clock.runFor(250);
    await check;
    await page.waitForFunction(() => window.audit.observed.filter(id => id === "background").length === 2,
      undefined, { polling: 20, timeout: 3000 });
    assert.equal(reads, before + 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("background notification retries cannot starve foreground polling after SSE disconnects", { timeout: 30_000 }, async () => {
  let backgroundReads = 0, viewedReads = 0;
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "background" && ++backgroundReads > 1) {
      await route.fulfill({ status: 503, json: { error: "Temporary background outage" } });
      return true;
    }
    if (body.runId === "view") viewedReads++;
    await route.fulfill({ json: { result: { version: `${body.runId}-${viewedReads}`, snapshot: {
      runId: body.runId, phase: body.runId === "view" ? "running" : "completed",
      config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
      originalGoal: `Foreground ${viewedReads}`, graph: { nodes: [], edges: [] },
    } } } });
    return true;
  });
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background"));
    await page.evaluate(async () => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      events.setRuntimeEventsConnectedForTest(true);
      events.dispatchSnapshotChangedForTest({ runId: "background", version: "pending-background" });
    });
    await waitFor(() => backgroundReads >= 2);
    await page.evaluate(async () => (await import("/src/services/runtimeEvents.ts")).setRuntimeEventsConnectedForTest(false));
    const before = viewedReads;
    await waitFor(() => viewedReads >= before + 2);
    assert.ok(backgroundReads >= 3, "the failed invalidation still retries independently");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a slow background read leaves free slots for later pushes and sibling watchdogs", { timeout: 20_000 }, async () => {
  const gate = deferred();
  let block = false, waiting = false;
  const { context, page, errors } = await fixture("polling", async (route, command, { runId }) => {
    if (command !== "snapshot_if_changed") return false;
    if (block && runId === "broken") {
      waiting = true;
      await gate.promise;
      waiting = false;
    }
    await route.fulfill({ json: { result: { version: "read", snapshot: {
      runId, phase: runId === "background" && !block ? "running" : "completed",
      config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
      originalGoal: runId, graph: { nodes: [], edges: [] },
    } } } }).catch(() => {});
    return true;
  });
  try {
    await page.evaluate(() => window.audit.setPollingRuns(["view", "broken", "background", "later"]));
    await page.waitForFunction(() => ["later", "background", "broken"].every(id => window.audit.observed?.includes(id)));
    await page.evaluate(async () => {
      const events = await import("/src/services/runtimeEvents.ts");
      window.audit.observed = [];
      events.setRuntimeEventsConnectedForTest(true);
      window.audit.push = runId => events.dispatchSnapshotChangedForTest({ runId, version: "changed" });
    });
    await page.waitForFunction(() => window.audit.observed.includes("background"));
    block = true;
    await page.evaluate(() => { window.audit.observed = []; window.audit.push("broken"); });
    await waitFor(() => waiting);
    await page.evaluate(() => window.audit.push("later"));
    await page.waitForFunction(() => window.audit.observed.includes("later"), undefined, { timeout: 1200 });
    await page.waitForFunction(() => window.audit.observed.includes("background"), undefined, { timeout: 3000 });
    assert.equal(waiting, true);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a burst of slow background invalidations cannot queue the foreground behind all concurrency slots", { timeout: 30_000 }, async () => {
  const gate = deferred();
  let slow = false, viewedReads = 0, waiting = 0, released = 0;
  const backgrounds = Array.from({ length: 5 }, (_, index) => `queued-${index}`);
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "view") viewedReads++;
    const held = slow && body.runId !== backgrounds.at(-1);
    if (held) { waiting++; await gate.promise; }
    await route.fulfill({ json: { result: { version: "current", snapshot: {
      runId: body.runId, phase: "completed", config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
      originalGoal: "Foreground first", graph: { nodes: [], edges: [] },
    } } } });
    if (held) released++;
    return true;
  });
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background") &&
      document.querySelector("[data-viewed-goal]")?.textContent === "Foreground first");
    await page.evaluate(ids => window.audit.setPollingRuns(["view", ...ids]), backgrounds);
    await page.waitForFunction(ids => ids.every(id => window.audit.observed?.includes(id)), backgrounds);
    slow = true;
    const before = viewedReads;
    await page.evaluate(async ids => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      events.setRuntimeEventsConnectedForTest(true);
      for (const runId of ids) events.dispatchSnapshotChangedForTest({ runId, version: "invalidated" });
    }, backgrounds);
    await waitFor(() => waiting >= 4);
    assert.equal(viewedReads, before + 1);
    assert.equal(waiting, 4, "one viewer and three background slots");
    // Moving the viewer must also move the reserved slot, even when all four
    // reads are still blocked. The three unrelated reads must stay intact.
    await page.evaluate(id => {
      window.audit.observed = [];
      window.audit.setPollingView(id);
    }, backgrounds.at(-1));
    await page.waitForFunction(id => window.audit.observed.includes(id), backgrounds.at(-1), { timeout: 1500 });
    assert.equal(waiting, 4);
    assert.equal(released, 0, "the new foreground is refreshed before slow background reads settle");
    assert.deepEqual(errors, []);
  } finally {
    slow = false; gate.resolve();
    await waitFor(() => released === waiting);
    await context.close();
  }
});

test("an authoritative action wakes a suspended missing foreground Run without a phase change", { timeout: 30_000 }, async () => {
  let reads = 0;
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "view" && ++reads === 1) {
      await route.fulfill({ status: 404, json: { error: "Run not found" } });
      return true;
    }
    await route.fulfill({ json: { result: { version: "current", snapshot: {
      runId: body.runId, phase: "running", config: { repository: "/a" }, events: [], nodes: {}, executions: [],
      originalGoal: "Reactivated durable state", graph: { nodes: [], edges: [] },
    } } } });
    return true;
  });
  try {
    await waitFor(() => reads === 1);
    await page.waitForTimeout(100);
    await page.evaluate(() => window.audit.acceptAction());
    await page.waitForFunction(() => document.querySelector("[data-viewed-goal]")?.textContent === "Reactivated durable state");
    assert.ok(reads >= 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("foreground phase changes do not abort and restart background invalidations", { timeout: 30_000 }, async () => {
  const gate = deferred();
  let hold = false, backgroundReads = 0, phase = "running";
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "background") {
      backgroundReads++;
      if (hold) await gate.promise;
    }
    await route.fulfill({ json: { result: { version: "current", snapshot: {
      runId: body.runId, phase: body.runId === "view" ? phase : "completed", config: { repository: "/a" },
      events: baseline, nodes: {}, executions: [], originalGoal: "Phase changes", graph: { nodes: [], edges: [] },
    } } } }).catch(() => {});
    return true;
  });
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background") &&
      document.querySelector("[data-viewed-goal]")?.textContent === "Phase changes");
    hold = true;
    await page.evaluate(async () => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      events.setRuntimeEventsConnectedForTest(true);
      events.dispatchSnapshotChangedForTest({ runId: "background", version: "pending" });
    });
    await waitFor(() => backgroundReads === 2);
    for (phase of ["paused", "completed", "running"]) {
      await page.evaluate(value => window.audit.setPollingPhase(value), phase);
      await page.waitForFunction(value => document.querySelector("[data-viewed-goal]")?.dataset.viewedPhase === value, phase);
      await page.waitForTimeout(200);
    }
    assert.equal(backgroundReads, 2, "changing the foreground's phase must not repeatedly cancel the same slow background read");
    assert.deepEqual(errors, []);
  } finally { hold = false; gate.resolve(); await context.close(); }
});

for (const connected of [false, true]) {
  test(`foreground keeps refreshing while background reads are blocked (${connected ? "push" : "timer"})`, { timeout: 30_000 }, async () => {
    const gate = deferred();
    const backgrounds = ["blocked-a", "blocked-b", "blocked-c"];
    let slow = false, waiting = 0, viewedReads = 0;
    const { context, page, errors } = await fixture("polling", async (route, command, body) => {
      if (command !== "snapshot_if_changed") return false;
      if (body.runId === "view") viewedReads++;
      if (slow && backgrounds.includes(body.runId)) { waiting++; await gate.promise; }
      await route.fulfill({ json: { result: { version: "current", snapshot: {
        runId: body.runId, phase: "running", config: { repository: "/a" }, events: [], nodes: {}, executions: [],
        originalGoal: "Independent foreground", graph: { nodes: [], edges: [] },
      } } } });
      return true;
    });
    try {
      await page.waitForFunction(() => document.querySelector("[data-viewed-goal]")?.textContent === "Independent foreground");
      await page.evaluate(ids => window.audit.setPollingRuns(["view", ...ids]), backgrounds);
      await page.waitForFunction(ids => ids.every(id => window.audit.observed?.includes(id)), backgrounds);
      slow = true;
      await page.evaluate(async ({ connected, backgrounds }) => {
        window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
        const events = await import("/src/services/runtimeEvents.ts");
        events.setRuntimeEventsConnectedForTest(connected);
        for (const runId of backgrounds) events.dispatchSnapshotChangedForTest({ runId, version: "background-change" });
      }, { connected, backgrounds });
      await waitFor(() => waiting >= 3);
      const before = viewedReads;
      if (connected) await page.evaluate(async () => {
        (await import("/src/services/runtimeEvents.ts")).dispatchSnapshotChangedForTest({ runId: "view", version: "foreground-change" });
      });
      await waitFor(() => viewedReads >= before + 2);
      assert.equal(waiting, 3, "each background Run has only one request in flight");
      assert.deepEqual(errors, []);
    } finally { slow = false; gate.resolve(); await context.close(); }
  });
}

for (const busy of [false, true]) {
  test(`a notification older than the durable snapshot settles ${busy ? "after a busy read" : "without a busy read"}`, { timeout: 30_000 }, async () => {
    let backgroundReads = 0;
    const expectedReads = busy ? 3 : 2;
    const { context, page, errors } = await fixture("polling", async (route, command, body) => {
      if (command !== "snapshot_if_changed") return false;
      if (body.runId === "background") backgroundReads++;
      if (busy && body.runId === "background" && backgroundReads === 2) {
        await route.fulfill({ json: { result: { version: body.version, snapshot: null, busy: true } } });
        return true;
      }
      const version = body.runId === "background" && backgroundReads > 1 ? "durable-newer-version" : "initial-version";
      await route.fulfill({ json: { result: { version, snapshot: {
        runId: body.runId, phase: body.runId === "view" ? "running" : "completed", config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
        originalGoal: "Settled view", graph: { nodes: [], edges: [] },
      } } } });
      return true;
    });
    try {
      await page.waitForFunction(() => window.audit.observed?.includes("background") &&
        document.querySelector("[data-viewed-goal]")?.textContent === "Settled view");
      await page.evaluate(async () => {
        window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
        const events = await import("/src/services/runtimeEvents.ts");
        events.setRuntimeEventsConnectedForTest(true);
        events.dispatchSnapshotChangedForTest({ runId: "background", version: "older-notification-version" });
      });
      await waitFor(() => backgroundReads >= expectedReads);
      await page.waitForTimeout(1000);
      assert.equal(backgroundReads, expectedReads, "an already superseded version must not keep fast retries alive");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a notification arriving during a read still triggers a second authoritative read", { timeout: 30_000 }, async () => {
  let backgroundReads = 0;
  const gate = deferred();
  const { context, page, errors } = await fixture("polling", async (route, command, body) => {
    if (command !== "snapshot_if_changed") return false;
    if (body.runId === "background" && ++backgroundReads === 2) await gate.promise;
    const version = body.runId === "background" ? `background-${backgroundReads}` : "initial-view";
    await route.fulfill({ json: { result: { version, snapshot: {
      runId: body.runId, phase: body.runId === "view" ? "running" : "completed", config: { repository: "/a" }, events: baseline, nodes: {}, executions: [],
      originalGoal: "Notification fence", graph: { nodes: [], edges: [] },
    } } } });
    return true;
  });
  try {
    await page.waitForFunction(() => window.audit.observed?.includes("background") &&
      document.querySelector("[data-viewed-goal]")?.textContent === "Notification fence");
    await page.evaluate(async () => {
      window.EventSource = class { static CLOSED = 2; addEventListener() {} close() {} };
      const events = await import("/src/services/runtimeEvents.ts");
      events.setRuntimeEventsConnectedForTest(true);
      events.dispatchSnapshotChangedForTest({ runId: "background", version: "background-2" });
    });
    await waitFor(() => backgroundReads === 2);
    await page.evaluate(async () => (await import("/src/services/runtimeEvents.ts")).dispatchSnapshotChangedForTest({ runId: "background", version: "background-3" }));
    gate.resolve();
    await waitFor(() => backgroundReads >= 3);
    await page.waitForTimeout(300);
    assert.equal(backgroundReads, 3);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});
