import { captureDecision, currentObservation, type Decision } from "../../../lib/runCapabilities";
import { ApiRequestError } from "../../../services/apiErrors";
import type { RunControl } from "../../../services/runControls";
import type { Snapshot } from "../../../types";
import { reconcileMissingReceipt, type PublishRunReceipt, type RunReceipt } from "./runPublication";
import { ownsForegroundRun, type ForegroundOwner } from "./foreground";

export type RunOwner = ForegroundOwner & {
  source: Decision;
  connection?: AbortSignal;
  planType: Snapshot["planType"];
};

export function captureRunOwner(view: Snapshot, generation: number, connection?: AbortSignal): RunOwner {
  return { runId: view.runId, generation, connection, source: captureDecision(view, generation), planType: view.planType };
}

export interface RunCommand {
  owner: RunOwner;
  action: string;
  repository?: string;
  startsWork?: boolean;
  send(control: RunControl): Promise<Snapshot>;
}

export type RunCommandResult = RunReceipt | { status: "skipped" | "refused" | "unknown" };

interface DispatchPolicy {
  allowed(view: Snapshot): boolean;
  creating?: boolean;
  beforeSend?(sentAt: number): void;
  afterReceipt?(snapshot: Snapshot): void;
  onConflict?(): void;
}

export interface RunCommandPorts {
  foregroundGeneration: { readonly current: number };
  runNavigation: { readonly pendingId: string | null };
  run(work: () => Promise<boolean>): Promise<boolean>;
  snapshots: {
    capture(): number;
    push(runId: string): void;
    getView(): Snapshot;
    latest(runId: string): Snapshot | undefined;
    isDeleted(runId: string): boolean;
    indicators: { beginLocalWork(token: symbol, runId: string): void; endLocalWork(token: symbol): void };
  };
  requireRepository(repository: string): Promise<void>;
  control: RunControl;
  publishRunReceipt: PublishRunReceipt;
}

/** Recheck ownership at dispatch without refreshing the captured version.
 * Only the server can tell whether an intervening event supersedes a decision.
 * Once dispatched, the original generation still owns its durable response. */
export function createRunExecutor(ports: RunCommandPorts) {
  const { snapshots, run } = ports;
  const current = (owner: RunOwner) => !owner.connection?.aborted && ownsForegroundRun(ports, owner);

  async function execute(command: RunCommand, policy: DispatchPolicy): Promise<RunCommandResult> {
    const { owner, action } = command;
    const eligible = () => {
      if (!current(owner)) return false;
      const view = snapshots.getView();
      if (owner.runId === "" && policy.creating) return view.runId === "";
      return !!owner.source && owner.planType === view.planType &&
        currentObservation(view, snapshots.latest(owner.runId)) && policy.allowed(view);
    };
    if (!eligible()) return { status: "skipped" };
    const { runId } = owner;
    const sentAt = performance.now();
    // The busy/error scope can retire while HTTP is in flight. Its boolean
    // reflects foreground ownership, never the backend acceptance decision.
    let result: RunCommandResult = { status: "refused" };
    await run(async () => {
      const token = command.startsWork ? Symbol(action) : null;
      if (token) snapshots.indicators.beginLocalWork(token, runId);
      try {
        if (command.repository !== undefined) {
          try { await ports.requireRepository(command.repository); }
          catch (error) { if (current(owner)) throw error; }
        }
        if (!eligible()) {
          result = { status: "skipped" };
          return false;
        }
        policy.beforeSend?.(sentAt);
        const since = snapshots.capture();
        const snapshot = await command.send(ports.control).catch(error => {
          const missing = reconcileMissingReceipt(error, snapshots, policy.creating ? undefined : runId);
          if (missing) result = missing;
          else if (error instanceof ApiRequestError && error.status === 409 && current(owner)) {
            policy.onConflict?.();
          }
          throw error;
        });
        result = ports.publishRunReceipt(snapshot, owner, { mode: policy.creating ? "create" : "run", since });
        if (policy.afterReceipt && !snapshots.isDeleted(runId)) policy.afterReceipt(snapshot);
        return true;
      } finally {
        if (token) snapshots.indicators.endLocalWork(token);
      }
    });
    return result;
  }
  return { current, execute };
}
