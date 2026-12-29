import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ForegroundJobs, type CompletedOutput } from '../engine/foreground-jobs.ts';
import { SteerLog } from '../engine/bash-capture.ts';
import { JobLog } from '../engine/job-log.ts';
import { bashExecution, runBash } from '../engine/bash-jobs.ts';
import { timeoutModules } from '../engine/bash-timeout.ts';
import { jobResult, type Job } from '../engine/job-events.ts';
import { ToolLifecycle } from '../engine/tool-lifecycle.ts';
import { executionFacts, resolveResult } from '../engine/tool-outcome.ts';
import { DEFAULT_MAX_BYTES, truncateTail, type AgentToolResult, type ExtensionToolContext } from '../engine/pi-compat.ts';
import { ResultCharge, type Usage } from '../engine/tool-usage.ts';

const { output: format } = await timeoutModules();

// Drive explicit jobs through the same Pi executor and clipping policy as production.
function launchBash(jobs: ForegroundJobs, { execute, ...call }: Omit<Parameters<typeof runBash>[1], 'execute' | 'format'> & {
  execute(signal: AbortSignal, write: (data: Buffer) => void): Promise<number>;
}) {
  const bash = bashExecution(process.cwd(), { exposeSessionEnvironment: false, operations: {
    async exec(_command, _dir, { signal, onData }) { return { exitCode: await execute(signal!, onData) }; },
  } }, format.BASH_MAX_BYTES);
  return runBash(jobs, { ...call, background: true, format,
    execute: (signal, update, capture, onExit) => format.runForeground(
      progress => bash.foreground(call.toolCallId, { command: call.command }, signal, progress, {} as ExtensionToolContext, capture, onExit),
      update),
  });
}

function usage(input: number): Usage {
  return {
    input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
    cost: { input: input / 1000, output: 0, cacheRead: 0, cacheWrite: 0, total: input / 1000 },
  };
}

test('Bash and Code Mode handles avoid restored, concurrent and stopped IDs even on repeated draws', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const jobs = new ForegroundJobs(() => {}, () => assert.fail('unexpected wake'), undefined, () => 999999);
  t.after(() => jobs.shutdown());
  jobs.remember('999999');
  const launch = async (script: boolean) => {
    const ready = Promise.withResolvers<void>();
    const result = jobs.run({
      toolCallId: 'same', command: 'fixture', policy: 'window',
      script: script ? { toolCallId: 'same', background: true } : undefined,
      async execute(signal) {
        ready.resolve();
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('Command aborted');
      },
      result: () => assert.fail('unexpected delivery'),
      receipt(id, _started, path) {
        if (path) t.after(() => rmSync(path, { force: true }));
        return { content: [], details: { id } };
      },
    });
    await ready.promise;
    t.mock.timers.tick(500);
    return (await result).details.id;
  };
  const [bash, script] = await Promise.all([launch(false), launch(true)]);
  assert.deepEqual([bash, script], ['100000', '100001']);
  assert.equal(await jobs.stop(bash), true);
  assert.equal(await launch(true), '100002');
  assert.equal(await jobs.stop(bash), undefined);
  await jobs.shutdown();
});

test('tool charges commit once per invocation, not per receipt, observer or equal amount', () => {
  const entries: [string, number][] = [];
  for (const route of ['inline', 'before', 'after'] as const) {
    const charge = new ResultCharge('bash', (usage, kind) => entries.push([kind, usage.input]));
    if (route === 'before') charge.transfer();
    charge.observe(usage(3));
    if (route === 'after') charge.transfer();
    charge.observe(usage(7));
    charge.commit();
    charge.transfer();
    charge.observe(usage(9));
    charge.commit();
  }
  assert.deepEqual(entries, [['bash', 7], ['bash', 7]]);
});

test('only reported business failures can be cleared; operation facts survive review', () => {
  const raw = { content: [], details: {}, isError: true };
  const clear = { result: { ...raw, isError: false }, failed: false };
  for (const name of ['lookup', 'mcp__docs__lookup', 'bash', 'codemode', 'write', 'edit', 'edit_graph']) {
    const facts = executionFacts(name, raw, true);
    const { decision, result } = resolveResult(name, facts, clear);
    assert.equal(decision.execution.status, 'failed');
    assert.equal(decision.processing, 'cleared');
    const recovered = name === 'lookup' || name === 'mcp__docs__lookup';
    assert.equal(decision.verdict, recovered ? 'completed' : 'failed', name);
    assert.equal(result.isError, !recovered);
    assert.ok(resolveResult(name, facts, { ...clear, failed: true }).result.isError);
    assert.ok(resolveResult(name, facts, { result: raw, failed: false }).result.isError);
  }
  const cancelled = executionFacts('lookup', raw, true, { forwarded: false, aborted: true });
  assert.ok(resolveResult('lookup', cancelled, clear).result.isError);
});

test('only a native Bash abort on a cancelled turn reports cancellation', () => {
  const result = (aborted: boolean, text: string, reported?: boolean) => {
    const raw = { content: [{ type: 'text' as const, text }], details: {}, isError: reported };
    const facts = executionFacts('bash', raw, true, { forwarded: false, aborted });
    const resolved = resolveResult('bash', facts, { result: raw, failed: false });
    assert.equal(resolved.result.isError, true);
    return (resolved.result.details as { bashStatus: string }).bashStatus;
  };
  assert.equal(result(true, 'partial\n\nCommand aborted'), 'cancelled');
  assert.equal(result(true, 'Operation aborted'), 'cancelled');
  assert.equal(result(false, 'Command aborted'), 'failed');
  assert.equal(result(true, 'Command aborted', true), 'failed');
  assert.equal(result(true, 'Command timed out after 1 seconds'), 'timed_out');
});

