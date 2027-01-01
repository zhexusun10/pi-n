import React, { useState } from "react";
import { motion, useIsPresent, usePresenceData, useReducedMotion } from "motion/react";
import type { SubmitMessage } from "../../features/conversation/application/submission";
import { PromptBox } from "../ui/chatgpt-prompt-input";
import { MODE_OPTIONS } from "../ui/prompt-input/shared";
import { PiBrandMark } from "../ui/PiBrandMark";
import type { ComposerDrafts } from "../../services/composerDrafts";
import type { LandingGoal } from "../../services/landingDraft";
import { animateUserBubble } from "../../services/messageAnimations";
import { useCompileModeHidden, useHomeTextHidden } from "../../services/displayPreferences";
import type { PlanMode } from "../../types";

interface LandingViewProps {
  goal: string;
  leaving?: boolean;
  setGoal: (val: string) => void;
  onOpenConversation: SubmitMessage;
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
  React.useLayoutEffect(() => goal.flush, [goal]);
  return <LandingView {...props} goal={text} />;
}

const TITLE_EXIT_DURATION = 0.2;
const TITLE_ENTER_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const TITLE_ENTER_DURATION = 0.42;

// The transcript owns the lift and fade, leaving the shared composer
// opaque. Only the opening bubble grows, settling just before the stream.
function animateOpening(composer: HTMLElement) {
  const stream = composer.closest(".main-view-stage")?.querySelector(".workspace-view-wrapper .chat-messages-stream");
  const bubble = stream?.querySelector(".chat-bubble-body");
  if (!stream || !bubble) return;
  stream.animate([
    { transform: "translateY(20px)", opacity: 0 },
    { transform: "none", opacity: 1 },
  ], { duration: 320, easing: "cubic-bezier(0.22, 0.8, 0.32, 1)" });
  animateUserBubble(bubble, "opening");
  // Fade the row only. The existing dots keep their own clock.
  stream.querySelector(".working-indicator")?.animate([{ opacity: 0 }, { opacity: 1 }],
    { delay: 120, duration: 160, easing: "ease-out", fill: "backwards" });
}

export const LandingView: React.FC<LandingViewProps> = React.memo(({
  goal,
  leaving,
  setGoal,
  onOpenConversation,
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
  const hideHomeText = useHomeTextHidden();
  const isPresent = useIsPresent();
  const opening = usePresenceData() === true;
  const [isComposerExpanded, setIsComposerExpanded] = useState(false);
  const titleRef = React.useRef<HTMLDivElement>(null);
  const composerRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    if (!isPresent) return;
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
      const box = composer.getBoundingClientRect();
      const button = send.getBoundingClientRect();
      const inset = input.getBoundingClientRect().right - button.left + gap;
      const offset = (box.width - mode.offsetWidth) / 2 - inset;
      title.style.setProperty("--mode-center-offset", `${offset}px`);
      composer.style.setProperty("--departure-height", `${composer.offsetHeight}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(composer);
    observer.observe(mode);
    observer.observe(send);
    return () => observer.disconnect();
  }, [isPresent]);

  React.useLayoutEffect(() => {
    if (!isPresent && opening && !reduceMotion && composerRef.current) {
      animateOpening(composerRef.current);
    }
  }, [isPresent, opening, reduceMotion]);

  const titleLine = (index: 0 | 1 | 2) => {
    const exit = {
      opacity: 0, y: reduceMotion ? 0 : -16 + index * 4,
      transition: {
        duration: reduceMotion || !opening ? 0 : index === 2 ? 0.16 : 0.18,
        delay: reduceMotion || !opening ? 0 : [0, 0.025, 0.045][index],
        ease: TITLE_ENTER_EASE,
      },
    };
    return {
      initial: reduceMotion ? false as const : { opacity: 0, y: 10 },
      animate: leaving ? exit : { opacity: 1, y: 0 },
      transition: { duration: reduceMotion ? 0 : TITLE_ENTER_DURATION, delay: reduceMotion ? 0 : (index + 1) * 0.06, ease: TITLE_ENTER_EASE },
      exit,
    };
  };
  return (
    <div
      className="landing-screen"
      data-departing={!isPresent && opening || undefined}
      inert={!isPresent}
    >
      <div className="landing-center-content">
        <div className="landing-title-space">
          <div ref={titleRef} className="landing-title-container" hidden={hideHomeText}>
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
                {...titleLine(0)}
              >
                Build Anything
              </motion.p>
              <motion.p
                className="landing-title"
                aria-label="With Pi^n."
                {...titleLine(1)}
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
                  {...titleLine(2)}
                >
                  <span className="landing-subtitle-key">Direct</span> with one pi.
                  {" "}<span className="landing-subtitle-key">Compile</span> into many.
                </motion.p>
              </motion.div>
            </motion.div>
          </div>
        </div>
        <div ref={composerRef} className="landing-composer" style={isPresent ? undefined : { height: "var(--departure-height)" }}>
          {isPresent && <>
          <div className="landing-mode-measure" aria-hidden="true">
            {MODE_OPTIONS.map(({ id, label }) => <span key={id} data-label={label} />)}
          </div>
          <PromptBox
            layoutId="conversation-composer"
            expandDelay={hideHomeText ? 0 : TITLE_EXIT_DURATION}
            onExpandedChange={setIsComposerExpanded}
            repository={repository}
            draftStore={draftStore}
            draftKey={draftKey}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onSubmit={(val, options) => onOpenConversation(val, options)}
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
