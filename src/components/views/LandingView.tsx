import React, { useState } from "react";
import { t } from "../../i18n";
import { motion, useIsPresent, usePresenceData, useReducedMotion } from "motion/react";
import type { SubmitMessage } from "../../features/conversation/application/submission";
import { PromptBox } from "../ui/chatgpt-prompt-input";
import { MODE_OPTIONS } from "../ui/prompt-input/shared";
import { PiBrandMark } from "../ui/PiBrandMark";
import type { ComposerDrafts } from "../../services/composerDrafts";
import type { LandingGoal } from "../../services/landingDraft";
import { useCompileModeHidden } from "../../services/displayPreferences";
import type { PlanMode } from "../../types";

interface LandingViewProps {
  goal: string;
  leaving?: boolean;
  onDismissUnknown?: () => void;
  setGoal: (val: string) => void;
  onPlanGoal: SubmitMessage;
  isBusy: boolean;
  planMode?: PlanMode;
  onPlanModeChange?: (mode: PlanMode) => void;
  isWorking?: boolean;
  onInterrupt?: () => void;
  repository?: string;
  draftStore?: ComposerDrafts;
  draftKey?: string;
}

export function SessionLandingView({ goal, ...props }: Omit<LandingViewProps, "goal"> & { goal: LandingGoal }) {
  const text = React.useSyncExternalStore(goal.subscribe, goal.getSnapshot, goal.getSnapshot);
  const unknown = React.useSyncExternalStore(goal.subscribe, goal.deliveryUnknown, goal.deliveryUnknown);
  React.useLayoutEffect(() => goal.flush, [goal]);
  return <LandingView {...props} goal={text} onDismissUnknown={unknown ? goal.dismissUnknown : undefined} />;
}

const TITLE_EXIT_DURATION = 0.2;
const TITLE_ENTER_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const TITLE_ENTER_DURATION = 0.42;