test('filters cannot forge or remove a tool truncation decision', () => {
  for (const name of ['read', 'bash', 'codemode', 'mcp__docs__search']) {
    for (const flag of [undefined, false, true]) {
      const details = flag === undefined ? {} : { truncation: { truncated: flag, content: 'private' } };
      const facts = executionFacts(name, { content: [], details }, false);
      const reviewed = resolveResult(name, facts, { failed: false, result: {
        content: [], details: { ...(!flag && { truncation: { truncated: true } }), fullOutputPath: '/log' },
      } });
      const output = reviewed.result.details as { truncation?: { truncated: boolean } };
      assert.equal(output.truncation?.truncated, flag);
      assert.doesNotMatch(JSON.stringify(output), /private/);
    }
  }
});

test('truncation protection preserves extension metadata outside the reserved boolean', () => {
  for (const truncation of ['custom', { limit: 2, unit: 'pages' }]) {
    const raw = { content: [], details: { truncation, count: 1 } };
    const execution = executionFacts('lookup', raw, false);
    assert.deepEqual(resolveResult('lookup', execution, { result: raw, failed: false }).result.details, raw.details);
  }
});

test('only Bash owns process metadata; filters do not own launch or exit facts', () => {
  const raw = { content: [], details: { exitCode: 7 }, structuredContent: { exit_code: 7, truncated: false } };
  const facts = executionFacts('bash', raw, true);
  raw.structuredContent.exit_code = 0;
  const patch = { ...raw, isError: false, details: { exitCode: 0, jobId: 'fake', backgroundStatus: 'launched' } };
  const reviewed = resolveResult('bash', facts, { result: patch, failed: false });
  assert.equal(reviewed.decision.processing, 'cleared');
  assert.equal(reviewed.decision.verdict, 'failed');
  assert.equal(reviewed.result.isError, true);
  assert.deepEqual(reviewed.result.details, { exitCode: 7, bashStatus: 'failed', truncation: { truncated: false } });
  assert.equal((reviewed.result.structuredContent as { exit_code: number }).exit_code, 7);
  const other = resolveResult('inspect', executionFacts('inspect', raw, false), { result: raw, failed: false });
  assert.equal(other.decision.verdict, 'completed');
  assert.equal(other.decision.execution.exitCode, null);
  assert.deepEqual(other.result.details, { exitCode: 7 });
});

test('quick background Bash keeps native bytes, exit status and exceptions without a receipt or log', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const jobs = new ForegroundJobs(() => assert.fail('unexpected receipt'), () => assert.fail('unexpected wake'));
  t.after(() => jobs.shutdown());
  const output = '\x1b[32m完成\x1b[0m\r\n';
  const command = { command: 'fixture', toolCallId: 'inline' };
  for (const code of [0, 7]) {
    const result = await launchBash(jobs, { ...command, async execute(_, write) {
      const bytes = Buffer.from(output);
      write(bytes.subarray(0, 6));
      write(bytes.subarray(6));
      return code;
    } });
    assert.equal(result.details, undefined);
    assert.deepEqual(result.content, [{ type: 'text', text: output + (code ? '\n\nCommand exited with code 7' : '') }]);
    const { wall_time_seconds, ...fields } = result.structuredContent as { wall_time_seconds: number };
    assert.ok(wall_time_seconds >= 0);
    assert.deepEqual(fields, { output, exit_code: code, truncated: false });
  }
  const failure = new Error('custom failure');
  await assert.rejects(launchBash(jobs, { ...command, async execute() { throw failure; } }), e => e === failure);
  await assert.rejects(launchBash(jobs, { ...command, async execute(_, write) {
    write(Buffer.from('partial'));
    throw new Error('timeout:0.1');
  } }), { message: 'partial\n\nCommand timed out after 0.1 seconds' });
  assert.deepEqual(jobs.list(), []);
});

