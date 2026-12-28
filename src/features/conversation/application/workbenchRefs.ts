import type { CommandOpening, WorkbenchSessionRef } from "../../../services/apiContract.generated";
import type { ApiRequest } from "../../../services/apiTypes";
import { workspaceKey } from "../../../services/workspaceConversations";
import type { PlanMode, ThinkingLevel } from "../../../types";
import { ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import { t } from "../../../i18n";
import { createUuid } from "../../../lib/uuid";

export function sessionProblem(error: unknown) {
  if (!(error instanceof ApiRequestError)) return;
  switch (error.code) {
    case "SESSION_NOT_FOUND":
    case "SESSION_BINDING_STALE":
    case "SESSION_CONTINUITY_LOST": return t("当前会话已失效，输入已保留。");
    case "SESSION_IN_USE": return t("会话暂时繁忙，请稍后重试。");
    case "SESSION_INPUT_CHANGED": return t("会话输入已变化，请检查待处理消息。");
  }
}

export type WorkbenchOpening = CommandOpening & { sessionBinding: string };

export function ownsOpening(ref: WorkbenchSessionRef | undefined, opening: WorkbenchOpening) {
  return ref?.workbenchSessionId === opening.instance && ref.sessionBinding === opening.sessionBinding;
}

type Selection = { mode: PlanMode; model: string; thinkingLevel: ThinkingLevel };
type Send = (body: ApiRequest<"workbench_session">, signal: AbortSignal) => Promise<WorkbenchSessionRef | null>;
type Entry = {
  leaseId: string;
  ref?: WorkbenchSessionRef;
  selected?: string;
  selecting?: boolean;
  claim?: symbol;
  tail: Promise<void>;
  refused?: { opening: WorkbenchOpening; mode: PlanMode };
  uncertain?: Error;
};

/** Browser references only. Pi owns validity, role isolation and input reservation.
 * Each selection must use the binding returned by the preceding write, even
 * when that write completed after a different project or role became visible. */
export class WorkbenchRefs {
  private readonly entries = new Map<string, Entry>();
  // A claimed Home can be displaced by a newer one for the same project.
  // Keep only its release capability until the admission outcome is known.
  private readonly leases = new Set<string>();
  private departed = false;

  private readonly send: Send;
  readonly lifetime: AbortSignal;
  constructor(send: Send, lifetime: AbortSignal) {
    this.send = send;
    this.lifetime = lifetime;
  }

  select(repository: string, selection: Selection, revision: number,
    display: (id: string) => void, refresh = false, visible = () => true) {
    const key = workspaceKey(repository);
    if (this.departed) return Promise.reject(new Error(t("会话已切换，请重试。")));
    const entry: Entry = this.available(repository) ?? { leaseId: createUuid(), tail: Promise.resolve() };
    this.entries.set(key, entry);
    const desired = JSON.stringify([selection, revision]);
    const task = entry.tail.then(async () => {
      this.lifetime.throwIfAborted();
      if (this.entries.get(key) !== entry || !visible()) return;
      if (entry.uncertain) throw entry.uncertain;
      if (!entry.ref) {
        this.leases.add(entry.leaseId);
        const opened = await this.send({ operation: "open", repository, leaseId: entry.leaseId }, this.lifetime);
        if (!opened) throw new Error("Missing workbench identity");
        entry.ref = opened;
      }
      this.lifetime.throwIfAborted();
      if (this.entries.get(key) !== entry || !visible()) return;
      // session_start may require a UI answer before select can return.
      display(entry.ref.workbenchSessionId);
      if (refresh || entry.selected !== desired) {
        entry.selecting = true;
        try {
          const selected = await this.send({ operation: "select", repository, ...entry.ref, ...selection,
            ...(refresh && { refresh: true }) }, this.lifetime);
          if (!selected) throw new Error("Missing workbench selection");
          entry.ref = selected;
          entry.selected = desired;
        } finally { entry.selecting = false; }
      }
      if (!this.lifetime.aborted && this.entries.get(key) === entry) return entry.ref;
    });
    entry.tail = task.then(() => {}, error => {
      // The transport already checked its operation receipt. Neither a
      // remount nor a role change may replay an unconfirmed startup write.
      if (hasUnknownOutcome(error) || error instanceof CompletedWithoutResultError) entry.uncertain = error;
    });
    return task;
  }

  private available(repository: string) {
    const entry = this.entries.get(workspaceKey(repository));
    return !entry?.claim && !this.lifetime.aborted ? entry : undefined;
  }

  owns(repository: string, ref: WorkbenchSessionRef) { return this.available(repository)?.ref === ref; }
  displayId(repository: string) { return this.available(repository)?.ref?.workbenchSessionId; }
  refused(repository: string) { return this.available(repository)?.refused; }

  hold(repository: string, ref: WorkbenchSessionRef, mode: PlanMode, opening: WorkbenchOpening) {
    const entry = this.available(repository);
    if (entry?.ref === ref) entry.refused = { mode, opening };
  }

  // Claim synchronously before the provisional view is published. A rejected
  // request may return its reference, never overwrite a newer Home.
  claim(repository: string, ref: WorkbenchSessionRef) {
    const key = workspaceKey(repository);
    const entry = this.available(repository);
    if (!entry?.selected || entry.ref !== ref || entry.uncertain) return;
    // Retain the identity of the claim, not just an empty slot. A later
    // send can itself complete (or the project be removed) before refusal.
    const token = Symbol();
    entry.claim = token;
    return {
      reject: () => {
        if (entry.claim !== token || this.lifetime.aborted) return;
        entry.claim = undefined;
        if (this.entries.get(key) !== entry) this.release(repository, entry);
      },
      finish: (confirmed = true) => {
        if (entry.claim !== token) return;
        entry.claim = undefined;
        if (confirmed) this.leases.delete(entry.leaseId);
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    };
  }

  forget(repository: string) {
    const key = workspaceKey(repository);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry && !entry.claim) this.release(repository, entry);
  }

  // This is a release capability, not an idle lease. There is no heartbeat:
  // a suspended tab and its other projects still own their Pi runtimes.
  leave() {
    this.departed = true;
    this.entries.clear();
    this.abandon([...this.leases]);
  }

  private abandon(ids: string[]) {
    if (this.lifetime.aborted) return;
    for (const id of ids) this.leases.delete(id);
    for (let i = 0; i < ids.length; i += 256) {
      void this.send({ operation: "abandon", leaseIds: ids.slice(i, i + 256) }, this.lifetime).catch(() => {});
    }
  }

  private release(repository: string, entry: Entry) {
    if (this.lifetime.aborted || this.departed) return;
    // Do not wait for an interactive select after its UI has been removed.
    // An unknown write may also have rotated the last known binding.
    if (entry.selecting || entry.uncertain) return this.abandon([entry.leaseId]);
    void entry.tail.then(async () => {
      if (this.lifetime.aborted || this.departed) return;
      if (entry.uncertain) return this.abandon([entry.leaseId]);
      if (entry.ref) await this.send({ operation: "release", repository, ...entry.ref }, this.lifetime);
      this.leases.delete(entry.leaseId);
    }).catch(() => {}); // Never retry an unconfirmed write against another backend.
  }
}
