// The job contract shared by execution, evidence, delivery and context.
// Human-readable notices are never inputs to lifecycle decisions.
import type { AgentSessionEvent, AgentToolResult, CodemodeToolDetails, ExtensionContext, NestedToolCalls } from './pi-compat.ts';
import type { CompletedOutput } from './foreground-jobs.ts';
import type { ResultCharge } from './tool-usage.ts';
import type { ExecutionFacts } from './tool-outcome.ts';
import { projectCalls, type CallBinding } from './tool-call-identity.ts';

export type ScriptResult = AgentToolResult<CodemodeToolDetails>;

export interface ScriptJob {
  toolCallId: string;
  background: boolean;
  result?: ScriptResult;
  snapshot?: () => NestedToolCalls | undefined;
}

export const truncatedMarker = '[Output truncated; showing tail]\n';

export type JobIdentity = { toolName: string; toolCallId: string };
// Stopping during review suppresses the body, not an already observed exit.
export type JobProgress = {
  charge: ResultCharge;
  execution?: ExecutionFacts;
  /** Resolve the still-owned log at publication, not the original receipt string. */
  outputPath?: () => string | undefined;
};
export type Job = {
  binding: CallBinding;
  progress: JobProgress;
  rpc?: boolean;
  script?: ScriptJob;
  view?: (text: string) => string;
  started: number;
};

type Message = Extract<AgentSessionEvent, { type: 'message_end' }>['message'];
export type JobNotice = Extract<Message, { role: 'custom' }>;

export function isJobNotice(message: Message): message is JobNotice {
  if (message.role !== 'custom' || message.display ||
      (message.customType !== 'bash-background-result' && message.customType !== 'codemode-background-result')) return false;
  const details = message.details as { jobId?: string; toolCallId?: string } | undefined;
  return typeof details?.jobId === 'string' && typeof details.toolCallId === 'string';
}

export function launchText(tool: 'bash' | 'codemode', id: string, path: string | undefined, steered: boolean) {
  const subject = tool === 'bash' ? 'command' : 'script';
  return [
    `Started background ${tool} job ${id}.`,
    path ? `Full output: ${path}` : 'Could not create the output log.',
    ...(steered ? [`The ${subject} moved to the background because a new user instruction arrived.`] : []),
    `You will be notified automatically with the output when the ${subject} finishes.`,
  ].join('\n');
}

export function launchDetails(jobId: string) {
  return { jobId, backgroundStatus: 'launched' as const };
}

// A stop is an explicit lifecycle decision, never inferred from an empty
// body or a failed log write.
export type JobEnd = { kind: 'stopped' } | { kind: 'result'; output: CompletedOutput };

// Build a terminal fact once. Only the RPC copy needs display IDs.
export function jobResult(id: string, job: Job, end: JobEnd) {
  const { script, binding } = job;
  const toolName = script ? 'codemode' : 'bash';
  const output = end.kind === 'result' ? end.output : undefined;
  const execution = output?.decision.execution ?? job.progress.execution;
  const backgroundStatus = end.kind === 'stopped' ? 'stopped' : end.output.decision.verdict;
  let text = output?.text ?? (script ? 'Script stopped' : 'Command cancelled');
  const stoppedLog = !output && !script && job.progress.outputPath?.();
  if (stoppedLog) text += `\n\nFull output: ${stoppedLog}`;
  if (job.view) {
    try { text = job.view(text); }
    catch { text = '[Background Bash output unavailable]'; }
  }
  const raw = script?.result?.details?.calls;
  // Argument previews and model IDs are not display facts. A quiet stop
  // also bypasses result filters, so never copy its error text.
  const calls = Array.isArray(raw) ? raw.flatMap(call => {
    if (!call || typeof call.id !== 'string' || typeof call.name !== 'string') return [];
    const { id, name, status, durationMs } = call;
    return [{ id, name, status, durationMs, ...(output && typeof call.error === 'string' ? { error: call.error } : {}) }];
  }) : [];
  // Pi's script report describes direct tool/model slots. Its native nested
  // recorder also knows descendants that started after receipt commit.
  // Keep only relative numeric paths and outcomes, never inputs or error text.
  const tree = output?.decision.processing === 'failed' ? undefined : script?.snapshot?.();
  const descendants = tree?.calls.flatMap(call => {
    const path = call.id.slice(binding.raw.length + 1);
    if (!call.id.startsWith(binding.raw + '/') || !path.includes('/') || call.status === 'unfinished') return [];
    return [{ path, name: call.name, status: call.status, durationMs: call.durationMs }];
  });
  const details = {
    backgroundStatus,
    ...(output?.scriptOutput && { piNOutputStart: output.scriptOutput[0], piNOutputEnd: output.scriptOutput[1] }),
    truncation: { truncated: !!(output?.truncated || script?.result?.details?.fullOutputPath) },
    ...(script ? { calls, ...(descendants?.length ? { descendants } : {}) } : {
      bashStatus: execution?.status ?? 'cancelled',
      exitCode: execution?.exitCode ?? null,
    }),
  };
  const frame = {
    type: 'pi_n_bash_result', jobId: id, toolCallId: binding.raw, toolName,
    durationMs: Math.round(performance.now() - job.started), isError: backgroundStatus !== 'completed',
    result: { content: [{ type: 'text', text }], details },
  };
  const wire = binding.raw === binding.id ? frame : { ...frame, toolCallId: binding.id,
    result: { ...frame.result, details: projectCalls(details, binding) } };
  return { frame, wire };
}

