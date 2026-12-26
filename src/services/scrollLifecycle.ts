import type { ScrollMetrics } from "./conversationScroll";

type EndReason = "settled" | "replaced" | "reader" | "follow" | "dispose";

/** An operation owns both the resources and the right to use their results.
 * Disconnecting an observer alone can't revoke an already queued callback. */
export class ScrollOperation {
  private readonly cleanup = new Set<(reason: EndReason) => void>();
  private ended?: EndReason;
  get active() { return this.ended === undefined; }

  onEnd(callback: (reason: EndReason) => void) {
    if (this.ended) callback(this.ended);
    else this.cleanup.add(callback);
  }

  end(reason: EndReason = "settled") {
    if (!this.active) return;
    this.ended = reason;
    for (const release of this.cleanup) release(reason);
    this.cleanup.clear();
  }

  guard<Args extends unknown[]>(callback: (...args: Args) => void) {
    return (...args: Args) => { if (this.active) callback(...args); };
  }

  timeout(callback: () => void, ms: number) {
    const release = () => clearTimeout(timer);
    const timer = setTimeout(this.guard(() => { this.cleanup.delete(release); callback(); }), ms);
    this.onEnd(release);
  }

  frame(callback: FrameRequestCallback) {
    const release = () => cancelAnimationFrame(frame);
    const frame = requestAnimationFrame(this.guard((now: number) => { this.cleanup.delete(release); callback(now); }));
    this.onEnd(release);
  }

  observeResize(callback: () => void, ...elements: (Element | null | undefined)[]) {
    const observer = new ResizeObserver(this.guard(callback));
    for (const element of elements) if (element) observer.observe(element);
    this.onEnd(() => observer.disconnect());
    return observer;
  }
}

type Owner = "card" | "attempt" | "details" | "cards" | "pane" | "latest";

/** One instance per mounted conversation. Only one animation can move the
 * viewport at a time. Submission receipts and execution offsets are pending
 * intents, not animations, so a reader can revoke them before they land. */
export class ConversationScrollLifecycle {
  private adjustment?: { owner: Owner; operation: ScrollOperation; suppress: boolean };
  private submission?: ScrollOperation;
  private executionId?: string;
  private restoreTop: number | null = null;
  private viewRestoreAllowed = true;

  get canRestoreView() { return this.viewRestoreAllowed; }
  get suppressed() { return this.adjustment?.suppress ?? false; }
  get owner() { return this.adjustment?.owner; }

  begin(owner: Owner, suppress = true) {
    this.adjustment?.operation.end("replaced");
    const operation = new ScrollOperation();
    this.adjustment = { owner, operation, suppress };
    operation.onEnd(() => { this.adjustment = undefined; });
    return operation;
  }

  prepareSubmissionFollow(commit: () => void) {
    this.submission?.end("replaced");
    const pending = this.submission = new ScrollOperation();
    return pending.guard(() => {
      this.follow();
      commit();
    });
  }

  captureExecution(executionId: string | undefined, readingTop: number | null) {
    if (this.executionId === executionId) return;
    // A replacement may arrive one commit after the outgoing execution
    // disappears. Retain its offset across the short, browser-clamped gap.
    if (this.executionId !== undefined) this.restoreTop ??= readingTop;
    this.executionId = executionId;
  }

  takeExecutionOffset({ scrollHeight, clientHeight }: ScrollMetrics) {
    const top = this.restoreTop;
    if (this.executionId === undefined || top === null || scrollHeight - clientHeight < top) return null;
    this.restoreTop = null;
    return top;
  }

  private cancelPending(reason: EndReason) {
    this.viewRestoreAllowed = false;
    this.submission?.end(reason);
    this.submission = undefined;
    this.restoreTop = null;
  }

  readerIntent(pointerOnly = false) {
    this.cancelPending("reader");
    // Card groups incorporate native motion into their own anchor. Let a
    // second press on a single card inherit its previous reveal on reversal.
    if (this.owner === "cards" || (pointerOnly && this.owner === "card")) return;
    this.adjustment?.operation.end("reader");
  }

  follow() {
    this.cancelPending("follow");
    this.adjustment?.operation.end("follow");
  }

  dispose() {
    this.cancelPending("dispose");
    this.adjustment?.operation.end("dispose");
    this.executionId = undefined;
  }
}

/** The same execution ID can be mounted again after a view switch.
 * Retain loading subscriptions only within a single visit. */
export function createTranscriptLoading() {
  const listeners = new Set<() => void>();
  let state = { executions: new Set<string>() as ReadonlySet<string>, planner: false };
  const publish = (next: typeof state) => {
    state = next;
    listeners.forEach(listener => listener());
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    setExecution(id: string, loading: boolean) {
      if (state.executions.has(id) === loading) return;
      const executions = new Set(state.executions);
      if (loading) executions.add(id); else executions.delete(id);
      publish({ ...state, executions });
    },
    setPlanner(loading: boolean) {
      if (state.planner !== loading) publish({ ...state, planner: loading });
    },
  };
}
