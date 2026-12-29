import React, { useLayoutEffect, useRef } from "react";
import { animateUserBubble, useUserTurnAppear } from "../services/messageAnimations";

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

    // Leave the queue actions, status and scroll anchor outside the transform.
    const bubble = row.querySelector(".chat-bubble-body");
    if (!bubble) return;
    const entrance = animateUserBubble(bubble, "subsequent");
    return () => entrance.cancel();
  }, [appear]);

  return <div ref={rowRef} className={className}>{children}</div>;
});