for (const [kind, output] of [
  ['byte limit', '&'.repeat(25000)],
  ['exact limit', '&'.repeat(format.BASH_MAX_BYTES - 'END_OF_COMMAND'.length)],
  ['line limit', 'line\n'.repeat(2100)],
  ['timeout', '<'.repeat(25000)],
  ['oversized exception', 'partial:'],
] as const) test(`explicit Bash keeps the producer preview and diagnostic (${kind})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<{ message: string; result: CompletedOutput }>();
  const jobs = new ForegroundJobs(() => {}, (_, message, result) => delivered.resolve({ message, result }));
  t.after(async () => { release.resolve(); await jobs.shutdown(); });
  const launch = launchBash(jobs, {
    toolCallId: 'bounded', command: 'fixture',
    async execute(_, write) {
      started.resolve();
      await release.promise;
      write(Buffer.from(output + 'END_OF_COMMAND'));
      if (kind === 'timeout') throw new Error('timeout:1');
      if (kind === 'oversized exception') throw new Error('&'.repeat(format.BASH_MAX_BYTES + 1));
      return 7;
    },
  });
  await started.promise;
  t.mock.timers.tick(500);
  const path = (await launch).details?.fullOutputPath;
  assert.ok(path, 'explicit Bash launches include a log path');
  t.after(() => rmSync(path, { force: true }));
  release.resolve();
  const { message, result } = await delivered.promise;
  assert.equal(result.truncated, kind !== 'exact limit');
  assert.equal(message.split(path).length - 1, kind === 'exact limit' ? 0 : 1, 'model log path');
  assert.ok(message.includes('\n' + result.text + '\n</background-result>'));
  assert.match(message, /^<background-result id="[1-9]\d{5}">\n/);
  if (kind === 'exact limit') {
    assert.equal(result.text, output + 'END_OF_COMMAND\n\nCommand exited with code 7');
    return;
  }
  if (kind === 'oversized exception') {
    assert.match(message, /partial:END_OF_COMMAND[\s\S]*\[Job details truncated\]/);
    return;
  }
  assert.ok(message.includes('END_OF_COMMAND'));
  if (kind === 'timeout') assert.match(message, /Command timed out after 1 seconds\n<\/background-result>$/);
  else assert.match(message, /Command exited with code 7\n<\/background-result>$/);
  if (kind === 'line limit') assert.match(message, /\[Showing lines 102-2101 of 2101\./);
  else {
    const retained = (output + 'END_OF_COMMAND').slice(-format.BASH_MAX_BYTES);
    assert.ok(result.text.startsWith(retained + '\n\n[Showing last 20.0KB of line 1'));
  }
});

for (const replaced of [false, true]) test(`a lost live Bash log is not advertised at completion (replaced: ${replaced})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<{ message: string; result: CompletedOutput }>();
  const jobs = new ForegroundJobs(() => {}, (_, message, result) => delivered.resolve({ message, result }));
  t.after(async () => { finish.resolve(); await jobs.shutdown(); });
  const launch = launchBash(jobs, {
    toolCallId: 'gone', command: 'fixture',
    async execute(_, write) {
      started.resolve();
      await finish.promise;
      write(Buffer.from((replaced ? '&'.repeat(6_000) : '') + 'command output'));
      return 0;
    },
  });
  await started.promise;
  t.mock.timers.tick(500);
  const path = (await launch).details!.fullOutputPath!;
  t.after(() => rmSync(path, { force: true }));
  rmSync(path);
  if (replaced) writeFileSync(path, 'unrelated file', { flag: 'wx' });
  finish.resolve();
  const { message, result } = await delivered.promise;
  if (replaced) assert.equal(readFileSync(path, 'utf8'), 'unrelated file');
  assert.equal(result.fullOutputPath, undefined);
  assert.equal(result.truncated, false);
  for (const preview of [message, result.text]) {
    assert.ok(!preview.includes(path));
    assert.match(preview, /command output/);
    assert.doesNotMatch(preview, /Could not save/);
  }
});

for (const steered of [false, true]) for (const live of [false, true]) {
  for (const phase of ['running', 'review', 'publish', 'replace', 'release'] as const) {
    test(`Bash log ownership at ${phase} (steered: ${steered}, live: ${live})`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const reviewing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const delivered = Promise.withResolvers<CompletedOutput>();
      const notifications: string[] = [];
      const jobs = new ForegroundJobs(() => {}, (_, message, output) => {
        notifications.push(message);
        delivered.resolve(output);
      });
      const spill = join(tmpdir(), `pi-bash-${randomBytes(8).toString('hex')}.log`);
      t.after(async () => {
        finish.resolve();
        release.resolve();
        await jobs.shutdown();
        rmSync(spill, { force: true });
      });
      const run = async () => {
        started.resolve();
        await finish.promise;
        return { content: [{ type: 'text' as const, text: 'raw' }], details: undefined, structuredContent: { exit_code: 0 } };
      };
      const call = {
        toolCallId: 'call', command: 'fixture',
        handoff: {
          binding: { raw: 'call', id: 'call' }, steered, liveBashOutput: live,
          promote: () => async (raw: AgentToolResult<unknown>) => {
            reviewing.resolve();
            await release.promise;
            const result = live ? raw : { ...raw, content: [{ type: 'text' as const, text: 'reviewed' }] };
            return resolveResult('bash', executionFacts('bash', raw, false), { result, failed: false });
          },
        },
      };
      const launch = steered
        ? runBash(jobs, { format, ...call, execute(_, _update, capture) {
          if (live) capture.append(Buffer.from('raw'), undefined);
          else {
            writeFileSync(spill, 'raw', { flag: 'wx' });
            capture.observe({ fullOutputPath: spill });
          }
          return run();
        } })
        : launchBash(jobs, { ...call, async execute(_, write) {
          write(Buffer.from('raw'));
          await run();
          return 0;
        } });
      await started.promise;
      t.mock.timers.tick(500);
      const details = (await launch).details!;
      assert.ok('jobId' in details);
      const { jobId, fullOutputPath: path } = details;
      assert.ok(jobId && path);
      const moved = path + '.moved';
      t.after(() => { for (const file of [path, moved]) rmSync(file, { force: true }); });
      if (!live) assert.equal(readFileSync(path, 'utf8'), '');
      if (phase !== 'running') {
        finish.resolve();
        await reviewing.promise;
        if (!live) assert.equal(readFileSync(path, 'utf8'), '');
      }
      if (phase === 'running' || phase === 'review') {
        const stop = jobs.stop(jobId);
        finish.resolve();
        release.resolve();
        assert.equal(await stop, true);
        assert.equal(notifications.length, 0);
        if (!live && phase === 'review') assert.equal(existsSync(path), false);
        // The explicit command already wrote a partial result. Only the
        // reviewed text may reach its public log on stop.
        else assert.equal(readFileSync(path, 'utf8'), live ? 'raw' : steered ? '' : 'reviewed');
      } else {
        const replace = () => {
          renameSync(path, moved);
          writeFileSync(path, 'unrelated', { flag: 'wx' });
        };
        if (phase === 'replace') replace();
        if (phase === 'release') {
          const cleanup = JobLog.prototype.release;
          t.mock.method(JobLog.prototype, 'release', async function (this: JobLog, ...args: Parameters<typeof cleanup>) {
            await cleanup.apply(this, args);
            replace();
          });
        }
        release.resolve();
        const result = await delivered.promise;
        assert.equal(notifications.length, 1);
        if (phase === 'replace' || phase === 'release') {
          assert.equal(result.fullOutputPath, undefined);
          assert.ok(!result.text.includes(path));
          assert.ok(!notifications[0].includes(path));
          assert.doesNotMatch(notifications[0], /Full output:|Could not save the full output/);
          assert.equal(readFileSync(path, 'utf8'), 'unrelated');
        } else {
          assert.equal(result.fullOutputPath, path);
          assert.equal(readFileSync(path, 'utf8'), live ? 'raw' : 'reviewed');
        }
      }
      assert.equal(existsSync(spill), false);
      assert.deepEqual(jobs.list(), []);
    });
  }
}

