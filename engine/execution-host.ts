// Execution Contract v1. Pi-independent admission and outcome policy. Only
// the session adapter knows how to drive a turn or publish a Pi event.
import { EXECUTION, HOST_BINDING } from './contracts/execution.generated.ts';

export function verifyHostBinding(binding: unknown) {
  if (binding !== HOST_BINDING) throw new Error('Unsupported Piⁿ execution contract');
}

// An identified opening belongs to the original launch, not a later
// resident turn. Capture its authority once; queued input cannot consume it.
export function openingAdmission(role: string | undefined, execution: string | undefined, continuing: boolean) {
  let opened = false;
  return {
    planner(queued: boolean, hasRequest: boolean) {
      if (role !== 'planner' || queued !== hasRequest || (!queued && continuing)) {
        throw new Error('Invalid Planner context binding');
      }
    },
    merger(queued: boolean) {
      if (queued || continuing || role !== 'merger' || opened) throw new Error('Invalid Merger turn binding');
    },
    nodeTurn(queued: boolean) {
      // A parked Direct process can accept a new opening with a new execution.
      if (queued || continuing || role !== 'node') throw new Error('Invalid node turn binding');
    },
    prompt(feedbackId: string | undefined, queued: boolean) {
      if (feedbackId && (opened || queued || continuing || role !== 'node' || execution !== feedbackId)) {
        throw new Error('Invalid feedback identity');
      }
      if (!queued) opened = true;
    },
    resume(queued: boolean, images: boolean): 'node' | 'planner' {
      if (opened || queued || images || !continuing || (role !== 'node' && role !== 'planner')) {
        throw new Error('Unexpected continuation');
      }
      opened = true;
      return role;
    },
  };
}

export function continuationMessage(role: 'node' | 'planner') {
  return {
    customType: 'pi-n-interrupted-continuation', content: [], display: false,
    details: { reason: 'pi-n-interrupted-' + role },
  };
}

type Terminal = {
  type?: unknown; toolCallId?: unknown; jobId?: unknown; toolName?: unknown; isError?: unknown;
  result?: { content?: unknown; details?: {
    backgroundStatus?: unknown; bashStatus?: unknown; exitCode?: unknown; calls?: unknown; truncation?: { truncated?: unknown };
  } };
};

// Both the publisher and cold recovery use the Rust-generated decision
// table. Never infer an outcome from a notification, log path or exit code.
export function jobTerminal(value: unknown) {
  const frame = value as Terminal | undefined;
  if (frame?.type !== EXECUTION.job.event || typeof frame.toolCallId !== 'string' || !frame.toolCallId ||
      typeof frame.jobId !== 'string' || !frame.jobId || typeof frame.isError !== 'boolean') return;
  const result = frame.result;
  const details = result?.details;
  const content = result?.content;
  if (!details || typeof details.truncation?.truncated !== 'boolean' || !Array.isArray(content) ||
      content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string') return;
  const match = EXECUTION.job.terminals.find(([status, error]) =>
    status === details.backgroundStatus && error === frame.isError);
  if (!match) return;
  if (frame.toolName === 'bash') {
    if (!match[2].some(process => process === details.bashStatus)) return;
  } else if (frame.toolName !== 'codemode' || !Array.isArray(details.calls)) return;
  return {
    toolCallId: frame.toolCallId, jobId: frame.jobId, toolName: frame.toolName,
    status: match[0], isError: frame.isError, text: content[0].text as string,
    exitCode: frame.toolName === 'bash' && typeof details.exitCode === 'number' ? details.exitCode : undefined,
  };
}
