import { sameVisit } from "../../../lib/runCapabilities";
import { recoveryTarget } from "../../../services/snapshotOrdering";
import type { RunControl } from "../../../services/runControls";
import type { Snapshot } from "../../../types";
import { nodeRecoveryAllowed } from "../domain/nodeRecovery";
import { captureRunOwner, createRunExecutor, type RunCommandPorts } from "./runCommands";

/** Capture the clicked node and its recovery version before any workspace
 * check. The backend still validates the current writer at commit. */
export function captureNodeRecovery(view: Snapshot, node: string | undefined, generation: number,
  fallbackRepository: string, connection?: AbortSignal) {
  const owner = captureRunOwner(view, generation, connection);
  if (!owner.source || !node || !Object.hasOwn(view.nodes, node) || !nodeRecoveryAllowed(view, view.nodes[node])) return;
  const target = recoveryTarget(view);
  return {
    owner, node, action: "resume_node" as const, startsWork: true,
    repository: view.config?.repository || fallbackRepository,
    send: (control: RunControl) => control("resume_node", { ...target, node }),
  };
}

export type NodeRecovery = NonNullable<ReturnType<typeof captureNodeRecovery>>;

export function createNodeExecutor(ports: RunCommandPorts) {
  const { current, execute } = createRunExecutor(ports);
  return {
    current,
    execute(command: NodeRecovery) {
      return execute(command, {
        allowed(view) {
          // A rename or unrelated progress need not cancel Continue. Rust
          // checks the original recoverySequence against the intervening events.
          if (!sameVisit(command.owner.source, view, ports.foregroundGeneration.current)) return false;
          // A held foreground view and the latest poll can have the same
          // event cursor, even after a live host or recovery grant is lost.
          const latest = ports.snapshots.latest(command.owner.runId);
          const granted = (state: Snapshot) => Object.hasOwn(state.nodes, command.node) &&
            nodeRecoveryAllowed(state, state.nodes[command.node]);
          return !!latest && granted(view) && granted(latest);
        },
      });
    },
  };
}