for (const live of [false, true]) for (const truncated of [false, true]) {
  test(`inline Bash rechecks the output file after closing (live: ${live}, truncated: ${truncated})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const jobs = new ForegroundJobs(() => assert.fail('unexpected receipt'), () => assert.fail('unexpected wake'));
    const release = JobLog.prototype.release;
    let path: string | undefined;
    t.mock.method(JobLog.prototype, 'release', async function (this: JobLog, ...args: Parameters<typeof release>) {
      await release.apply(this, args);
      path = this.publishedPath();
      if (!path) return;
      renameSync(path, path + '.moved');
      writeFileSync(path, 'unrelated', { flag: 'wx' });
    });
    t.after(async () => {
      await jobs.shutdown();
      if (path) for (const file of [path, path + '.moved']) rmSync(file, { force: true });
    });
    const result = await launchBash(jobs, {
      toolCallId: 'inline', command: 'fixture',
      handoff: { binding: { id: 'inline', raw: 'inline' }, steered: false, liveBashOutput: live,
        promote: () => assert.fail('unexpected promotion') },
      async execute(_, write) {
        write(Buffer.from((truncated ? 'x'.repeat(30000) : '') + 'END'));
        return 0;
      },
    });
    assert.equal(!!path, truncated);
    if (path) {
      assert.equal(readFileSync(path, 'utf8'), 'unrelated');
      assert.ok(!JSON.stringify(result).includes(path));
    }
    assert.equal(result.details?.fullOutputPath, undefined);
    assert.ok(!JSON.stringify(result.structuredContent).includes('full_output_path'));
    assert.ok(result.content[0].type === 'text');
    assert.match(result.content[0].text, /END/);
    if (truncated) assert.match(result.content[0].text, /Could not save/);
  });
}

for (const source of ['native', 'explicit', 'script']) for (const changed of [false, true]) {
  test(`a missing receipt can retain only an approved spill (${source}, changed: ${changed})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-n-unreserved-'));
    const spill = join(dir, 'pi-codemode-0123456789abcdef.log');
    const path = join(dir, 'missing', 'job.log');
    const logs = source === 'script' ? new JobLog('codemode') : new SteerLog(DEFAULT_MAX_BYTES, false);
    const life = new ToolLifecycle(source === 'explicit' ? 'window' : 'steer');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(spill, 'raw', { flag: 'wx' });
    if (logs instanceof SteerLog) logs.observe({ fullOutputPath: spill });
    else logs.takeScript({ content: [{ type: 'text', text: `preview\n\n[Full output: ${spill} (read with offset/limit)]` }],
      details: { calls: [], fullOutputPath: spill } }, join(dir, 'job.log'));
    life.detach(life.policy);
    assert.equal(logs.promote(path), undefined);
    life.settle();
    life.beginReview();
    const result = await logs.publish({ text: changed ? 'reviewed' : 'raw', changed });
    await logs.release(life, false);
    assert.equal(result, changed ? undefined : spill);
    if (changed) assert.equal(existsSync(spill), false);
    else assert.equal(readFileSync(spill, 'utf8'), 'raw');
  });
}

