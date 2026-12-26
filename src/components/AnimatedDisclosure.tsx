import { ScrollOperation } from "../services/scrollLifecycle";
import React, { useLayoutEffect, useRef } from "react";
import { calculateWorkspaceDetailsScrollDelta } from "../services/conversationScroll";
import { quantizeTransitionStep, scrollPixelStep } from "../services/pixelQuantization";

/** The composer overlays the scroller instead of taking space in its layout.
 * Reveal content against its actual top edge, including multiline drafts,
 * attachments and queued-message banners, not the scroller's covered bottom.
 */
export function getConversationViewport(scroll: HTMLElement) {
  const bounds = scroll.getBoundingClientRect();
  const rawTop = bounds.top + scroll.clientTop;
  // The conversation can extend outside the browser viewport when the page or
  // an embedded layout scrolls. Reveal against the part the user can actually
  // see, not an offscreen scroller edge.
  const top = Math.max(0, rawTop);
  const scrollBottom = Math.min(window.innerHeight, rawTop + scroll.clientHeight);
  const composer = scroll.parentElement?.querySelector<HTMLElement>(".pane-bottom-chat");
  const overlay = composer?.getBoundingClientRect();
  // A composer laid out above the scroller (or retained mid-transition) must
  // not collapse the visible viewport to zero and turn any expansion into a
  // scroll across the whole conversation.
  const bottom = overlay && overlay.height > 0 && overlay.top > top && overlay.top < scrollBottom
    ? overlay.top : scrollBottom;
  return { top, bottom, height: bottom - top };
}

interface AnimatedDisclosureProps {
  open: boolean;
  /** Wrapper whose bottom edge is revealed while the height grows. */
  panelRef: React.RefObject<HTMLElement | null>;
  scrollContainerRef?: React.RefObject<HTMLElement | null>;
  beginScroll: (suppress: boolean) => ScrollOperation;
  children: React.ReactNode;
}

/** One shared height/opacity disclosure used by the session details and the
 * file-change list, so both expand and collapse identically. */
