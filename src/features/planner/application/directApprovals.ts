import type { Approval, GraphOutcome } from "./graphCommands";

/** Claims outlive navigation. A cancelled preflight did not submit anything,
 * while a refused write may only be retried by an explicit user action. */
export function createDirectApprovals() {
  const claims = new Map<string, { sequence: number; status: "pending" | "manual" | "confirmed" }>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const status = (command?: Approval) => {
    if (!command) return;
    const claim = claims.get(command.owner.runId);
    return claim?.sequence === command.draftSequence ? claim.status : "ready";
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    status,
    async submit(command: Approval, retry: boolean, execute: () => Promise<GraphOutcome>,
      settled: () => boolean) {
      if (status(command) !== (retry ? "manual" : "ready")) return false;
      const { runId } = command.owner;
      const claim = { sequence: command.draftSequence, status: "pending" as const };
      claims.set(runId, claim);
      notify();
      let outcome: GraphOutcome = "refused";
      try {
        outcome = await execute();
        return outcome === "accepted";
      } finally {
        if (claims.get(runId) === claim) {
          // A confirmed command can be missing its projection. Keep this
          // sequence consumed until a different proposal replaces it.
          if ((outcome === "skipped" && !retry) || settled()) claims.delete(runId);
          else claims.set(runId, { ...claim, status: outcome === "accepted" ? "confirmed" : "manual" });
          notify();
        }
      }
    },
  };
}