for (const cancel of ['caller', 'shutdown', 'none']) {
  test(`Code Mode owns a spill produced within the launch window until inline return (${cancel})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const file = join(tmpdir(), `pi-codemode-${randomBytes(8).toString('hex')}.txt`);
    const jobs = new ForegroundJobs(() => assert.fail('unexpected receipt'), () => assert.fail('unexpected wake'));
    const controller = new AbortController();
    t.after(async () => { finish.resolve(); await jobs.shutdown(); rmSync(file, { force: true }); });
    const result = jobs.run<AgentToolResult<unknown>>({
      policy: 'window', command: 'script', toolCallId: 'inline', signal: controller.signal,
      script: { toolCallId: 'inline', background: true },
      async execute() {
        started.resolve();
        await finish.promise;
        writeFileSync(file, 'private', { flag: 'wx' });
        return { content: [{ type: 'text', text: `preview

[Full output: ${file} (read with offset/limit)]` }],
          details: { calls: [], fullOutputPath: file } };
      },
      receipt: () => assert.fail('unexpected receipt'),
      result: () => assert.fail('unexpected delivery'),
    });
    await started.promise;
    const checked = cancel === 'none' ? result : assert.rejects(result, /aborted/);
    if (cancel === 'caller') controller.abort();
    const shutdown = cancel === 'shutdown' ? jobs.shutdown() : undefined;
    finish.resolve();
    await checked;
    await (shutdown ?? jobs.shutdown());
    assert.equal(existsSync(file), cancel === 'none');
  });
}

for (const beforeSteer of [true, false]) test(`replacement logs stay out of Bash receipts, /bg and stops (before steer: ${beforeSteer})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-receipt-'));
  const path = join(dir, 'native.log');
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const capture = new SteerLog(DEFAULT_MAX_BYTES, true);
  let job!: Job;
  const jobs = new ForegroundJobs((_, { progress }, started) => {
    job = { progress, started, binding: { id: 'call', raw: 'call' } };
  }, () => assert.fail('unexpected wake'));
  t.after(async () => { finish.resolve(); await jobs.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const launch = jobs.run<AgentToolResult<unknown>>({
    command: 'fixture', toolCallId: 'call', capture,
    async execute() {
      writeFileSync(path, 'original');
      capture.observe({ fullOutputPath: path });
      started.resolve();
      await finish.promise;
      return { content: [], details: {} };
    },
    receipt: (id, _started, log) => ({ content: [], details: { id, log } }),
    result: () => ({ text: 'unused' }),
  });
  await started.promise;
  if (!beforeSteer) jobs.steer();
  renameSync(path, join(dir, 'original.log'));
  writeFileSync(path, 'replaced');
  if (beforeSteer) jobs.steer();
  const { id, log } = (await launch).details as { id: string; log?: string };
  if (log && log !== path) t.after(() => rmSync(log, { force: true }));
  if (beforeSteer) assert.notEqual(log, path);
  else assert.equal(log, path);
  assert.ok(!jobs.list()[0].includes(path));
  const stop = jobs.stop(id);
  finish.resolve();
  assert.equal(await stop, true);
  const { frame } = jobResult(id, job, { kind: 'stopped' });
  assert.ok(!frame.result.content[0].text.includes(path));
  assert.equal(readFileSync(path, 'utf8'), 'replaced');
});

async function publishCapture(capture: SteerLog, replacement?: string) {
  const life = new ToolLifecycle('steer');
  life.detach('steer');
  life.settle();
  life.beginReview();
  const path = await capture.publish({ text: replacement ?? '', changed: replacement !== undefined });
  await capture.release(life, false);
  life.close();
  return path;
}

for (const live of [false, true]) test(`a steered Bash job leaves a replacement file alone (live: ${live})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-steer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'output.log');
  const capture = new SteerLog(DEFAULT_MAX_BYTES, live);
  capture.append(Buffer.from('original'), undefined);
  assert.equal(capture.promote(path), path);
  renameSync(path, join(dir, 'moved.log'));
  writeFileSync(path, 'new file'); // Same length, different owner.
  assert.equal(await publishCapture(capture, live ? undefined : 'reviewed'), undefined);
  assert.equal(readFileSync(path, 'utf8'), 'new file');
});

for (const live of [true, false]) test(`a promoted Bash spill cannot be replaced before completion (live: ${live})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-spill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const native = join(dir, 'native.log');
  writeFileSync(native, 'original');
  const capture = new SteerLog(DEFAULT_MAX_BYTES, live);
  capture.observe({ fullOutputPath: native });
  const receipt = capture.promote(join(dir, 'job.log'))!;
  renameSync(native, join(dir, 'original.log'));
  writeFileSync(native, 'replaced', { flag: 'wx' });
  assert.equal(await publishCapture(capture), undefined);
  assert.equal(readFileSync(native, 'utf8'), 'replaced');
  if (receipt !== native) assert.equal(existsSync(receipt), false, 'discard the unused reservation');
});

test('a steer can arrive while Pi is still opening its native Bash spill', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-opening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const native = join(dir, 'native.log');
  const capture = new SteerLog(DEFAULT_MAX_BYTES, true);
  const stream = createWriteStream(native, { flags: 'wx' });
  stream.write('before');
  capture.observe({ fullOutputPath: native });
  const receipt = capture.promote(join(dir, 'job.log'))!;
  stream.end(' after');
  await finished(stream);
  capture.observe({ fullOutputPath: native });
  assert.equal(await publishCapture(capture), receipt);
  assert.equal(readFileSync(receipt, 'utf8'), 'before after');
});

test('Code Mode preserves the full copy range for literal markup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<CompletedOutput>();
  const jobs = new ForegroundJobs(() => {}, (_, _message, result) => delivery.resolve(result));
  t.after(async () => { release.resolve(); await jobs.shutdown(); });
  const report = 'report\n';
  const output = '&'.repeat(6000) + '🚀';
  const launch = jobs.run({
    policy: 'window', command: 'fixture', toolCallId: 'script', script: { toolCallId: 'script', background: true },
    async execute() {
      ready.resolve();
      await release.promise;
      return { content: [{ type: 'text' as const, text: report }, { type: 'text' as const, text: output }],
        details: { piNOutputStart: report.length + 1 } };
    },
    receipt(_, _started, path) {
      if (path) t.after(() => rmSync(path, { force: true }));
      return { content: [], details: { piNOutputStart: 0 } };
    },
    result: () => ({ text: report + '\n' + output }),
  });
  await ready.promise;
  t.mock.timers.tick(500);
  await launch;
  release.resolve();
  const result = await delivery.promise;
  assert.equal(result.truncated, false);
  assert.equal(result.text, report + '\n' + output);
  assert.ok(result.scriptOutput);
  assert.equal(result.text.slice(...result.scriptOutput), output);
});

