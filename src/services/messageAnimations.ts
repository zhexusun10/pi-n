import { useLayoutEffect, useState } from "react";

export const MESSAGE_FADE_MS = 300;

/** The first bubble shares the transcript fade. Later messages fade on
 * their own, regardless of whether they start a turn or join a live one. */
export function animateUserBubble(bubble: Element, kind: "opening" | "subsequent") {
  const opening = kind === "opening";
  const transformOrigin = "right bottom";
  return bubble.animate([
    { transformOrigin, transform: opening ? "scale(0.9)" : "scale(0.96)", opacity: opening ? 1 : 0,
      easing: "cubic-bezier(0.22, 0.8, 0.32, 1)" },
    { transformOrigin, transform: opening ? "scale(1.012)" : "scale(1.006)", opacity: 1, offset: 0.68, easing: "ease-in-out" },
    { transformOrigin, transform: "none", opacity: 1 },
  ], { duration: opening ? 280 : 220 });
}

/** User turns animate once per id. Unlike card provenance, the set survives
 * conversation switches so reopening history never replays a sent message. */
const presentedUserTurnIds = new Set<string>();

export function useUserTurnAppear(id: string | undefined, animateAppear?: boolean): boolean {
  const [animate] = useState(() => Boolean(animateAppear) && !!id && !presentedUserTurnIds.has(id));
  // A queued bubble and its inline replacement share the request ID. Claim it
  // on commit, not while rendering a tree React may still discard.
  useLayoutEffect(() => {
    if (id) presentedUserTurnIds.add(id);
  }, [id]);
  return animate;
}