export const LandingView: React.FC<LandingViewProps> = React.memo(({
  goal,
  leaving,
  onDismissUnknown,
  setGoal,
  onPlanGoal,
  isBusy,
  planMode,
  onPlanModeChange,
  isWorking,
  onInterrupt,
  repository,
  draftStore,
  draftKey,
}) => {
  const reduceMotion = useReducedMotion();
  const hideCompileMode = useCompileModeHidden();
  const isPresent = useIsPresent();
  const opening = usePresenceData() === true;
  const [isComposerExpanded, setIsComposerExpanded] = useState(false);
  const titleRef = React.useRef<HTMLDivElement>(null);
  const composerRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const title = titleRef.current;
    const composer = composerRef.current;
    const mode = composer?.querySelector<HTMLElement>(".landing-mode-measure");
    const send = composer?.querySelector(".prompt-box-send-btn");
    const actions = send?.closest(".prompt-box-right-actions");
    const input = send?.closest(".prompt-box-container");
    if (!title || !composer || !mode || !send || !actions || !input) return;

    // Anchor to the switch's natural position even when the switch is absent.
    const align = () => {
      const gap = parseFloat(getComputedStyle(actions).columnGap);
      const inset = input.getBoundingClientRect().right - send.getBoundingClientRect().left + gap;
      const offset = (composer.getBoundingClientRect().width - mode.offsetWidth) / 2 - inset;
      title.style.setProperty("--mode-center-offset", `${offset}px`);
      composer.style.setProperty("--departure-height", `${composer.offsetHeight}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(composer);
    observer.observe(mode);
    observer.observe(send);
    return () => {
      observer.disconnect();
      title.style.removeProperty("--mode-center-offset");
    };
  }, []);

  // The outgoing title retains only the composer's measured space. Move
  // the real opening card, never a duplicate layer or an interactive copy.
  React.useLayoutEffect(() => {
    if (isPresent || !opening || reduceMotion) return;
    const composer = composerRef.current;
    const card = composer?.closest(".main-view-stage")?.querySelector<HTMLElement>(
      ".workspace-view-wrapper .chat-user-message-card-wrapper");
    if (!composer || !card) return;
    const from = composer.getBoundingClientRect();
    const to = card.getBoundingClientRect();
    const x = Math.min(0, from.left + (from.width - to.width) / 2 - to.left);
    const y = Math.max(0, from.top - to.bottom);
    card.animate([
      { transform: `translate3d(${x}px, ${y}px, 0) scale(.98)` },
      { transform: "none" },
    ], { duration: 360, easing: "cubic-bezier(0.22, 0.8, 0.32, 1)" });
  }, [isPresent, opening, reduceMotion]);

  const lineInitial = reduceMotion ? false : { opacity: 0, y: 10 };
  const lineAnimate = { opacity: 1, y: 0 };
  return (
    <div
      className="landing-screen"
      data-departing={!isPresent && opening || undefined}
      inert={!isPresent}
    >
      <div className="landing-center-content">
        <motion.div className="landing-title-space"
          animate={{ opacity: leaving ? 0 : 1, y: leaving && !reduceMotion ? -12 : 0 }}
          exit={{ opacity: 0, y: reduceMotion ? 0 : -12 }}
          transition={{ duration: reduceMotion || (!isPresent && !opening) ? 0 : 0.16, ease: TITLE_ENTER_EASE }}>
          <div ref={titleRef} className="landing-title-container">
            <motion.div
              className="landing-title-copy"
              initial={false}
              animate={{
                opacity: isComposerExpanded ? 0 : 1,
                y: reduceMotion || !isComposerExpanded ? 0 : -14,
                visibility: isComposerExpanded ? "hidden" : "visible",
              }}
              transition={{
                opacity: { duration: reduceMotion ? 0 : TITLE_EXIT_DURATION },
                y: { duration: reduceMotion ? 0 : TITLE_EXIT_DURATION },
                visibility: { duration: 0, delay: !reduceMotion && isComposerExpanded ? TITLE_EXIT_DURATION : 0 },
              }}
            >
              <motion.p
                className="landing-title"
                initial={lineInitial}
                animate={lineAnimate}
                transition={{ duration: reduceMotion ? 0 : TITLE_ENTER_DURATION, delay: reduceMotion ? 0 : 0.06, ease: TITLE_ENTER_EASE }}
              >
                Build Anything
              </motion.p>
              <motion.p
                className="landing-title"
                aria-label="With Pi^n."
                initial={lineInitial}
                animate={lineAnimate}
                transition={{ duration: reduceMotion ? 0 : TITLE_ENTER_DURATION, delay: reduceMotion ? 0 : 0.12, ease: TITLE_ENTER_EASE }}
              >
                With{" "}
                <PiBrandMark monochrome className="landing-brand-mark" />
                .
              </motion.p>
              {/* Collapse only the height so both title lines keep their original horizontal anchor. */}
              <motion.div
                aria-hidden={hideCompileMode || undefined}
                initial={false}
                animate={{
                  height: hideCompileMode ? 0 : "auto",
                  opacity: hideCompileMode ? 0 : 1,
                  visibility: hideCompileMode ? "hidden" : "visible",
                }}
                transition={{
                  height: { duration: reduceMotion ? 0 : 0.36, ease: TITLE_ENTER_EASE },
                  opacity: { duration: reduceMotion ? 0 : TITLE_EXIT_DURATION },
                  visibility: { duration: 0, delay: !reduceMotion && hideCompileMode ? TITLE_EXIT_DURATION : 0 },
                }}
              >
                <motion.p
                  className="landing-subtitle"
                  initial={lineInitial}
                  animate={lineAnimate}
                  transition={{ duration: reduceMotion ? 0 : TITLE_ENTER_DURATION, delay: reduceMotion ? 0 : 0.18, ease: TITLE_ENTER_EASE }}
                >
                  <span className="landing-subtitle-key">Direct</span> with one pi.
                  {" "}<span className="landing-subtitle-key">Compile</span> into many.
                </motion.p>
              </motion.div>
            </motion.div>
          </div>
        </motion.div>
        <div ref={composerRef} className="landing-composer" style={isPresent ? undefined : { height: "var(--departure-height)" }}>
          {isPresent && <>
          <div className="landing-mode-measure" aria-hidden="true">
            {MODE_OPTIONS.map(({ id, label }) => <span key={id} data-label={label} />)}
          </div>
          {onDismissUnknown && <div role="alert" className="landing-delivery-warning">
            {t("送达状态未知；请检查对话后再重试")}
            <button type="button" aria-label={t("关闭错误提示")} onClick={onDismissUnknown}>×</button>
          </div>}
          <PromptBox
            layoutId="conversation-composer"
            expandDelay={TITLE_EXIT_DURATION}
            onExpandedChange={setIsComposerExpanded}
            repository={repository}
            draftStore={draftStore}
            draftKey={draftKey}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onSubmit={(val, options) => onPlanGoal(val, options)}
            isBusy={isBusy}
            isWorking={isWorking}
            onInterrupt={onInterrupt}
            planMode={planMode}
            onPlanModeChange={hideCompileMode ? undefined : onPlanModeChange}
            placeholder=""
          />
          </>}
        </div>
      </div>
    </div>
  );
});

LandingView.displayName = "LandingView";