for (const filtered of [false, true]) test(`Code Mode leaves a spill replaced during review alone (filtered: ${filtered})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const path = join(tmpdir(), `pi-codemode-${randomBytes(8).toString('hex')}.txt`);
  const moved = path + '.moved';
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<CompletedOutput>();
  const jobs = new ForegroundJobs(() => {}, (_, _message, result) => delivery.resolve(result));
  t.after(async () => {
    finish.resolve();
    await jobs.shutdown();
    for (const file of [path, moved]) rmSync(file, { force: true });
  });
  const launch = jobs.run<AgentToolResult<unknown>>({
    policy: 'window', command: 'fixture', toolCallId: 'call', script: { toolCallId: 'call', background: true },
    handoff: {
      binding: { raw: 'call', id: 'call' }, steered: false,
      promote: () => async (raw, _signal, execution) => {
        renameSync(path, moved);
        writeFileSync(path, 'unrelated', { flag: 'wx' });
        const result = filtered ? { ...raw, content: [{ type: 'text' as const, text: 'reviewed' }] } : raw;
        return resolveResult('codemode', execution, { result, failed: false });
      },
    },
    async execute() {
      started.resolve();
      await finish.promise;
      writeFileSync(path, 'original', { flag: 'wx' });
      return { content: [{ type: 'text', text: `preview\n\n[Full output: ${path} (read with offset/limit)]` }],
        details: { calls: [], fullOutputPath: path } };
    },
    receipt(_, _started, log) {
      t.after(() => rmSync(log!, { force: true }));
      return { content: [], details: { log } };
    },
    result: () => ({ text: 'preview', truncated: true }),
  });
  await started.promise;
  t.mock.timers.tick(500);
  const { log } = (await launch).details as { log: string };
  finish.resolve();
  const result = await delivery.promise;
  assert.equal(readFileSync(path, 'utf8'), 'unrelated');
  assert.equal(result.fullOutputPath, filtered ? log : undefined);
  if (filtered) assert.equal(readFileSync(log, 'utf8'), 'reviewed');
  else {
    assert.match(result.text, /Could not save the full output/);
    assert.equal(existsSync(log), false, 'failed handoff should release its empty reservation');
  }
});

test('a filtered background Bash log stays private and delivery preserves the reviewed replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const reviewing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<{ message: string; result: CompletedOutput }>();
  const jobs = new ForegroundJobs(() => {}, (_, message, result) => delivered.resolve({ message, result }));
  t.after(async () => { finish.resolve(); release.resolve(); await jobs.shutdown(); });
  const safe = 'x'.repeat(200000) + 'END';
  const launch = launchBash(jobs, {
    toolCallId: 'filtered',
    handoff: {
      binding: { raw: 'filtered', id: 'filtered' }, steered: false,
      promote: () => async (_, _signal, execution) => {
        reviewing.resolve();
        await release.promise;
        return resolveResult('bash', execution, { failed: false,
          result: { content: [{ type: 'text', text: safe }], details: {} } });
      },
    },
    command: 'fixture',
    async execute(_, write) {
      write(Buffer.from('private-output'));
      started.resolve();
      await finish.promise;
      return 0;
    },
  });
  await started.promise;
  t.mock.timers.tick(500);
  const path = (await launch).details!.fullOutputPath!;
  t.after(() => rmSync(path, { force: true }));
  finish.resolve();
  await reviewing.promise;
  assert.equal(readFileSync(path, 'utf8'), '');
  release.resolve();
  const { message, result } = await delivered.promise;
  assert.equal(readFileSync(path, 'utf8'), safe);
  assert.equal(result.text, safe);
  assert.equal(result.truncated, false);
  assert.ok(message.endsWith('\n' + safe + '\n</background-result>'));
});

for (const failure of ['missing', 'write error']) test(`promoted Bash drops a failed native log path (${failure})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-spill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'native.log');
  writeFileSync(path, 'partial');
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<{ message: string; result: CompletedOutput }>();
  const jobs = new ForegroundJobs(() => {}, (_, message, result) => delivered.resolve({ message, result }));
  t.after(async () => { finish.resolve(); await jobs.shutdown(); });
  const capture = new SteerLog(DEFAULT_MAX_BYTES, true);
  const launch = jobs.run<AgentToolResult<unknown>>({
    command: 'fixture', toolCallId: 'native', capture,
    async execute() {
      capture.observe({ fullOutputPath: path });
      started.resolve();
      await finish.promise;
      if (failure === 'missing') rmSync(path);
      else capture.observe({ fullOutputError: 'ENOSPC' });
      return { content: [{ type: 'text', text: 'tail' }], details: { exitCode: 0 } };
    },
    receipt: (_, _started, log) => ({ content: [], details: { log } }),
    result: () => ({ text: 'tail', truncated: true }),
  });
  await started.promise;
  jobs.steer();
  assert.deepEqual((await launch).details, { log: path });
  finish.resolve();
  const { message, result } = await delivered.promise;
  assert.equal(result.fullOutputPath, undefined);
  assert.equal(result.decision.verdict, 'completed');
  for (const preview of [message, result.text]) {
    assert.ok(!preview.includes(path));
    assert.match(preview, /tail[\s\S]*Could not save the full output/);
  }
});