export const AnimatedDisclosure: React.FC<AnimatedDisclosureProps> = ({
  open, panelRef, scrollContainerRef, beginScroll, children,
}) => {
  const animatorRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const animationRef = useRef<ScrollOperation | null>(null);
  const prevOpenRef = useRef(false);

  useLayoutEffect(() => () => animationRef.current?.end("dispose"), []);

  useLayoutEffect(() => {
    if (open === prevOpenRef.current) return;
    const animator = animatorRef.current;
    const content = contentRef.current;
    const panel = panelRef.current;
    // Mounting starts collapsed (height 0 in the initial style). Keep the
    // previous state unrecorded while our own nodes are missing so a later
    // commit can still apply the change.
    if (!animator || !content) return;
    prevOpenRef.current = open;
    animationRef.current?.end("replaced");
    if (!panel) {
      // An ancestor ref is attached after child layout effects on mount, so a
      // panel remounted already open (view switch, conversation key change)
      // has no anchor yet. Show its settled state instead of leaving it
      // collapsed while `open` stays unchanged.
      animator.style.height = open ? "auto" : "0px";
      animator.style.opacity = open ? "1" : "0";
      return;
    }

    const container = scrollContainerRef?.current
      ?? (panel.closest(".initial-query-scroll") as HTMLElement | null);
    const startHeight = animator.offsetHeight;
    const measuredHeight = Math.max(content.offsetHeight, content.scrollHeight);
    const targetHeight = open ? (measuredHeight > 0 ? measuredHeight : 120) : 0;
    // Anchor to the clicked footer, not an absolute scrollTop: older transcript
    // pages can be prepended while this animation is running.
    const anchor = panel.closest<HTMLElement>(".workspace-details") ?? panel;
    const startAnchorTop = anchor.getBoundingClientRect().top;
    let scrollDelta = 0;
    let appliedScroll = 0;
    // A wheel or Latest can take over scrollTop without cutting the height
    // animation short. A reversal or unmount cancels both together.
    const animation = animationRef.current = new ScrollOperation();
    const following = container?.dataset.transcriptFollowing === "true"
      && container.dataset.transcriptScrollMode !== "latest";
    let followBottom = false;
    const followAnchor = () => {
      if (!container || !open || !position.active || container.dataset.transcriptScrollMode === "latest") return;
      if (followBottom) {
        if (container.dataset.transcriptFollowing === "true") {
          container.scrollTop = container.scrollHeight;
        }
        return;
      }
      const targetAnchorTop = startAnchorTop - appliedScroll;
      const correction = anchor.getBoundingClientRect().top - targetAnchorTop;
      if (Math.abs(correction) > 0.5) container.scrollTop += Math.round(correction);
    };
    if (container && open) {
      const viewport = getConversationViewport(container);
      const visibleTop = viewport.top + 12;
      const visibleBottom = viewport.bottom - 12;
      const additionalHeight = Math.max(0, targetHeight - startHeight);
      const maxScrollAfter = Math.max(0, container.scrollHeight + additionalHeight - container.clientHeight);
      const futureAnchorTop = startAnchorTop - (maxScrollAfter - container.scrollTop);
      // When the conversation is already following the newest output and the
      // expanded panel fits without pushing the trigger above the viewport,
      // stay bottom-pinned throughout the reveal instead of suppressing
      // auto-scroll and fighting concurrent streaming output.
      followBottom = following && futureAnchorTop >= visibleTop;
      // The changes list is a disclosure nested beside the session-details
      // trigger; keep that enclosing trigger row visible, not just the list's
      // own top edge. Round up onto the CSS/device-pixel grid so non-bottom
      // opens never park scrollTop on an odd phase.
      const step = scrollPixelStep();
      const rawScrollDelta = followBottom ? 0 : calculateWorkspaceDetailsScrollDelta(
        open, startHeight, targetHeight,
        anchor.getBoundingClientRect().top, panel.getBoundingClientRect().bottom,
        visibleTop, visibleBottom,
      );
      scrollDelta = rawScrollDelta > 0 ? Math.ceil(rawScrollDelta / step) * step : 0;
    }
    const suppress = open ? !followBottom : !following;
    const position = beginScroll(suppress);
    animation.onEnd(reason => position.end(reason));
    if (container && open) {
      if (suppress) {
        container.dataset.transcriptDisclosureAnimating = "true";
        position.onEnd(() => { delete container.dataset.transcriptDisclosureAnimating; });
      }
      // A page may commit between two frames of the height animation.
      position.observeResize(followAnchor, container, container.firstElementChild);
    }

    const duration = 280;
    const startTime = performance.now();
    const heightDelta = targetHeight - startHeight;
    const parsedOpacity = parseFloat(animator.style.opacity);
    const startOpacity = Number.isFinite(parsedOpacity) ? parsedOpacity : (open ? 0 : 1);
    const targetOpacity = open ? 1 : 0;
    const tick = (now: number) => {
      // rAF's frame timestamp can precede a performance.now() taken mid-frame
      // in useLayoutEffect; clamp at 0 so the first frame never scrolls backward.
      const progress = Math.min(1, Math.max(0, (now - startTime) / duration));
      // ease-out cubic
      const ease = 1 - Math.pow(1 - progress, 3);
      // Quantize onto the shared CSS/device-pixel grid so rich text and card
      // interiors above/below the disclosure never flip subpixel phase on every
      // frame at fractional desktop display scaling (e.g. 125% / 150%).
      const step = scrollPixelStep();
      const nextHeight = Math.max(0, Math.round(startHeight + quantizeTransitionStep(heightDelta, ease, step, !open)));
      animator.style.height = `${nextHeight}px`;
      animator.style.opacity = `${startOpacity + (targetOpacity - startOpacity) * ease}`;
      appliedScroll = Math.round(quantizeTransitionStep(scrollDelta, ease, step, !open));
      followAnchor();
      if (progress < 1) {
        animation.frame(tick);
        return;
      }
      animator.style.height = open ? "auto" : "0px";
      animator.style.opacity = open ? "1" : "0";
      if (followBottom && container && position.active && container.dataset.transcriptFollowing === "true") {
        container.scrollTop = container.scrollHeight;
      }
      animation.end();
    };
    animation.frame(tick);
  }, [open, panelRef, scrollContainerRef, beginScroll]);

  return <div
    ref={animatorRef}
    className="workspace-details-animator"
    style={{ overflow: "hidden", height: 0, opacity: 0 }}
    aria-hidden={!open}
    inert={!open}
  >
    <div ref={contentRef}>{children}</div>
  </div>;
};
