// The job contract shared by execution, evidence, delivery and context.
// Human-readable notices are never inputs to lifecycle decisions.
import type { AgentSessionEvent, AgentToolResult, CodemodeToolDetails, ExtensionContext, NestedToolCalls } from './pi-compat.ts';
import type { CompletedOutput } from './foreground-jobs.ts';
import type { ResultCharge } from './tool-usage.ts';
import type { ExecutionFacts } from './tool-outcome.ts';
import { jobTerminal } from './execution-host.ts';
import { EXECUTION, SESSION } from './contracts/execution.generated.ts';
import { projectCalls, type CallBinding } from './tool-call-identity.ts';

export type ScriptResult = AgentToolResult<CodemodeToolDetails>;

export interface ScriptJob {
  toolCallId: string;
  background: boolean;
  result?: ScriptResult;
  snapshot?: () => NestedToolCalls | undefined;
}

export type JobIdentity = { toolName: string; toolCallId: string };
export type StoppedJob = JobIdentity & { text: string };
// Stopping during review suppresses the body, not an already observed exit.
export type JobProgress = {
  charge: ResultCharge;
  execution?: ExecutionFacts;
  /** Only partial output accepted by the original call's result filters. */
  partialOutput?: string;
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

const jobSubjects = { bash: 'command', codemode: 'script' };

export const operationAborted = 'Operation aborted';

export function abortText(tool: string, background: boolean, output = '') {
  const subject = tool === 'codemode' ? 'script' : 'command';
  const status = background ? `Background ${subject} aborted` : tool === 'codemode' ? 'Script aborted' : 'Command aborted';
  return output ? `${output}\n\n${status}` : status;
}

export function launchText(tool: keyof typeof jobSubjects, id: string, path: string | undefined, steered: boolean, timeout?: number) {
  const subject = jobSubjects[tool];
  return [
    `Started background ${tool} job ${id}${timeout === undefined ? '' : ` (timeout ${timeout}s)`}.`,
    path ? `Full output: ${path}` : 'Could not create the output log.',
    ...(steered ? [`The ${subject} moved to the background because a new user instruction arrived.`] : []),
    `Continue independent work or end your turn. You will be resumed automatically with the output when the ${subject} finishes.`,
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
  let text = output?.text ?? abortText(toolName, true, job.progress.partialOutput);
  if (job.view) {
    try { text = job.view(text); }
    catch { text = output ? '[Background Bash output unavailable]' : abortText(toolName, true); }
  }
  const raw = script?.result?.details?.calls;
  // A quiet stop reviews only partial output, never child errors or inputs.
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
    truncation: { truncated: output?.truncated === true },
    ...(script ? { calls, ...(descendants?.length ? { descendants } : {}) } : {
      bashStatus: execution?.status ?? 'cancelled',
      exitCode: execution?.exitCode ?? null,
    }),
  };
  const frame = {
    type: EXECUTION.job.event, jobId: id, toolCallId: binding.raw, toolName,
    durationMs: Math.round(performance.now() - job.started), isError: backgroundStatus !== 'completed',
    result: { content: [{ type: 'text', text }], details },
  };
  if (!jobTerminal(frame)) throw new Error('Invalid background terminal');
  const wire = binding.raw === binding.id ? frame : { ...frame, toolCallId: binding.id,
    result: { ...frame.result, details: projectCalls(details, binding) } };
  return { frame, wire };
}

export function launchId(message: JobIdentity & { isError?: boolean; details?: unknown }) {
  const details = message.details as { jobId?: string; backgroundStatus?: string } | undefined;
  if (message.isError !== false || typeof message.toolCallId !== 'string' || !message.toolCallId ||
      typeof details?.jobId !== 'string' || !details.jobId) return;
  if ((message.toolName === 'codemode' || message.toolName === 'bash') && details.backgroundStatus === 'launched') return details.jobId;
}

// Recovery and ACP replay must agree on the first matching result, even
// when a fast job writes its terminal record before Pi writes the receipt.
type Branch = ReturnType<ExtensionContext['sessionManager']['getBranch']>;
export function recordedJobs(entries: Branch) {
  const jobs = new Map<string, {
    receipt: Extract<Message, { role: 'toolResult' }>;
    terminal?: ReturnType<typeof jobTerminal>;
    endIndex?: number;
  }>();
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
    const id = launchId(entry.message);
    if (id && !jobs.has(id)) jobs.set(id, { receipt: entry.message });
  }
  if (!jobs.size) return jobs;
  for (const [index, entry] of entries.entries()) {
    if (entry.type !== 'custom' || (entry.customType !== SESSION.stop && entry.customType !== SESSION.terminal)) continue;
    const data = entry.data as { jobId?: string; piNJobResult?: unknown } | undefined;
    if (!data?.jobId) continue;
    const job = jobs.get(data.jobId);
    const terminal = jobTerminal(data.piNJobResult);
    if (!job || job.terminal || !terminal || terminal.toolCallId !== job.receipt.toolCallId ||
        terminal.jobId !== data.jobId || terminal.toolName !== job.receipt.toolName ||
        (entry.customType === SESSION.stop) !== (terminal.status === 'stopped')) continue;
    job.terminal = terminal;
    job.endIndex = index;
  }
  return jobs;
}

// A new RPC owner cannot deliver the previous owner's jobs. Snapshot Pi's
// retained branch once, before this session can launch any new jobs.
export function undeliveredJobs(manager: ExtensionContext['sessionManager']) {
  const jobs = new Map<string, JobIdentity & {
    timestamp: number; stopped?: string; result?: { isError: boolean; text: string };
  }>();
  const entries = manager?.buildContextEntries?.() ?? [];
  for (const [id, { receipt, terminal }] of recordedJobs(entries)) {
    const { toolName, toolCallId, timestamp } = receipt;
    const job = { toolName, toolCallId, timestamp };
    if (terminal?.status === 'stopped') jobs.set(id, { ...job, stopped: terminal.text || abortText(toolName, true) });
    else if (terminal) jobs.set(id, { ...job, result: { isError: terminal.isError, text: terminal.text } });
    else jobs.set(id, job);
  }
  // The separate notification only acknowledges delivery; its text or
  // metadata never decides an outcome.
  for (const entry of entries) {
    if (!jobs.size) break;
    if (entry.type !== 'custom_message' || entry.display !== false) continue;
    const ack = entry.details as { jobId?: string; toolCallId?: string } | undefined;
    if (!ack?.jobId) continue;
    const job = jobs.get(ack.jobId);
    if (job?.result && job.toolCallId === ack.toolCallId && entry.customType === `${job.toolName}-background-result`) {
      jobs.delete(ack.jobId);
    }
  }
  return jobs;
}