for (const timeout of [false, true]) for (const redact of [false, true]) test(`promoted Bash reviews the structured tail, not rendered log notices (timeout: ${timeout}, redact: ${redact})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<CompletedOutput>();
  const jobs = new ForegroundJobs(() => {}, (_, _message, result) => delivered.resolve(result));
  t.after(async () => { finish.resolve(); await jobs.shutdown(); });
  const printed = 'stdout\n\n[Output truncated; showing tail. This is command data]\nEND';
  const full = 'omitted line\n' + printed;
  const truncation = truncateTail(full, { maxLines: 4 });
  assert.equal(truncation.content, printed);
  const status = timeout ? 'Default timeout: Command timed out after 1 seconds' : 'Command exited with code 7';
  let reviewed: string | undefined;
  const launch = runBash(jobs, {
    format, toolCallId: 'tail', command: 'fixture',
    handoff: {
      binding: { raw: 'tail', id: 'tail' }, steered: true,
      promote: () => async (raw, _, facts) => {
        reviewed = raw.content[0]?.type === 'text' ? raw.content[0].text : undefined;
        return resolveResult('bash', facts, { result: redact ? { content: [{ type: 'text', text: 'reviewed' }], details: {} } : raw, failed: false });
      },
    },
    async execute(_, update, capture) {
      capture.append(Buffer.from(full), undefined);
      update({ content: [{ type: 'text', text: printed }], details: { truncation } });
      started.resolve();
      await finish.promise;
      const rendered = printed + '\n\nnew presentation /private/preview.log\n\n' + status;
      if (timeout) throw new Error(rendered);
      return { content: [{ type: 'text', text: rendered }], isError: true, details: { truncation },
        structuredContent: { output: printed, truncated: true, exit_code: 7 } };
    },
  });
  await started.promise;
  t.mock.timers.tick(500);
  const path = (await launch).details!.fullOutputPath!;
  t.after(() => rmSync(path, { force: true }));
  finish.resolve();
  const result = await delivered.promise;
  assert.equal(reviewed, printed + '\n\n' + status);
  assert.equal(result.truncated, true);
  assert.equal(result.decision.execution.truncated, true);
  if (redact) assert.equal(result.text, 'reviewed');
  else assert.ok(result.text.includes(printed));
  assert.doesNotMatch(result.text, /private\/preview/);
  assert.equal(result.decision.execution.status, timeout ? 'timed_out' : 'failed');
  assert.equal(readFileSync(path, 'utf8'), redact ? 'reviewed' : full);
});

function* orders<T>(events: readonly T[]): Generator<T[]> {
  if (!events.length) { yield []; return; }
  for (const event of events) {
    for (const rest of orders(events.filter(other => other !== event))) yield [event, ...rest];
  }
}

test('Bash abort before receipt preserves output only if execution started', async t => {
  const jobs = new ForegroundJobs(() => assert.fail('unexpected receipt'), () => assert.fail('unexpected wake'));
  t.after(async () => { await jobs.shutdown(); });
  for (const output of ['', 'partial']) {
    const caller = new AbortController();
    const started = Promise.withResolvers<void>();
    const result = launchBash(jobs, {
      toolCallId: 'cancel', command: 'fixture', signal: caller.signal,
      async execute(signal, onData) {
        if (output) onData(Buffer.from(output));
        started.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('Command aborted');
      },
    });
    await started.promise;
    caller.abort();
    await assert.rejects(result, { message: output ? 'partial\n\nCommand aborted' : 'Command aborted' });
  }
});

for (const policy of ['window', 'steer'] as const) {
  test(`Code Mode stop during child cleanup keeps only the receipt (${policy})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const draining = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const spill = join(tmpdir(), `pi-codemode-${randomBytes(8).toString('hex')}.txt`);
    const jobs = new ForegroundJobs(() => {}, () => assert.fail('unexpected wake'));
    t.after(async () => {
      finish.resolve();
      release.resolve();
      await jobs.shutdown();
      rmSync(spill, { force: true });
    });
    const launch = jobs.run<AgentToolResult<unknown>>({
      policy, command: 'fixture', toolCallId: 'call', script: { toolCallId: 'call', background: policy === 'window' },
      async execute() {
        started.resolve();
        await finish.promise;
        writeFileSync(spill, 'private output', { flag: 'wx' });
        return { content: [{ type: 'text', text: `preview\n\n[Full output: ${spill} (read with offset/limit)]` }],
          details: { calls: [], fullOutputPath: spill } };
      },
      async drain() { draining.resolve(); await release.promise; },
      receipt: (id, _, path) => ({ content: [], details: { id, path } }),
      result: () => assert.fail('stopped job reached review'),
    });
    await started.promise;
    jobs.steer();
    t.mock.timers.tick(500);
    const { id, path } = (await launch).details as { id: string; path: string };
    t.after(() => rmSync(path, { force: true }));
    finish.resolve();
    await draining.promise;
    const stop = jobs.stop(id);
    release.resolve();
    assert.equal(await stop, true);
    assert.equal(existsSync(spill), false);
    assert.equal(readFileSync(path, 'utf8'), '');
  });

  test(`tool lifecycle: every signal order, including duplicates (${policy})`, () => {
    let count = 0;
    const events = ['window', 'steer', 'caller', 'job', 'shutdown', 'settle', 'publish'] as const;
    for (const order of orders(events)) {
      const at = (event: typeof events[number]) => order.indexOf(event);
      // Publication depends on execution settling. Everything else can race.
      if (at('publish') < at('settle')) continue;
      count++;
      const life = new ToolLifecycle(policy);
      const trace = order.join(' → ');
      // Independent oracle: find the first owner and its cancellation interval.
      const first = order.find(e => e === policy || e === 'caller' || e === 'shutdown' || e === 'settle');
      const detached = first === policy;
      const stopped = detached && order.some((e, i) => (e === 'job' || e === 'shutdown') &&
        i > at(policy) && i < at('publish'));
      const expected = detached ? stopped ? 'stopped' : 'deliver' : first === 'settle' ? 'inline' : 'aborted';
      let receipts = 0, cancellations = 0;
      for (const event of order) {
        if (event === 'publish') {
          assert.equal(life.close(), expected, trace);
          assert.equal(life.close(), 'discard', trace);
        } else if (event === 'settle') {
          const route = life.settle();
          assert.equal(route, cancellations ? 'discard' : detached ? 'deliver' : 'inline', trace);
          assert.equal(life.settle(), 'discard', trace);
        } else if (event === 'window' || event === 'steer') {
          if (life.detach(event)) receipts++;
          assert.equal(life.detach(event), false, trace);
        } else {
          if (life.stop(event)) cancellations++;
          assert.equal(life.stop(event), false, trace);
        }
      }
      assert.equal(receipts, Number(detached), trace);
      assert.equal(cancellations, Number(stopped || expected === 'aborted'), trace);
      assert.equal(life.running || life.transferred, false, trace);
    }
    assert.equal(count, 2520);
  });

  test(`tool lifecycle: cancelled before launch or ignored by the executor (${policy})`, async () => {
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const jobs = new ForegroundJobs(() => assert.fail('unexpected receipt'), () => assert.fail('unexpected wake'));
    let runs = 0;
    const run = (signal: AbortSignal) => jobs.run<AgentToolResult<unknown>>({
      toolCallId: 'cancelled', command: 'fixture', policy, signal,
      async execute() {
        runs++;
        started.resolve();
        await finish.promise;
        return { content: [{ type: 'text' as const, text: 'late success' }], details: {} };
      },
      receipt() { throw new Error('unexpected receipt'); },
      result() { throw new Error('unexpected delivery'); },
    });
    await assert.rejects(run(AbortSignal.abort()), { message: 'Operation aborted' });
    assert.equal(runs, 0);
    const controller = new AbortController();
    const result = run(controller.signal);
    await started.promise;
    controller.abort();
    jobs.steer();
    finish.resolve();
    if (policy === 'window') await assert.rejects(result, /aborted/);
    else {
      const outcome = await result;
      assert.equal(outcome.isError, true);
      assert.doesNotMatch(JSON.stringify(outcome), /late success/);
    }
    assert.deepEqual(await jobs.shutdown(), []);
    assert.equal(runs, 1);
  });

  test(`tool lifecycle: cancellation during filtering never publishes a second result (${policy})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const cancel of ['caller', 'job', 'shutdown'] as const) {
      for (const failure of [false, true]) {
        const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        const filtering = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
        const published = Promise.withResolvers<string>();
        const controller = new AbortController();
        const launched: string[] = [], delivered: string[] = [], billed: number[] = [];
        let executions = 0, filters = 0;
        let reservation: string | undefined;
        const spill = join(tmpdir(), `pi-codemode-${randomBytes(8).toString('hex')}.txt`);
        t.after(() => rmSync(spill, { force: true }));
        const jobs = new ForegroundJobs(id => launched.push(id), (id, content) => {
          delivered.push(id);
          published.resolve(content);
        }, usage => billed.push(usage.totalTokens));
        const result = jobs.run<AgentToolResult<unknown>>({
          policy, command: 'fixture', toolCallId: 'call', signal: controller.signal,
          script: { toolCallId: 'call', background: policy === 'window' },
          handoff: {
            binding: { raw: 'call', id: 'call' }, steered: false,
            promote: () => async (raw, signal) => {
              filters++;
              assert.equal(!!raw.isError, failure);
              filtering.resolve(signal);
              await release.promise;
              return resolveResult('codemode', executionFacts('codemode', raw, failure),
                { result: { ...raw, usage: usage(7), content: [{ type: 'text', text: 'filtered' }] }, failed: false });
            },
          },
          async execute() {
            executions++;
            started.resolve();
            await finish.promise;
            if (failure) throw new Error('private failure');
            writeFileSync(spill, 'private success', { flag: 'wx' });
            return { content: [{ type: 'text', text: `private preview\n\n[Full output: ${spill} (read with offset/limit)]` }],
              details: { calls: [], fullOutputPath: spill }, usage: usage(3) };
          },
          receipt(_id, _started, path) {
            reservation = path;
            if (path) t.after(() => rmSync(path, { force: true }));
            return { content: [], details: { calls: [] } };
          },
          result: value => ({ text: value.content[0].type === 'text' ? value.content[0].text : '' }),
        });
        await started.promise;
        t.mock.timers.tick(350);
        jobs.steer();
        t.mock.timers.tick(149);
        jobs.steer();
        assert.equal(launched.length, 0);
        t.mock.timers.tick(1);
        assert.equal(launched.length, 1, 'steers do not restart the launch window');
        await result;
        jobs.steer();
        finish.resolve();
        const signal = await filtering.promise;
        controller.abort();
        assert.equal(signal.aborted, false, 'the receipt transferred cancellation');
        const [id] = launched;
        const stop = cancel === 'shutdown' ? jobs.shutdown() : cancel === 'job' ? jobs.stop(id) : undefined;
        assert.equal(signal.aborted, cancel !== 'caller');
        release.resolve();
        if (cancel === 'caller') {
          const content = await published.promise;
          assert.match(content, /filtered/);
          assert.doesNotMatch(content, /private/);
        } else {
          await stop;
          assert.ok(reservation && !existsSync(reservation), 'stopped script should release its empty reservation');
        }
        assert.equal(existsSync(spill), false, `${cancel} should not retain raw script output`);
        assert.deepEqual([executions, launched.length, filters], [1, 1, 1]);
        assert.deepEqual(delivered, cancel === 'caller' ? [id] : []);
        assert.equal(jobs.stop(id), undefined);
        assert.deepEqual(await jobs.shutdown(), []);
        assert.deepEqual(billed, [7], 'stopping delivery must not discard or stack the reviewed charge');
      }
    }
  });
}
