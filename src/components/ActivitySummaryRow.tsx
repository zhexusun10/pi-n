import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCardAppear } from "../services/cardAnimations";
import { usePrefersReducedMotion } from "../services/displayPreferences";
import {
  AlertCircle,
  ChevronRight,
  Code2,
  FileCode,
  FileEdit,
  FileText,
  Folder,
  Globe,
  ImageIcon,
  Layers,
  Network,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import type { TranscriptItem } from "../types";
import { summarizeActivityGroup, type ActivitySummaryIcon } from "../services/activitySummary";
import { CollapsibleCardBody } from "./CollapsibleCardBody";
import { ReadImagePreview } from "./ReadImagePreview";
import { ToolCallCard } from "./ToolCallCard";
import { ThinkingCard } from "./ThinkingCard";
import { ThinkingIcon } from "./ThinkingIcon";
import { CompactedCard } from "./CompactedCard";
import { TranscriptErrorCard } from "./TranscriptErrorCard";
import { TranscriptNoticeCard } from "./TranscriptNoticeCard";
import { noticeGapTarget } from "./activity-summary/rowGeometry";
import {
  CARDS_TRANSITION_MAX_DURATION_MS,
  LIVE_EXPAND_PREFETCH_WAIT_MS,
  beginCardsTransitionAnchor,
  cancelCardsTransitionAnchor,
  finishCardsTransitionAnchor,
  getTransitionTailCardLimit,
  hasActiveCardsTransitionAnchor,
  isAboveActiveCardsTransitionTrigger,
  prepareLiveCardsExpand,
  registerCardsTransitionRow,
  registerLiveExpandPreparer,
  syncCardsTransitionAnchorScroll,
  type CardsTransitionPhase,
} from "./activity-summary/transitionCoordinator";

export {
  CARDS_TRANSITION_MAX_DURATION_MS,
  LIVE_EXPAND_PREFETCH_WAIT_MS,
  beginCardsTransitionAnchor,
  cancelCardsTransitionAnchor,
  finishCardsTransitionAnchor,
  hasActiveCardsTransitionAnchor,
  isAboveActiveCardsTransitionTrigger,
  prepareLiveCardsExpand,
  registerLiveExpandPreparer,
  syncCardsTransitionAnchorScroll,
  type CardsTransitionPhase,
};

export const SUMMARY_DISCLOSURE_DURATION_MS = 260;

interface ActivitySummaryRowProps {
  item: TranscriptItem;
  expanded?: boolean;
  transitionPhase?: CardsTransitionPhase;
  showNotices?: boolean;
  getChildExpanded?: (id: string) => boolean | undefined;
  onExpandedChange?: (expanded: boolean, card?: HTMLElement) => void;
  onChildResize?: (expanded: boolean, card?: HTMLElement) => void;
  onChildExpandedChange?: (child: TranscriptItem, expanded: boolean, card?: HTMLElement) => void;
}


// If no summary track reveals this notice, give it its own track on the same clock.
export function NoticeTransitionRow({ transitionPhase = "idle", ...props }: React.ComponentProps<typeof TranscriptNoticeCard> & {
  transitionPhase?: CardsTransitionPhase;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const transitioning = transitionPhase !== "idle";
  useLayoutEffect(() => {
    const root = rootRef.current;
    const bodyClip = clipRef.current;
    const bodyTrack = trackRef.current;
    const bodyInner = innerRef.current;
    if (!transitioning || !root || !bodyClip || !bodyTrack || !bodyInner) return;
    const gapTargetEl = noticeGapTarget(root);
    const unregister = registerCardsTransitionRow({
      root, bodyClip, bodyTrack, bodyInner, collapsing: transitionPhase === "collapsing", keepBodyOpen: false, collapseGap: true, active: null,
    });
    return () => {
      unregister();
      gapTargetEl.style.marginTop = "";
      gapTargetEl.style.marginBottom = "";
      root.style.marginTop = "";
      root.style.marginBottom = "";
      bodyClip.style.overflow = "";
      bodyClip.style.visibility = "";
      bodyClip.style.opacity = "";
      bodyClip.style.padding = "";
      bodyClip.style.margin = "";
      bodyTrack.style.height = "";
      bodyTrack.style.visibility = "";
      bodyTrack.style.display = "";
      bodyTrack.style.flexDirection = "";
      bodyTrack.style.justifyContent = "";
    };
  }, [transitionPhase, transitioning]);
  return <div
    ref={rootRef}
    inert={transitioning}
    style={{ display: "flex", flexDirection: "column", width: "100%", minWidth: 0 }}
  >
    <div
      ref={clipRef}
      style={transitioning ? { width: "100%", minWidth: 0, boxSizing: "content-box", overflow: "clip", pointerEvents: "none" } : { width: "100%", minWidth: 0 }}
    >
      <div ref={trackRef} style={{ width: "100%", minWidth: 0 }}>
        <div ref={innerRef} style={{ flexShrink: 0 }}>
          <TranscriptNoticeCard {...props} animateAppear={transitioning ? false : props.animateAppear} />
        </div>
      </div>
    </div>
  </div>;
}

function renderSummaryIcon(icon: ActivitySummaryIcon) {
  switch (icon) {
    case "folder":
      return <Folder size={14} className="activity-summary-icon" />;
    case "search":
      return <Search size={14} className="activity-summary-icon" />;
    case "read":
      return <FileText size={14} className="activity-summary-icon" />;
    case "image":
      return <ImageIcon size={14} className="activity-summary-icon" />;
    case "write":
      return <FileCode size={14} className="activity-summary-icon" />;
    case "edit":
      return <FileEdit size={14} className="activity-summary-icon" />;
    case "terminal":
      return <SquareTerminal size={14} className="activity-summary-icon" />;
    case "web":
      return <Globe size={14} className="activity-summary-icon" />;
    case "graph":
      return <Network size={14} className="activity-summary-icon" />;
    case "codemode":
      return <Code2 size={14} className="activity-summary-icon" />;
    case "compaction":
      return <Layers size={14} className="activity-summary-icon" />;
    case "error":
      return <AlertCircle size={14} className="activity-summary-icon" />;
    case "thinking":
      return <ThinkingIcon size={14} className="activity-summary-icon" />;
    default:
      return <Wrench size={14} className="activity-summary-icon" />;
  }
}

interface SummaryLabelProps {
  icon: ActivitySummaryIcon;
  text: string;
  animate: boolean;
}

const labelMotion = { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" };

class SummaryLabel extends React.PureComponent<SummaryLabelProps> {
  private label = React.createRef<HTMLSpanElement>();
  private icon = React.createRef<HTMLSpanElement>();
  private labelAnimation?: Animation;
  private iconAnimation?: Animation;

  // Sample before React replaces the text, including any in-flight width.
  // This avoids measuring every row on mount or when scrolling through history.
  getSnapshotBeforeUpdate(prev: SummaryLabelProps) {
    if (!prev.animate || !this.props.animate || prev.text === this.props.text) return null;
    return getComputedStyle(this.label.current!).width;
  }

  componentDidUpdate(prev: SummaryLabelProps, _state: unknown, fromWidth: string | null) {
    if (!this.props.animate) {
      this.labelAnimation?.cancel();
      this.iconAnimation?.cancel();
      return;
    }
    if (!prev.animate) return;

    if (fromWidth !== null) {
      this.labelAnimation?.cancel();
      // Let flex layout clamp the new width before moving the chevron to it.
      const label = this.label.current!;
      const width = getComputedStyle(label).width;
      if (fromWidth !== width) {
        // Reveal new text without dimming the whole line or showing a
        // temporary ellipsis on a label that fits at its final width.
        const textOverflow = label.scrollWidth > label.clientWidth ? "ellipsis" : "clip";
        this.labelAnimation = label.animate([
          { width: fromWidth, textOverflow },
          { width, textOverflow },
        ], labelMotion);
        // Start on this frame. Otherwise a tool update on every frame can
        // replace each pending animation before it has made any progress.
        const now = document.timeline.currentTime;
        if (now !== null) this.labelAnimation.startTime = now;
      }
    }
    if (prev.icon !== this.props.icon && this.iconAnimation?.playState !== "running") {
      this.iconAnimation = this.icon.current!.animate([
        { transform: "scale(0.9)" },
        { transform: "none" },
      ], labelMotion);
    }
  }

  render() {
    return <>
      <span ref={this.icon} className="activity-summary-icon-wrap" aria-hidden="true">
        {renderSummaryIcon(this.props.icon)}
      </span>
      <span ref={this.label} className="activity-summary-text">{this.props.text}</span>
    </>;
  }
}

const SummaryChildCard = memo(function SummaryChildCard({
  item,
  expanded,
  showNotices = false,
  revealNoticeSeparately = false,
  getChildExpanded, onChildResize, onChildExpandedChange,
  onExpandedChange,
}: {
  item: TranscriptItem;
  expanded?: boolean;
  showNotices?: boolean;
  revealNoticeSeparately?: boolean;
  getChildExpanded?: ActivitySummaryRowProps["getChildExpanded"];
  onChildResize?: ActivitySummaryRowProps["onChildResize"];
  onChildExpandedChange?: ActivitySummaryRowProps["onChildExpandedChange"];
  onExpandedChange: (id: string, expanded: boolean, card?: HTMLElement) => void;
}) {
  const expand = useCallback(
    (value: boolean, card?: HTMLElement) => onExpandedChange(item.id, value, card),
    [item.id, onExpandedChange],
  );
  if (item.type === "notice") {
    return revealNoticeSeparately
      ? <NoticeTransitionRow item={item} expanded={expanded} onExpandedChange={expand} transitionPhase="expanding" />
      : <TranscriptNoticeCard item={item} expanded={expanded} onExpandedChange={expand} animateAppear={false} />;
  }
  if (item.type === "tool_call") {
    return <ToolCallCard item={item} expanded={expanded} onExpandedChange={expand} animateAppear={false}
      getChildExpanded={getChildExpanded} onChildResize={onChildResize} onChildExpandedChange={onChildExpandedChange} />;
  }
  if (item.type === "compaction") {
    return <CompactedCard item={item} showCost={showNotices} expanded={expanded} onExpandedChange={expand} animateAppear={false} />;
  }
  if (item.type === "thinking") {
    return (
      <ThinkingCard
        item={item}
        isStreaming={item.status === "running"}
        title="Chain of Thought"
        defaultExpanded={item.defaultExpanded ?? (item.status === "running")}
        autoExpandWhileStreaming={true}
        expanded={expanded}
        onExpandedChange={expand}
        animateAppear={false}
      />
    );
  }
  if (item.errorItems || ((item.type === "text" || item.type === "system") && (item.isError || item.status === "error"))) {
    return <TranscriptErrorCard item={item} expanded={expanded} onExpandedChange={expand} />;
  }
  return null;
});

export const ActivitySummaryRow: React.FC<ActivitySummaryRowProps> = memo(({
  item,
  expanded,
  transitionPhase = "idle",
  showNotices = false,
  getChildExpanded,
  onExpandedChange,
  onChildResize,
  onChildExpandedChange,
}) => {
  const rowRef = useRef<HTMLDivElement>(null);
  const headerTrackRef = useRef<HTMLDivElement>(null);
  const headerInnerRef = useRef<HTMLDivElement>(null);
  const bodyClipRef = useRef<HTMLDivElement>(null);
  const bodyTrackRef = useRef<HTMLDivElement>(null);
  const bodyInnerRef = useRef<HTMLDivElement>(null);
  const reduceMotion = usePrefersReducedMotion();
  const [localExpanded, setLocalExpanded] = useState(false);
  const [childExpanded, setChildExpanded] = useState<Map<string, boolean>>(() => new Map());
  const collapseSnapshotRef = useRef<{ items: readonly TranscriptItem[]; summaryOpen?: boolean } | null>(null);
  const collapseSnapshotPhaseRef = useRef<CardsTransitionPhase>("idle");
  if (transitionPhase === "collapsing" && collapseSnapshotPhaseRef.current !== "collapsing") {
    collapseSnapshotRef.current = { items: item.summaryItems ?? [], summaryOpen: item.summaryOpen };
    collapseSnapshotPhaseRef.current = "collapsing";
  }
  const transitionSnapshot = transitionPhase === "collapsing" ? collapseSnapshotRef.current : null;
  useLayoutEffect(() => {
    if (transitionPhase !== "collapsing") {
      collapseSnapshotRef.current = null;
      collapseSnapshotPhaseRef.current = transitionPhase;
    }
  }, [transitionPhase]);
  const isExpanded = expanded ?? localExpanded;

  const items = transitionSnapshot?.items ?? item.summaryItems ?? [];
  const summaryOpen = transitionSnapshot?.summaryOpen ?? item.summaryOpen;
  const animateHeader = !reduceMotion && transitionPhase === "idle";
  const appear = useCardAppear(item.id, item.status === "running", item.timestamp,
    animateHeader ? items[0]?.animateAppear : false);
  // Move the header as one unit; live width and icon updates run independently inside it.
  useLayoutEffect(() => {
    if (!appear) return;
    const animation = headerInnerRef.current?.animate([
      { opacity: 0, transform: "translateY(4px)" },
      { opacity: 1, transform: "none" },
    ], labelMotion);
    return () => animation?.cancel();
  }, [appear]);
  useLayoutEffect(() => {
    if (!animateHeader && appear) headerInnerRef.current?.getAnimations().forEach(animation => animation.cancel());
  }, [animateHeader, appear]);
  const summary = useMemo(
    () => summarizeActivityGroup(items, undefined, { isOpen: summaryOpen }),
    [items, summaryOpen],
  );
  const isGlobalTransition = !reduceMotion && (transitionPhase === "collapsing" || transitionPhase === "expanding");
  const isCollapsingTransition = transitionPhase === "collapsing";
  const keepBodyExpanded = !reduceMotion && transitionPhase === "expanding" && isExpanded;
  // Read the previous commit's value during render but only advance it in a
  // layout effect: mutating a ref while rendering makes React StrictMode's
  // second render see `wasGlobalTransition === false`, so the settled body
  // would replay its own collapse animation after the global one finished.
  const prevGlobalTransitionRef = useRef(isGlobalTransition);
  const wasGlobalTransition = prevGlobalTransitionRef.current;
  useLayoutEffect(() => {
    prevGlobalTransitionRef.current = isGlobalTransition;
  });

  useLayoutEffect(() => {
    if (transitionPhase === "collapsing") setLocalExpanded(false);
  }, [transitionPhase]);

  useLayoutEffect(() => {
    const headerTrack = headerTrackRef.current;
    const headerInner = headerInnerRef.current;
    const bodyClip = bodyClipRef.current;
    const bodyTrack = bodyTrackRef.current;
    const bodyInner = bodyInnerRef.current;
    if (!isGlobalTransition) {
      if (headerTrack) {
        headerTrack.style.height = "";
      }
      if (bodyClip) {
        bodyClip.style.overflow = "";
        bodyClip.style.visibility = "";
        bodyClip.style.opacity = "";
        bodyClip.style.padding = "";
        bodyClip.style.margin = "";
      }
      if (bodyTrack) {
        bodyTrack.style.height = "";
        bodyTrack.style.visibility = "";
        bodyTrack.style.display = "";
        bodyTrack.style.flexDirection = "";
        bodyTrack.style.justifyContent = "";
      }
      return;
    }
    if (!headerTrack || !headerInner || !bodyClip || !bodyTrack || !bodyInner) return;

    return registerCardsTransitionRow({
      root: rowRef.current ?? undefined,
      headerTrack,
      headerInner,
      bodyClip,
      bodyTrack,
      bodyInner,
      collapsing: isCollapsingTransition,
      keepBodyOpen: keepBodyExpanded,
      active: null,
    });
  }, [isGlobalTransition, isCollapsingTransition, keepBodyExpanded]);

  const toggleExpanded = useCallback(() => {
    if (isGlobalTransition) return;
    const next = !isExpanded;
    setLocalExpanded(next);
    onExpandedChange?.(next, rowRef.current ?? undefined);
  }, [isExpanded, isGlobalTransition, onExpandedChange]);

  const handleChildExpanded = useCallback((id: string, next: boolean, card?: HTMLElement) => {
    setChildExpanded(previous => {
      const updated = new Map(previous);
      updated.set(id, next);
      return updated;
    });
    const child = items.find(entry => entry.id === id);
    if (child) onChildExpandedChange?.(child, next, card);
    onChildResize?.(next, card);
  }, [items, onChildExpandedChange, onChildResize]);

  const headerButton = (
    <button
      type="button"
      className="activity-summary-trigger"
      data-testid="activity-summary-trigger"
      onClick={toggleExpanded}
      onMouseDown={(event) => {
        // Match ThinkingCard / ToolCallCard: clicking a summary toggle must not steal composer focus.
        event.preventDefault();
      }}
      aria-expanded={isExpanded}
      aria-busy={summary.isRunning}
    >
      <SummaryLabel icon={summary.icon} text={summary.text} animate={animateHeader} />
      <ChevronRight size={13} className="activity-summary-chevron" aria-hidden="true" />
    </button>
  );

  const renderCards = () => {
    // Global transitions still need to measure the detailed card, but should
    // never load a preview just because all summary bodies are mounted.
    if (!isGlobalTransition && items.length === 1 && items[0].readImage) {
      return <div className="activity-summary-cards">
        <ReadImagePreview image={items[0].readImage} path={items[0].args?.path} />
      </div>;
    }
    // The transition track clips the leading portion of a tall group. Avoid
    // remounting and measuring all those offscreen cards just to clip them again.
    const tailCardLimit = getTransitionTailCardLimit();
    const visibleCards = isGlobalTransition && !keepBodyExpanded && tailCardLimit !== null
      && items.length > tailCardLimit ? items.slice(-tailCardLimit) : items;
    return <div className="activity-summary-cards" data-testid="activity-summary-cards">
      {visibleCards.map((child) => (child.type !== "notice" || isGlobalTransition) && (
        <SummaryChildCard
          key={child.id}
          item={child}
          expanded={childExpanded.get(child.id) ?? getChildExpanded?.(child.id)}
          showNotices={showNotices}
          revealNoticeSeparately={child.type === "notice" && keepBodyExpanded}
          getChildExpanded={getChildExpanded} onChildResize={onChildResize} onChildExpandedChange={onChildExpandedChange}
          onExpandedChange={handleChildExpanded}
        />
      ))}
    </div>;
  };

  return (
    <div
      ref={rowRef}
      inert={isGlobalTransition}
      className={`activity-summary-row${isExpanded ? " expanded" : ""}${summary.isRunning ? " running" : ""}${summary.icon === "error" ? " has-error" : ""}${transitionPhase !== "idle" ? ` ${transitionPhase}` : ""}`}
      data-testid="activity-summary-row"
      data-transition={transitionPhase !== "idle" ? transitionPhase : undefined}
    >
      <div
        ref={headerTrackRef}
        className={isGlobalTransition ? "activity-summary-header-track" : undefined}
        style={isGlobalTransition
          // Clip without fading or promoting the summary to a different raster
          // layer: its label and icon must keep their settled pixel origin.
          ? { width: "100%", minWidth: 0, overflow: "clip", pointerEvents: "none" }
          : { width: "100%", minWidth: 0 }}
      >
        <div
          ref={headerInnerRef}
          style={{
            width: "100%",
            minWidth: 0,
            display: "flex",
            ...(keepBodyExpanded ? { paddingBottom: 8 } : {}),
          }}
        >
          {headerButton}
        </div>
      </div>
      <div
        ref={bodyClipRef}
        className={isGlobalTransition ? "activity-summary-body-clip" : undefined}
        style={isGlobalTransition && !keepBodyExpanded
          // Clip the already-laid-out cards without promoting a separate opacity
          // layer (which shifts glyphs at fractional DPI) and extend the clip
          // box via padding + negative margin so card shadows paint cleanly in
          // both Chromium and Safari/WKWebView without `overflow-clip-margin`.
          ? { width: "100%", minWidth: 0, boxSizing: "content-box", overflow: "clip", pointerEvents: "none" }
          : { width: "100%", minWidth: 0 }}
      >
        <div
          ref={bodyTrackRef}
          data-expanding-tail-id={transitionPhase === "expanding" ? items.at(-1)?.id : undefined}
          className={isGlobalTransition ? "activity-summary-body-track" : undefined}
          style={{ width: "100%", minWidth: 0 }}
        >
          <div ref={bodyInnerRef} style={{ width: "100%", minWidth: 0, flexShrink: 0 }}>
            <CollapsibleCardBody
              expanded={isGlobalTransition ? true : isExpanded}
              durationMs={isGlobalTransition || wasGlobalTransition ? 0 : SUMMARY_DISCLOSURE_DURATION_MS}
              clampToViewport={true}
            >
              {renderCards}
            </CollapsibleCardBody>
          </div>
        </div>
      </div>
    </div>
  );
});

ActivitySummaryRow.displayName = "ActivitySummaryRow";
export default ActivitySummaryRow;