export function launchId(message: JobIdentity & { isError?: boolean; details?: unknown }) {
  const details = message.details as { jobId?: string; backgroundStatus?: string } | undefined;
  if (message.isError || !message.toolCallId || typeof details?.jobId !== 'string' || !details.jobId) return;
  if ((message.toolName === 'codemode' || message.toolName === 'bash') && details.backgroundStatus === 'launched') return details.jobId;
}

// A new RPC owner cannot deliver the previous owner's jobs. Snapshot Pi's
// retained branch once, before this session can launch any new jobs.
export function undeliveredJobs(manager: ExtensionContext['sessionManager']) {
  const jobs = new Map<string, JobIdentity & {
    timestamp: number; stopped?: boolean; result?: { isError: boolean; text: string };
  }>();
  const entries = manager?.buildContextEntries?.() ?? [];
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
    const id = launchId(entry.message);
    if (!id) continue;
    const { toolName, toolCallId, timestamp } = entry.message;
    jobs.set(id, { toolName, toolCallId, timestamp });
  }
  // A terminal entry can precede its receipt. The separate notification
  // only acknowledges delivery; its text or metadata never decides an outcome.
  const delivered = new Set<string>();
  for (const entry of entries) {
    if (!jobs.size) break;
    if (entry.type === 'custom_message' && entry.display === false) {
      const ack = entry.details as { jobId?: string; toolCallId?: string } | undefined;
      if (!ack?.jobId) continue;
      const job = jobs.get(ack.jobId);
      if (job && job.toolCallId === ack.toolCallId && entry.customType === `${job.toolName}-background-result`) {
        delivered.add(ack.jobId);
      }
      continue;
    }
    if (entry.type !== 'custom' || !['pi-n:background-stop', 'pi-n:background-result'].includes(entry.customType)) continue;
    const data = entry.data as { jobId?: string; piNJobResult?: ReturnType<typeof jobResult>['frame'] } | undefined;
    if (!data?.jobId) continue;
    const job = jobs.get(data.jobId);
    const frame = data.piNJobResult;
    if (!job || job.stopped || job.result || frame?.type !== 'pi_n_bash_result' ||
        frame.toolCallId !== job.toolCallId || frame.jobId !== data.jobId || frame.toolName !== job.toolName) continue;
    const status = frame.result?.details?.backgroundStatus;
    if (entry.customType === 'pi-n:background-stop') {
      if (status === 'stopped') job.stopped = true;
      continue;
    }
    const text = frame.result?.content?.[0]?.text;
    if (typeof text === 'string' && ((status === 'completed' && frame.isError === false) ||
        (status === 'failed' && frame.isError === true))) job.result = { isError: frame.isError, text };
  }
  for (const id of delivered) if (jobs.get(id)?.result) jobs.delete(id);
  return jobs;
}
