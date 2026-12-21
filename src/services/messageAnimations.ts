import { useLayoutEffect, useState } from "react";

export const MESSAGE_FADE_MS = 300;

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
