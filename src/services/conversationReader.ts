import { CONVERSATION_BOTTOM_THRESHOLD, distanceFromBottom, type ViewScrollState } from "./conversationScroll";
import { ConversationScrollLifecycle, ScrollOperation } from "./scrollLifecycle";
import { smoothScrollToLatest } from "./smoothConversationScroll";
import { FOLLOW_LATEST_EVENT, TRANSCRIPT_SCROLL_ADJUSTED_EVENT } from "./transcriptScroll";

type ScrollbarGesture = {
  pointerId: number;
  startTop: number;
  wasFollowing: boolean;
  wasScrolledUp: boolean;
  wasAway: boolean;
  wasGestureUp: boolean;
  movedUp: boolean;
};

type Size = { width: number; height: number };
function resized(previous: Size | undefined, next: Size) {
  return !!previous && (previous.width !== next.width || previous.height !== next.height);
}

/** A single mounted viewport owns its elements, reader intent and pending
 * measurements. An old callback never gets a ref pointing into the next view. */
export class ConversationReader {
  readonly scrollRef = { current: null as HTMLDivElement | null };
  readonly buttonRef = { current: null as HTMLButtonElement | null };
  readonly reading = { current: false };
  readonly lifecycle = new ConversationScrollLifecycle();
  preparing = true;
  filling = false;
  unrun = false;
  lastTop = 0;
  pointerHeld = false;
  focusPending = false;
  gestureUp = false;
  private away = false;
  private history = false;
  private drag?: ScrollbarGesture;
  private height = 0;
  private scrollSize?: Size;
  private layoutSize?: Size;
  private pin?: ScrollOperation;
  private recover = false;
  private readonly forgetPosition: () => void;

  constructor(saved?: ViewScrollState, forgetPosition = () => {}) {
    this.reading.current = this.away = saved?.isUserScrolledUp ?? false;
    this.forgetPosition = forgetPosition;
  }

  get readingHistory() { return this.history; }
  get dragging() { return !!this.drag; }
  get deliberatelyAway() { return this.away || this.history; }
  follows = () => !this.unrun && !this.reading.current;
  followsLayout = () => this.follows() && !this.deliberatelyAway;

  showButton = (visible: boolean) => {
    this.buttonRef.current?.classList.toggle("visible", visible);
  };

  recordPosition = (el: HTMLElement) => {
    this.lastTop = el.scrollTop;
    this.height = el.scrollHeight;
  };

  // The virtualizer reads these flags synchronously between React renders.
  setReading = (reading: boolean) => {
    this.reading.current = reading;
    const el = this.scrollRef.current;
    if (!reading) {
      this.away = this.history = false;
      if (el) delete el.dataset.transcriptHistoryReading;
    }
    if (!el) return;
    if (this.follows()) el.dataset.transcriptFollowing = "true";
    else delete el.dataset.transcriptFollowing;
    if (reading || (!this.preparing && !this.filling)) delete el.dataset.transcriptPreparing;
    else el.dataset.transcriptPreparing = "true";
  };

  holdPosition(gesture = true) {
    this.away = true;
    if (gesture) this.gestureUp = true;
    this.setReading(true);
  }

  prependHistory() {
    if (this.lifecycle.owner === "latest") this.lifecycle.readerIntent();
    this.history = true;
    this.holdPosition();
  }

  pinBottom = (recoverLayout = false) => {
    const el = this.scrollRef.current;
    if (!el || this.lifecycle.suppressed) return;
    // Only a layout-induced upward movement may be undone by final output.
    if (recoverLayout && this.reading.current && !this.deliberatelyAway) {
      this.gestureUp = false;
      this.setReading(false);
    }
    if (!this.follows()) return;
    const height = el.scrollHeight;
    if (height - el.scrollTop - el.clientHeight > 0.5) el.scrollTop = height;
    this.lastTop = el.scrollTop;
    this.height = height;
  };

  schedulePin(recoverLayout: boolean) {
    this.recover ||= recoverLayout;
    if (this.pin) return;
    const operation = this.pin = new ScrollOperation();
    operation.frame(() => {
      operation.end();
      this.pin = undefined;
      const recover = this.recover;
      this.recover = false;
      this.pinBottom(recover);
    });
  }

  // An upward gesture on a short page cannot move away from Latest. A
  // downward gesture during an animation lets the final handoff recheck it.
  gesture(direction: number) {
    const el = this.scrollRef.current;
    if (!el) return;
    if (direction || this.lifecycle.owner === "latest") this.lifecycle.readerIntent();
    if (direction < 0 && (el.scrollTop > 1 || distanceFromBottom(el) > CONVERSATION_BOTTOM_THRESHOLD)) {
      this.holdPosition();
    } else if (direction > 0) {
      this.history = false;
      delete el.dataset.transcriptHistoryReading;
      if (distanceFromBottom(el) <= 2) {
        this.gestureUp = false;
        this.setReading(false);
      } else if (this.lifecycle.suppressed) this.gestureUp = false;
    }
  }

  beginScrollbar(pointerId: number) {
    const el = this.scrollRef.current;
    if (!el || this.drag) return;
    this.drag = { pointerId, startTop: el.scrollTop, wasFollowing: this.follows(), wasScrolledUp: this.reading.current,
      wasAway: this.away, wasGestureUp: this.gestureUp, movedUp: false };
    this.holdPosition();
  }

