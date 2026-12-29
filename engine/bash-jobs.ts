// Adapt Pi's command, progress and structured result to a session-owned wait.
import { createBashToolDefinition, createLocalBashOperations, DEFAULT_MAX_BYTES, type AgentToolResult,
  type BashToolDetails, type BashToolInput, type BashToolOptions, type ExtensionToolContext } from './pi-compat.ts';
import { SteerLog } from './bash-capture.ts';
import type { ForegroundJobs } from './foreground-jobs.ts';
import { launchDetails, launchText } from './job-events.ts';
import { saveJobLog } from './job-log.ts';
import type { Handoff } from './steer-tools.ts';
import { bashTimeoutStatus } from './tool-outcome.ts';

type Tail = NonNullable<BashToolDetails['truncation']>;
type BashFormat = {
  BASH_MAX_BYTES: number;
  bashResultText(output: string, exitCode: unknown, error?: string): string;
  previewFooter(tail: Tail, location: string, lineSize?: string): string;
};
type BashLaunch = {
  toolCallId: string; command: string; signal?: AbortSignal; view?: (text: string) => string;
  handoff?: Handoff; format: BashFormat;
};
export type BashDetails = BashToolDetails & { jobId?: string };
type Result = AgentToolResult<BashToolDetails | undefined>;
type Update = (value: Result) => void;
type BashWait = BashLaunch & {
  update?: Update;
  background?: boolean;
  timeout?: number;
  execute(signal: AbortSignal, update: Update, capture: SteerLog, onExit?: () => void): Promise<Result>;
};

// A result handler can redact output. No unreviewed bytes may reach that
// job's public log, regardless of how the wait moved to the background.
const liveOutput = ({ handoff }: BashLaunch) => !handoff || !!handoff.liveBashOutput;

function commandOutput(value: unknown) {
  if (value && typeof value === 'object' && 'output' in value && typeof value.output === 'string') return value.output;
}

// One Pi configuration for direct commands, nested script calls and
// explicit jobs. Only the byte destination varies. Pi still applies the
// prefix, spawn hook, session environment, deadline and process cleanup.
export function bashExecution(cwd: string, options: BashToolOptions, maxBytes: number) {
  const operations = options.operations ?? createLocalBashOperations({ shellPath: options.shellPath });
  const native = createBashToolDefinition(cwd, { ...options, operations });
  function withCapture(capture: SteerLog, onExit?: () => void) {
    return createBashToolDefinition(cwd, { ...options, operations: {
      async exec(command, dir, run) {
        try {
          return await operations.exec(command, dir, { ...run, onData(data) {
            run.onData(data);
            capture.append(data, this);
          } });
        } finally {
          // Close the launch window before Pi flushes a log or formats an error.
          onExit?.();
        }
      },
    } });
  }

  // The foreground policy can clip a complete Pi result before Pi's own
  // spill limit. Supply its log as metadata, never by intercepting plugin
  // filesystem imports. Adopt existing native or job logs instead of copying.
  async function provideLog(result: Result, output: string, capture?: SteerLog) {
    const details = result.details;
    if (details?.fullOutputPath || details?.fullOutputError || details?.truncation?.truncated ||
        Buffer.byteLength(output) <= maxBytes) return;
    const log = capture?.log;
    const file = log ? { fullOutputPath: log } : await saveJobLog('bash', output);
    // A steer may have arrived during the write. Pin before result review.
    if (!log) capture?.observe(file);
    result.details = { ...details, ...file };
  }

  return {
    native,
    async foreground(id: string, params: BashToolInput, signal: AbortSignal | undefined, update: Update,
      ctx: ExtensionToolContext, capture?: SteerLog, onExit?: () => void) {
      const tool = capture ? withCapture(capture, onExit) : native;
      let last: Result | undefined;
      try {
        const result = await tool.execute(id, params, signal, value => {
          capture?.observe(value.details);
          last = value;
          update(value);
        }, ctx);
        capture?.observe(result.details);
        const output = commandOutput(result.structuredContent);
        if (output !== undefined) await provideLog(result, output, capture);
        return result;
      } catch (error) {
        // Pi throws on deadlines/abort. The foreground policy uses the last
        // native snapshot to format that rejection, not the rendered message.
        capture?.observe();
        const block = last?.content[0];
        if (last && block?.type === 'text' && error instanceof Error && (signal?.aborted || bashTimeoutStatus(error.message))) {
          await provideLog(last, block.text, capture);
        }
        throw error;
      }
    },
  };
}

