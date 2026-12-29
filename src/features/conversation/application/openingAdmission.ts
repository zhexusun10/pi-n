import type { OpeningDisposition } from "../../../lib/openingDisposition";
import type { WorkbenchRefs } from "./workbenchRefs";
import type { claimOpeningDraft } from "./openingDraft";

/** One submission can own a Home binding, a draft, both or neither.
 * Interpret only this operation's admission evidence. The Run composer
 * owns draft promotion, and Pi owns actual input delivery. */
export function openingAdmission(
  binding: ReturnType<WorkbenchRefs["claim"]>,
  draft: ReturnType<typeof claimOpeningDraft> | undefined,
  fallback: () => string,
  failureDisposition: (error: unknown) => OpeningDisposition,
) {
  let state: "local" | "pending" | OpeningDisposition = "local";
  let finished = false;

  function decide(outcome: OpeningDisposition) {
    if (state === "local" || state === "pending") {
      state = outcome;
      binding?.settle(outcome);
    }
    return state;
  }

  return {
    dispatch() {
      if (state !== "local") throw new Error("Opening already dispatched");
      state = "pending";
      return () => decide("accepted");
    },
    fail(error: unknown) {
      if (state === "local") return decide("rejected");
      if (state !== "pending") return state;
      const outcome = failureDisposition(error);
      // Until the operation closes, a checked receipt may still resolve a
      // transport loss. Never retry the write or infer a Run from the view.
      return outcome === "unknown" ? outcome : decide(outcome);
    },
    finish() {
      if (finished) return;
      finished = true;
      // A local cancellation sent nothing. Silence after dispatch proves nothing.
      const outcome = decide(state === "local" ? "rejected" : "unknown");
      draft?.settle(outcome, outcome === "rejected" ? fallback() : undefined);
    },
  };
}
