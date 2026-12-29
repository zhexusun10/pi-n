import type { CommandOpening, WorkbenchSessionRef } from "../../../services/apiContract.generated";
import { throwIfAborted } from "../../../services/requestTimeout";
import type { ApiRequest } from "../../../services/apiTypes";
import { workspaceKey } from "../../../services/workspaceConversations";
import type { PlanMode, ThinkingLevel } from "../../../types";
import { ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import { t } from "../../../i18n";
import { createUuid } from "../../../lib/uuid";
import type { OpeningDisposition } from "../../../lib/openingDisposition";

export function isExpiredSession(error: unknown) {
  return error instanceof ApiRequestError && (
    error.code === "SESSION_NOT_FOUND" || error.code === "SESSION_BINDING_STALE" || error.code === "SESSION_CONTINUITY_LOST"
  );
}

export function sessionProblem(error: unknown) {
  if (isExpiredSession(error)) return t("当前会话已失效，输入已保留。");
  if (!(error instanceof ApiRequestError)) return;
  switch (error.code) {
    case "SESSION_IN_USE": return t("会话暂时繁忙，请稍后重试。");
    case "SESSION_INPUT_CHANGED": return t("会话输入已变化，请检查待处理消息。");
  }
}

export type WorkbenchOpening = CommandOpening & { sessionBinding: string };

export function ownsOpening(ref: WorkbenchSessionRef | undefined, opening: WorkbenchOpening) {
  return ref?.workbenchSessionId === opening.instance && ref.sessionBinding === opening.sessionBinding;
}

type Selection = { mode: PlanMode; model: string; thinkingLevel: ThinkingLevel };
export type SelectionIntent = "speculate" | "select" | "refresh";
type Send = (body: ApiRequest<"workbench_session">, signal: AbortSignal) => Promise<WorkbenchSessionRef | null>;
type Bound = { kind: "open"; ref: WorkbenchSessionRef }
  | { kind: "ready"; ref: WorkbenchSessionRef; selection: string };
type Phase =
  | { kind: "initial" }
  | Bound
  | { kind: "selecting"; previous: Bound }
  | { kind: "claimed" }
  | { kind: "uncertain"; error: Error; displayId?: string };

type Entry = {
  leaseId: string;
  phase: Phase;
  // Only binding changes belong on tail. Each role may start its own Pi
  // before the first selection, but can never submit on a preparation.
  tail: Promise<void>;
  starting: Partial<Record<PlanMode, Promise<void>>>;
  refused?: { opening: WorkbenchOpening; mode: PlanMode };
};

// Startup dialogs need an address during selection, not permission to submit.
function displayId(phase: Phase) {
  switch (phase.kind) {
    case "open": case "ready": return phase.ref.workbenchSessionId;
    case "selecting": return phase.previous.ref.workbenchSessionId;
    case "uncertain": return phase.displayId;
  }
}

/** Browser references only. Pi owns validity, role isolation and input reservation.
 * Each selection must use the binding returned by the preceding write, even
 * when that write completed after a different project or role became visible. */
export class WorkbenchRefs {
  private readonly entries = new Map<string, Entry>();
  // A claimed Home can be displaced by a newer one for the same project.
  // Keep only its release capability until the admission outcome is known.
  private readonly leases = new Set<string>();
  private departed = false;
  private observe?: (ids: readonly string[]) => void;

  watchLeases(observe: (ids: readonly string[]) => void) {
    this.observe = observe;
    this.publishLeases();
    return () => { if (this.observe === observe) this.observe = undefined; };
  }

  private publishLeases() {
    // A delayed browser lock must see only the last published snapshot.
    this.observe?.([...this.leases]);
  }

  private retireLease(id: string) {
    if (this.leases.delete(id)) this.publishLeases();
  }

  private readonly send: Send;
  readonly lifetime: AbortSignal;
  constructor(send: Send, lifetime: AbortSignal) {
    this.send = send;
    this.lifetime = lifetime;
  }

  select(repository: string, selection: Selection, revision: number,
    display: (id: string) => void, intent: SelectionIntent = "select", visible = () => true,
  ): Promise<WorkbenchSessionRef | undefined> {
    const refresh = intent === "refresh";
    const key = workspaceKey(repository);
    if (this.departed) return Promise.reject(new Error(t("会话已切换，请重试。")));
    const entry: Entry = this.available(repository) ?? {
      leaseId: createUuid(), phase: { kind: "initial" }, tail: Promise.resolve(), starting: {},
    };
    this.entries.set(key, entry);
    const desired = JSON.stringify([selection, revision]);
    const task = entry.tail.then(async () => {
      throwIfAborted(this.lifetime);
      if (this.entries.get(key) !== entry || !visible()) return;
      // A synchronous claim may have won since this selection was queued.
      if (entry.phase.kind === "claimed") return;
      if (entry.phase.kind === "uncertain") throw entry.phase.error;
      if (entry.phase.kind === "initial") {
        this.leases.add(entry.leaseId);
        const opened = await this.send({ operation: "open", repository, leaseId: entry.leaseId }, this.lifetime);
        if (!opened) throw new CompletedWithoutResultError();
        entry.phase = { kind: "open", ref: opened };
        // The transport has identified the backend by now. No Pi process
        // can exist until the next write, even if this response was lost.
        if (!this.lifetime.aborted) this.publishLeases();
      }
      throwIfAborted(this.lifetime);
      if (this.entries.get(key) !== entry || !visible()) return;
      const previous = entry.phase;
      if (previous.kind !== "open" && previous.kind !== "ready") return;
      display(previous.ref.workbenchSessionId);
      if (this.entries.get(key) !== entry || entry.phase !== previous) return;
      const mode = selection.mode;
      const starting = entry.starting[mode];
      if (starting) return { starting };
      if (intent === "speculate" && previous.kind === "open") {
        const prepare = this.send({ operation: "prepare", repository, ...previous.ref, ...selection }, this.lifetime);
        // A lost preparation cannot have rotated the binding, but must
        // not cause a second initialization of this role on remount.
        const startup = prepare.then(() => { delete entry.starting[mode]; }, error => {
          if (!hasUnknownOutcome(error) && !(error instanceof CompletedWithoutResultError)) delete entry.starting[mode];
          throw error;
        });
        entry.starting[mode] = startup;
        return { starting: startup };
      }
      if (refresh || previous.kind !== "ready" || previous.selection !== desired) {
        entry.phase = { kind: "selecting", previous };
        const selected = await this.send({ operation: "select", repository, ...previous.ref, ...selection,
          ...(refresh && { refresh: true }) }, this.lifetime);
        if (!selected) throw new CompletedWithoutResultError();
        entry.phase = { kind: "ready", ref: selected, selection: desired };
      }
      if (!this.lifetime.aborted && this.entries.get(key) === entry) return entry.phase.ref;
    });
    entry.tail = task.then(() => {}, error => {
      // The transport already checked its operation receipt. Neither a
      // remount nor a role change may replay an unconfirmed startup write.
      if (hasUnknownOutcome(error) || error instanceof CompletedWithoutResultError) {
        entry.phase = { kind: "uncertain", error, displayId: displayId(entry.phase) };
      } else if (entry.phase.kind === "selecting") {
        entry.phase = entry.phase.previous;
      } else if (entry.phase.kind === "initial") this.retireLease(entry.leaseId);
    });
    return task.then(async result => {
      if (!result || !("starting" in result)) return result;
      await result.starting;
      // Rejoin the binding queue only if this selection is still wanted.
      // A different mode need not wait through this role's startup dialog.
      if (this.available(repository) !== entry || !visible() || this.departed) return;
      return this.select(repository, selection, revision, display, refresh ? "refresh" : "select", visible);
    });
  }

  private available(repository: string) {
    const entry = this.entries.get(workspaceKey(repository));
    return entry?.phase.kind !== "claimed" && !this.lifetime.aborted ? entry : undefined;
  }

  private ready(repository: string, ref: WorkbenchSessionRef) {
    const entry = this.available(repository);
    if (entry?.phase.kind === "ready" && entry.phase.ref === ref) return { entry, phase: entry.phase };
  }

  owns(repository: string, ref: WorkbenchSessionRef) { return !!this.ready(repository, ref); }
  displayId(repository: string) {
    const entry = this.available(repository);
    return entry && displayId(entry.phase);
  }
  refused(repository: string) { return this.available(repository)?.refused; }

  hold(repository: string, ref: WorkbenchSessionRef, mode: PlanMode, opening: WorkbenchOpening) {
    const ready = this.ready(repository, ref);
    if (ready) ready.entry.refused = { mode, opening };
  }

  // Claim synchronously before the provisional view is published. A rejected
  // request may return its reference, never overwrite a newer Home.
  claim(repository: string, ref: WorkbenchSessionRef) {
    const key = workspaceKey(repository);
    const ready = this.ready(repository, ref);
    if (!ready) return;
    const { entry } = ready;
    // The claim object, not the project key, identifies this handoff.
    const claim = { kind: "claimed" } as const;
    entry.phase = claim;
    return {
      settle: (outcome: OpeningDisposition) => {
        if (entry.phase !== claim) return;
        entry.phase = ready.phase;
        if (outcome === "rejected") {
          // Return the same binding, never the old queue. Even a synchronous
          // refusal must fence selects queued immediately before this claim.
          if (this.entries.get(key) === entry) this.entries.set(key, { ...entry, tail: Promise.resolve() });
          else this.release(repository, entry);
          return;
        }
        // Neither an accepted nor an uncertain write can be submitted again.
        // Only the uncertain one still needs a departure capability.
        if (this.entries.get(key) === entry) this.entries.delete(key);
        if (outcome === "accepted") this.retireLease(entry.leaseId);
      },
    };
  }

  forget(repository: string) {
    const key = workspaceKey(repository);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry && entry.phase.kind !== "claimed") this.release(repository, entry);
  }

  // This is a release capability, not an idle lease. There is no heartbeat:
  // a suspended tab and its other projects still own their Pi runtimes.
  leave() {
    this.departed = true;
    this.entries.clear();
    const ids = [...this.leases];
    this.leases.clear();
    this.publishLeases();
    this.abandon(ids);
  }

  reclaimOrphans(ids: string[]) {
    if (!this.departed) this.abandon(ids.filter(id => !this.leases.has(id)));
  }

  private abandon(ids: string[]) {
    if (this.lifetime.aborted) return;
    for (const id of ids) this.retireLease(id);
    for (let i = 0; i < ids.length; i += 256) {
      void this.send({ operation: "abandon", leaseIds: ids.slice(i, i + 256) }, this.lifetime).catch(() => {});
    }
  }

  private release(repository: string, entry: Entry) {
    if (this.lifetime.aborted || this.departed) return;
    // Do not wait for an interactive select after its UI has been removed.
    // An unknown write may also have rotated the last known binding.
    if (entry.phase.kind === "selecting" || entry.phase.kind === "uncertain") return this.abandon([entry.leaseId]);
    void entry.tail.then(async () => {
      if (this.lifetime.aborted || this.departed) return;
      const phase = entry.phase;
      if (phase.kind === "uncertain") return this.abandon([entry.leaseId]);
      if (phase.kind === "open" || phase.kind === "ready") {
        await this.send({ operation: "release", repository, ...phase.ref }, this.lifetime);
      }
      this.retireLease(entry.leaseId);
    }).catch(() => {}); // Never retry an unconfirmed write against another backend.
  }
}