function bashReceipt(id: string, started: number, path: string | undefined, steered: boolean, timeout?: number) {
  const output = launchText('bash', id, path, steered, timeout);
  return {
    content: [{ type: 'text' as const, text: output }],
    details: { ...launchDetails(id), fullOutputPath: path },
    structuredContent: { job_id: id, output, exit_code: null, truncated: false,
      ...(path ? { full_output_path: path } : {}), wall_time_seconds: (performance.now() - started) / 1000 },
  };
}

// The plugin has already selected the visible output. Review it without
// a log link, then render its original range with the verified job path.
function bashOutput(format: BashFormat, output: string, tail: Tail | undefined, exitCode: unknown, error?: string) {
  const text = format.bashResultText(output, exitCode, error);
  if (!tail?.truncated) return { text };
  return { text, truncated: true, withLocation: (location: string) =>
    format.bashResultText(output + format.previewFooter(tail, location), exitCode, error) };
}

export async function runBash(jobs: ForegroundJobs,
  { execute, update, background = false, timeout, ...call }: BashWait): Promise<AgentToolResult<BashDetails | undefined>> {
  // Pi throws on timeout. Its last progress snapshot still has the raw
  // output and the truncation flag, including a line-limited short tail.
  let last: Result | undefined;
  const capture = new SteerLog(DEFAULT_MAX_BYTES, liveOutput(call));
  const result = await jobs.run<Result | ReturnType<typeof bashReceipt>>({
    ...call, capture, policy: background ? 'window' : 'steer',
    execute(jobSignal, closeWindow) {
      return execute(jobSignal, value => {
        last = value;
        if (!background) update?.(value);
      }, capture, background ? closeWindow : undefined);
    },
    partial() {
      const block = last?.content[0];
      return block?.type === 'text' ? block.text : undefined;
    },
    receipt(id, started, path) {
      update = undefined;
      return bashReceipt(id, started, path, !background, background ? timeout : undefined);
    },
    result(result, { exitCode }) {
      // Review the structured tail, not a rendered location notice. A
      // command can print the same text, and the public job path can change.
      if (result.details && 'jobId' in result.details) throw new Error('A receipt cannot settle a job');
      const output = commandOutput(result.structuredContent);
      if (output === undefined) {
        return { text: result.content.map(block => block.type === 'text' ? block.text : '').join('\n') };
      }
      return bashOutput(call.format, output, result.details?.truncation, exitCode);
    },
    failure(message) {
      const block = last?.content[0];
      const timeout = bashTimeoutStatus(message);
      const tail = last?.details?.truncation;
      // A custom operation's exception, unlike command output, has no
      // producer limit. Match the plugin without displacing captured output.
      if (!timeout && Buffer.byteLength(message) > call.format.BASH_MAX_BYTES) {
        const output = block?.type === 'text' ? block.text : '';
        const error = '[Job details truncated]';
        if (tail?.truncated) return bashOutput(call.format, output, tail, undefined, error);
        return { text: call.format.bashResultText(output, undefined, error), truncated: true,
          withLocation: (location: string) => call.format.bashResultText(output, undefined, location + '\n' + error) };
      }
      const output = timeout && tail?.truncated && block?.type === 'text' ? block.text
        : timeout && message !== timeout ? message.slice(0, -timeout.length - 2) : '';
      return bashOutput(call.format, output, tail, undefined, timeout ?? message);
    },
  }).catch(error => {
    // Explicit launches suppress progress. A rejection before the receipt
    // is still an inline Pi error, so forward only the native limit bit.
    if (background && last?.details?.truncation?.truncated) call.handoff?.bashLimited?.();
    throw error;
  });
  // An inline spill can be replaced while the executor releases its handles.
  // Do not send a link to a file that no longer belongs to this invocation.
  if (background && result.details?.fullOutputPath && !('jobId' in result.details) &&
      result.details.truncation && !capture.publishedPath()) {
    const { truncation } = result.details;
    const location = 'Could not save the full output.';
    const preview = truncation.content + call.format.previewFooter(truncation, location);
    const structured = result.structuredContent;
    if (structured && typeof structured === 'object' && 'exit_code' in structured) {
      const { full_output_path: _, ...fields } = structured as typeof structured & { full_output_path?: string };
      result.structuredContent = { ...fields, full_output_error: location };
      result.content = [{ type: 'text', text: call.format.bashResultText(preview, fields.exit_code) }];
    }
    delete result.details.fullOutputPath;
    result.details.fullOutputError = location;
  }
  return result;
}
