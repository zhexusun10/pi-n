import type { ScrollOperation } from "../../../services/scrollLifecycle";
import { t } from "../../../i18n";
import React, { useRef, useEffect, useLayoutEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { isTranscriptPinned, notifyTranscriptContentGrowth } from "../../../services/transcriptScroll";
import { quantizeTransitionStep, scrollPixelStep } from "../../../services/pixelQuantization";
import { AnimatedDisclosure } from "../../AnimatedDisclosure";
import { formatTimeTookDuration } from "../../ExecutionTimeTook";

const WORKING_INDICATOR_HEIGHT = 24;
const WORKING_INDICATOR_DURATION_MS = 200;
const BACKGROUND_WAIT_LABEL = "Waiting background task…";

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

/** Clip the outer container to a device-pixel-quantized height while keeping
 * the inner indicator fixed-height and anchored to the stationary edge,
 * so text never drifts across a two-stage height/margin inflection and the
 * outer layout box never toggles a compositor layer on animation end. */
function applyWorkingIndicatorFrame(
  element: HTMLDivElement,
  inner: HTMLDivElement | null,
  totalHeight: number,
  progress: number,
) {
  element.style.height = `${totalHeight}px`;
  element.style.overflow = "hidden";
  if (inner) {
    inner.style.opacity = String(progress);
    inner.style.transform = progress < 1 ? `translateX(${(-4 * (1 - progress)).toFixed(2)}px)` : "";
  }
}

function clearWorkingIndicatorStyles(element: HTMLDivElement, inner: HTMLDivElement | null) {
  element.style.height = "";
  element.style.overflow = "";
  element.style.justifyContent = "";
  if (inner) {
    inner.style.opacity = "";
    inner.style.transform = "";
  }
}

function WorkingDots({ fade }: { fade?: { duration: number } }) {
  return <motion.span className="working-indicator-dots"
    variants={fade && { leave: { opacity: 0, transition: fade } }}>
    <span className="working-indicator-dot">.</span>
    <span className="working-indicator-dot">.</span>
    <span className="working-indicator-dot">.</span>
  </motion.span>;
}

function RevealedWords({ text, reduceMotion, dots }: { text: string; reduceMotion: boolean; dots?: boolean }) {
  const words = text.split(" ");
  return <span className="worked-indicator-words">
    {words.map((word, index) => (
      <motion.span key={index} initial={{ opacity: 0 }} animate={{ opacity: 1 }}
        transition={{ duration: reduceMotion ? 0 : 0.18, delay: reduceMotion ? 0 : index * 0.05, ease: "easeOut" }}>
        {index ? ` ${word}` : word}
        {dots && index === words.length - 1 && <WorkingDots />}
      </motion.span>
    ))}
  </span>;
}

/** Keep W fixed across Working ↔ Waiting, and Work fixed across Working → Worked. */
function WorkingLabel({ text, completed, reduceMotion }: {
  text: string; completed: boolean; reduceMotion: boolean;
}) {
  const base = text.replace(/(?:…|\.\.\.)$/, "");
  const waiting = text === BACKGROUND_WAIT_LABEL;
  const startsWithW = waiting || base === "Working";
  const lastSharedW = useRef(startsWithW);
  useLayoutEffect(() => { if (!completed) lastSharedW.current = startsWithW; }, [completed, startsWithW]);
  const sharedW = completed ? lastSharedW.current : startsWithW;
  const suffix = sharedW ? base.slice("Work".length) : base;
  const fade = { duration: reduceMotion ? 0 : 0.14 };
  // Fade the dots first, then “ork” and “ing” together one word beat later.
  const wordVariants = { leave: { opacity: 0, transition: { ...fade, delay: reduceMotion ? 0 : 0.05 } } };
  return <span className="working-indicator-label">
    {sharedW && <span className="working-indicator-prefix">W</span>}
    <AnimatePresence initial={false} mode="wait">
      {waiting ? (
        <motion.span key="waiting" exit={{ opacity: 0 }} transition={fade}>
          <RevealedWords text={base.slice(1)} reduceMotion={reduceMotion} dots />
        </motion.span>
      ) : (
        <motion.span key="work" className="working-indicator-active" initial={{ opacity: 0 }}
          animate={{ opacity: 1 }} exit="leave" transition={fade}>
          {sharedW && <motion.span variants={wordVariants}>ork</motion.span>}
          <span className="working-indicator-tail">
            <AnimatePresence initial={false}>
              {completed ? (
                <motion.span key="elapsed">
                  <RevealedWords text={suffix} reduceMotion={reduceMotion} />
                </motion.span>
              ) : (
                <motion.span key="active" className="working-indicator-active" exit={{ opacity: 0 }} transition={fade}>
                  <motion.span variants={wordVariants}>{suffix}</motion.span>
                  {text !== base && <WorkingDots fade={fade} />}
                </motion.span>
              )}
            </AnimatePresence>
          </span>
        </motion.span>
      )}
    </AnimatePresence>
  </span>;
}

interface WorkspaceDetailsPanelProps {
  /** Controlled by the workbench so at most one footer disclosure is expanded. */
  open: boolean;
  onToggle: () => void;
  showWorking?: boolean;
  /** Elapsed time of the most recent settled turn, never the session total. */
  turnDurationMs?: number;
  /** Reserve the full row on follow-up send. */
  workingInPlace?: boolean;
  /** Keep an existing row until its replacement reply has been laid out. */
  holdWorkingForReply?: boolean;
  compacting?: boolean;
  waitingForBackgroundJobs?: boolean;
  /** Overrides the generic Working label for a known lifecycle phase. */
  workingLabel?: string;
  /** Defaults to the node wording. */
  label?: string;
  summaryAction?: React.ReactNode;
  children: React.ReactNode;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  beginScroll: (suppress: boolean) => ScrollOperation;
}

export const WorkspaceDetailsPanel: React.FC<WorkspaceDetailsPanelProps> = ({
  open,
  onToggle,
  showWorking = false,
  turnDurationMs,
  workingInPlace = false,
  holdWorkingForReply = false,
  compacting,
  waitingForBackgroundJobs,
  workingLabel,
  label,
  summaryAction,
  children,
  scrollContainerRef,
  beginScroll,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const workingRef = useRef<HTMLDivElement>(null);
  const workingInnerRef = useRef<HTMLDivElement>(null);
  const workingRafRef = useRef<number | null>(null);
  const reduceMotion = useReducedMotion();
  const wasWorking = useRef(showWorking);
  const working = showWorking || (holdWorkingForReply && wasWorking.current);
  // Keep the same 24px slot mounted across Working → Worked and the next send.
  const visible = working || turnDurationMs != null;
  const [rendered, setRendered] = useState(visible);
  const prevVisibleRef = useRef(visible);
  const workingProgressRef = useRef(visible ? 1 : 0);
  const workingTotalRef = useRef(visible ? WORKING_INDICATOR_HEIGHT : 0);

  const workingText = compacting ? "Compacting…" : waitingForBackgroundJobs ? BACKGROUND_WAIT_LABEL : (workingLabel ?? "Working…");
  const elapsed = !working && turnDurationMs != null
    ? `Worked for ${turnDurationMs < 1000 ? "<1s" : formatTimeTookDuration(turnDurationMs)}` : undefined;
  const lastLabelRef = useRef({ text: workingText, completed: false });
  if (visible) lastLabelRef.current = { text: elapsed ?? workingText, completed: elapsed != null };
  const statusLabel = lastLabelRef.current;

  if (visible && !rendered) setRendered(true);

  // A final reply can replace the waiting row in the same paint. Measure the
  // last laid-out position in the column, independent of viewport scrolling.
  const waitingTopRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!visible || reduceMotion || !panel?.parentElement) return;
    waitingTopRef.current = null;
    const observer = new ResizeObserver(() => { waitingTopRef.current = panel.offsetTop; });
    observer.observe(panel.parentElement);
    return () => observer.disconnect();
  }, [visible, reduceMotion]);

  useEffect(() => () => {
    if (workingRafRef.current !== null) {
      cancelAnimationFrame(workingRafRef.current);
      workingRafRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    // A follow-up replaces the elapsed label in the same slot. Replay the
    // horizontal entrance without collapsing the reserved height.
    const replacingElapsed = working && !wasWorking.current && prevVisibleRef.current && workingInPlace;
    wasWorking.current = working;
    if (!reduceMotion && visible === prevVisibleRef.current && !replacingElapsed) return;
    if (workingRafRef.current !== null) {
      cancelAnimationFrame(workingRafRef.current);
      workingRafRef.current = null;
    }
    prevVisibleRef.current = visible;

    const element = workingRef.current;
    const targetProgress = visible ? 1 : 0;
    const targetTotal = visible ? WORKING_INDICATOR_HEIGHT : 0;
    if (reduceMotion || !element) {
      workingProgressRef.current = targetProgress;
      workingTotalRef.current = targetTotal;
      if (element) clearWorkingIndicatorStyles(element, workingInnerRef.current);
      if (!visible) setRendered(false);
      return;
    }

    const inPlaceReveal = visible && workingInPlace;
    // Only animate space the reply didn't already take. Otherwise the footer
    // overshoots, or a bottom-pinned transcript pulls the reply back down.
    const panel = panelRef.current;
    const growth = !visible && panel && waitingTopRef.current !== null
      ? Math.max(0, panel.offsetTop - waitingTopRef.current) : 0;
    const startTotal = inPlaceReveal ? targetTotal : Math.max(0, workingTotalRef.current - growth);
    workingTotalRef.current = startTotal;
    if (!visible && startTotal === 0) {
      workingProgressRef.current = 0;
      setRendered(false);
      return;
    }
    const scroll = scrollContainerRef?.current;
    const pinned = !visible && scroll && isTranscriptPinned(scroll) && scroll.scrollHeight > scroll.clientHeight;
    element.style.justifyContent = visible || pinned ? "" : "flex-start";
    const startProgress = replacingElapsed || (growth > 0 && startTotal < WORKING_INDICATOR_HEIGHT) ? 0 : workingProgressRef.current;
    const distance = inPlaceReveal ? 1 - startProgress : Math.abs(targetTotal - startTotal) / WORKING_INDICATOR_HEIGHT;
    const duration = Math.max(60, Math.round(WORKING_INDICATOR_DURATION_MS * distance));
    applyWorkingIndicatorFrame(element, workingInnerRef.current, startTotal, startProgress);
    notifyTranscriptContentGrowth(panelRef.current, { syncOnly: true });

    let startTime: number | null = null;
    const step = (now: number) => {
      if (startTime === null) startTime = now - 16;
      const t = duration > 0 ? Math.min(1, Math.max(0, now - startTime) / duration) : 1;
      const eased = easeOutCubic(t);
      const progress = startProgress + (targetProgress - startProgress) * eased;
      // Fade the label ahead of the closing edge so it isn't visibly cut off.
      const heightProgress = visible ? eased : t * t * (3 - 2 * t);
      const total = inPlaceReveal || t >= 1
        ? targetTotal
        : Math.max(0, Math.round(startTotal + quantizeTransitionStep(targetTotal - startTotal, heightProgress, scrollPixelStep(), !visible)));
      const totalChanged = total !== workingTotalRef.current;
      workingProgressRef.current = progress;
      workingTotalRef.current = total;
      if (t < 1) {
        applyWorkingIndicatorFrame(element, workingInnerRef.current, total, progress);
        if (totalChanged) notifyTranscriptContentGrowth(panelRef.current, { syncOnly: true });
        workingRafRef.current = requestAnimationFrame(step);
      } else {
        workingRafRef.current = null;
        if (visible) {
          clearWorkingIndicatorStyles(element, workingInnerRef.current);
          if (totalChanged) notifyTranscriptContentGrowth(panelRef.current, { syncOnly: true });
        } else {
          applyWorkingIndicatorFrame(element, workingInnerRef.current, 0, 0);
          if (totalChanged) notifyTranscriptContentGrowth(panelRef.current, { syncOnly: true });
          setRendered(false);
        }
      }
    };
    workingRafRef.current = requestAnimationFrame(step);
  }, [visible, working, reduceMotion, workingInPlace, scrollContainerRef]);

  return (
    <div ref={panelRef} className={`workspace-details ${open ? "open" : ""}`} data-working={working || undefined}>
      {rendered && (
        <div
          ref={workingRef}
          className={statusLabel.completed ? "worked-indicator" : "working-indicator"}
          role="status"
          aria-live="polite"
          aria-label={statusLabel.text}
        >
          <div ref={workingInnerRef} className="working-indicator-inner" aria-hidden="true">
            <WorkingLabel {...statusLabel} reduceMotion={Boolean(reduceMotion)} />
          </div>
        </div>
      )}
      <div className="workspace-details-summary">
        <button
          type="button"
          className="workspace-details-trigger"
          onClick={onToggle}
          aria-expanded={open}
        >
          <span>{label ?? t("工作区与会话信息")}</span>
          <ChevronRight size={12} className={`workspace-details-chevron ${open ? "open" : ""}`} />
        </button>
        {summaryAction}
      </div>

      <AnimatedDisclosure
        open={open}
        panelRef={panelRef}
        scrollContainerRef={scrollContainerRef}
        beginScroll={beginScroll}
      >
        <div className="workspace-details-body">{children}</div>
      </AnimatedDisclosure>
    </div>
  );
};