  endScrollbar(pointerId: number) {
    const el = this.scrollRef.current;
    const drag = this.drag;
    if (!el || !drag || drag.pointerId !== pointerId) return;
    this.drag = undefined;
    const distance = distanceFromBottom(el);
    const clamped = drag.wasFollowing && !drag.movedUp && distance <= 2;
    const movedUp = drag.movedUp || (!clamped && el.scrollTop < drag.startTop - 1);
    const reachedBottom = el.scrollTop > drag.startTop + 1 && distance <= CONVERSATION_BOTTOM_THRESHOLD;
    if ((drag.wasFollowing && !movedUp) || reachedBottom) {
      this.gestureUp = false;
      this.setReading(false);
      if (drag.wasFollowing) this.pinBottom();
    } else if (!movedUp) {
      this.away = drag.wasAway;
      this.gestureUp = drag.wasGestureUp;
      this.setReading(drag.wasScrolledUp);
    }
  }

  adjusted(top: number) {
    this.lastTop = top;
    if (this.drag) this.drag.startTop = top;
  }

  onScroll = () => {
    const el = this.scrollRef.current;
    if (!el || this.lifecycle.suppressed || this.preparing) return;
    const { scrollTop, scrollHeight, clientHeight, clientWidth } = el;
    const distance = scrollHeight - scrollTop - clientHeight;
    const show = !this.unrun && distance > clientHeight / 2;
    const size = { width: clientWidth, height: clientHeight };
    const viewportChanged = resized(this.scrollSize, size);
    this.scrollSize = size;
    const previous = this.lastTop;
    this.lastTop = scrollTop;
    const up = scrollTop < previous - 1;
    if (this.history) return this.showButton(show);
    if (this.drag) {
      if (up) {
        // A browser bottom clamp after content shrank is not an upward drag.
        if (distance <= 2 && scrollHeight < this.height) this.drag.startTop = scrollTop;
        else this.drag.movedUp = true;
      }
      this.height = scrollHeight;
      return this.showButton(this.reading.current && show);
    }
    const nearBottom = distance <= CONVERSATION_BOTTOM_THRESHOLD;
    if (this.focusPending && up && !nearBottom) this.holdPosition();
    if (nearBottom && (!this.gestureUp || (previous >= 0 && scrollTop > 0.5 && scrollTop > previous + 0.5))) {
      this.gestureUp = false;
      this.setReading(false);
      return this.showButton(false);
    }
    if (up && !nearBottom && !viewportChanged) {
      // A remounted or rewrapped row can clamp scrollTop without a gesture.
      if (!this.deliberatelyAway && !this.pointerHeld) {
        if (!this.follows()) this.setReading(false);
        this.pinBottom();
        this.schedulePin(false);
        return this.showButton(false);
      }
      this.setReading(true);
    }
    this.showButton(this.reading.current && show);
  };

  onResize = () => {
    const el = this.scrollRef.current;
    if (!el) return;
    const height = el.scrollHeight;
    const size = { width: el.clientWidth, height: el.clientHeight };
    const changed = resized(this.layoutSize, size) || height > this.height || (this.preparing && height < this.height - 2);
    this.layoutSize = size;
    this.height = height;
    if (this.lifecycle.suppressed) return;
    // An outgoing execution may collapse before its replacement can hold the
    // old offset. Consume that position once, as soon as there is room.
    const offset = this.reading.current ? this.lifecycle.takeExecutionOffset(el) : null;
    if (offset !== null) {
      el.scrollTop = offset;
      this.lastTop = el.scrollTop;
      el.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
    } else if (!this.reading.current) {
      if (changed && this.follows()) el.scrollTop = height;
      this.lastTop = el.scrollTop;
    }
    this.onScroll();
  };

  resumeFollow = (smooth = false) => {
    this.lifecycle.follow();
    this.forgetPosition();
    this.setReading(false);
    this.gestureUp = false;
    this.showButton(false);
    if (!smooth) this.scrollRef.current?.dispatchEvent(new Event(FOLLOW_LATEST_EVENT));
  };

  prepareSubmissionFollow = (smooth: boolean) => {
    // Focusing the editor can suspend following even at the bottom.
    // Capture an offset only when the reader is actually in history.
    const scroll = this.scrollRef.current;
    const startTop = smooth && scroll && distanceFromBottom(scroll) > CONVERSATION_BOTTOM_THRESHOLD
      ? scroll.scrollTop : undefined;
    return this.lifecycle.prepareSubmissionFollow(() => {
      const el = this.scrollRef.current;
      if (!el) return;
      // Only animate forward. If the branch cut removed the old offset,
      // keep the browser's bottom clamp rather than replaying that offset.
      if (startTop !== undefined && el.scrollHeight - el.clientHeight > startTop + 0.5) {
        this.followLatest(startTop);
      } else {
        this.resumeFollow();
        this.pinBottom();
      }
    });
  };

  scrollToBottom = () => this.followLatest();

  private followLatest(startTop?: number) {
    const el = this.scrollRef.current;
    if (!el) return;
    this.resumeFollow(true);
    const operation = this.lifecycle.begin("latest");
    const stop = smoothScrollToLatest(el, operation.guard(() => {
      operation.end();
      this.lastTop = el.scrollTop;
      this.showButton(false);
    }), undefined, startTop);
    operation.onEnd(reason => {
      stop();
      if (reason === "reader") this.holdPosition();
    });
  }

  beginDetails = (suppress: boolean) => {
    const operation = this.lifecycle.begin("details", suppress);
    if (this.scrollRef.current) this.recordPosition(this.scrollRef.current);
    operation.onEnd(reason => {
      if (reason !== "settled" || !this.scrollRef.current) return;
      this.recordPosition(this.scrollRef.current);
      this.onScroll();
    });
    return operation;
  };

  dispose() {
    this.lifecycle.dispose();
    this.pin?.end("dispose");
    this.pin = undefined;
    this.recover = this.pointerHeld = this.focusPending = false;
    this.drag = undefined;
  }
}
