import React, { useLayoutEffect, useRef } from "react";
import { MESSAGE_FADE_MS, useUserTurnAppear } from "../services/messageAnimations";

/** One-shot entrance for a user turn that was just sent or appended. */
export const AnimatedUserTurn = React.memo(function AnimatedUserTurn({ id, animateAppear, className, children }: {
  id: string; animateAppear?: boolean; className: string; children: React.ReactNode;
}) {
  const appear = useUserTurnAppear(id, animateAppear);
  const rowRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!appear || !row || row.closest(".conversation-preparing") ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // The viewport already follows the new row. Moving the bubble as well
    // makes it drift against the pinned Working indicator.
    const entrance = row.querySelector(".chat-bubble-body")?.animate(
      { opacity: [0, 1] },
      { duration: MESSAGE_FADE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    return () => entrance?.cancel();
  }, [appear]);

  return <div ref={rowRef} className={className}>{children}</div>;
});
