// Exercise only the two live entry points: a description, with or without a selected target.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, watch: null },
});
try {
  const { ambientHookPrompt } = await server.ssrLoadModule('/src/services/ambientHook.ts');
  const { ambientHookSummary, authoredHookId } = await server.ssrLoadModule('/src/services/ambientHookMessage.ts');
  const directory = String.raw`D:\用户 文件\@@CURRENT@@\$1\ambient-hooks\owner\draft-42`;
  const destination = {
    definitionPath: `${directory}\\hook.json`, scriptsDirectory: `${directory}\\scripts`,
    localData: `${directory}\\localData`, dataRoot: '/unrelated/root',
    referenceDirectory: `${directory}\\reference`, modelCatalogPath: `${directory}\\models.jsonl`,
  };
  const description = '保留 @@DATA@@、$& 和 {{payload.ref}}\n\n---\n\n不要替换 @@CHECK@@';
  const checkCommand = `'${directory}\\pi-n' --check-hook 12345 draft-42`;
  for (const language of ['zh-CN', 'en-US']) {
    const render = (context, form = {}) => ambientHookPrompt(
      { ...destination, checkCommand, ...context }, { description, ...form }, language);
    const prompt = render({});
    const prefix = `Ambient Hook · ${description}\n\n---\n\n`;
    assert.ok(prompt.startsWith(prefix));
    assert.equal(ambientHookSummary(prompt), description);
    assert.equal(authoredHookId(prompt), 'draft-42');
    const guide = prompt.slice(prefix.length);
    assert.equal(guide.split('\n').filter(line => line === checkCommand).length, 1);
    assert.doesNotMatch(guide, /hook-status\.json/);
    assert.match(guide, /(?:必须有 on.*至少设置 handler 或 prompt|include on and at least one of handler or prompt)/);
    assert.ok(guide.includes(language === 'zh-CN' ? '"handler":"处理脚本路径"' : '"handler":"path to handler script"'));
    assert.ok(guide.includes(language === 'zh-CN' ? '"listen":{"stdout":"监听脚本路径"}' : '"listen":{"stdout":"path to listener script"}'));
    assert.doesNotMatch(guide, /scripts\/(?:main|watch)\.py/);
    const lifecycle = language === 'zh-CN'
      ? '按用户需求决定何时处理、何时通知、何时结束。三者可以有不同的条件。'
      : "Use the user's request to decide when to act, when to notify and when to stop. Each can have different conditions.";
    assert.equal(guide.split(lifecycle).length, 2);
    assert.match(guide, /restartDelayMs.*2000/);
    assert.ok(guide.includes('"finished":true'));
    const events = await readFile(new URL(
      `../../backend/resources/ambient-hook/${language.slice(0, 2)}/events.md`, import.meta.url), 'utf8');
    assert.match(events, /restartDelayMs.*100.*86400000.*2000/);
    assert.ok(events.includes('{"finished":true}'));
    assert.ok(events.includes('{"finished":true,"event":{"id":"...","type":"...","payload":{}}}'));
    assert.ok(guide.includes(language === 'zh-CN'
      ? '把用户想达成的目的和判断交付是否合用的关键约束一并传给接手者。'
      : 'Tell the recipient what the user wants to achieve and which constraints determine whether the result will meet that need.'));
    assert.match(guide, /listen.*on .*?(?:外部事件|external event).*type/);
    assert.match(guide, /(?:限定到本项目.*请用户确认|limit the search to this project.*ask the user)/);
    assert.match(guide, language === 'zh-CN' ? /新草稿，hook\.json 由你创建/ : /new draft: you create hook\.json/);
    for (const key of ['retryable', 'invalid', 'path', 'hint', 'finished', 'listenerTransports', 'defaultTarget']) {
      assert.ok(guide.slice(guide.indexOf(checkCommand) + checkCommand.length).includes(key), key);
    }
    for (const text of [destination.definitionPath, destination.scriptsDirectory, destination.localData,
      destination.referenceDirectory, 'PI_N_ACTIVE_RUN_ID', 'pi:conversation.turn.ended',
      'handler', 'PI_N_LOCAL_DATA', 'PI_N_SOURCE_LOG_BYTES', 'events.md', 'inputs.md', 'targets.md', 'history.md',
      '"target":{"mode":"direct"}', '{{inputs.a}}', '{"wake":false}']) assert.ok(guide.includes(text), text);
    assert.doesNotMatch(guide, /report\.ready|@@POSITION@@|@@QUESTIONS@@|@@CHECK@@|"target":"current"/);
    assert.doesNotMatch(guide, /undefined|wakeEvent|triggerScript|dynamicPrompt|matchFields|targetRunId|thinkingLevels|\/unrelated\/root/);
    assert.doesNotMatch(guide, /models\.jsonl|PI_N_HOOK_TOKEN|Authorization:/);

    assert.throws(() => render({ checkCommand: undefined }), /missing check command/);
    const compile = render({ currentRunId: 'compile-42', currentMode: 'compile' });
    assert.ok(compile.includes('compile-42') && compile.includes('"target":"current"') && compile.includes('PI_N_ACTIVE_RUN_ID'));
    assert.match(compile, /Compile.*(?:不是本次编写的|not the writing) Direct/);
    const context = { currentRunId: 'run-42', currentMode: 'direct', sourceLogPath: '/sessions/原始 @@LOCAL@@/test.jsonl' };
    const direct = render(context);
    assert.match(direct, /defaultTarget (应为|is) current/);
    assert.doesNotMatch(direct, /PI_N_ACTIVE_RUN_ID|models\.jsonl|test\.jsonl/);
    const separate = render(context, { separateWriter: true });
    assert.ok(separate.includes('run-42') && separate.includes('PI_N_ACTIVE_RUN_ID'));
    const target = language === 'zh-CN' ? '续接当前 Direct' : 'Continue this Direct';
    const selected = render(context, { target, continueCurrent: true });
    assert.ok(ambientHookSummary(selected).endsWith(target));
    assert.match(selected, /run-42.*(?:不是本次编写的|not the writing) Direct/);
    assert.ok(selected.includes('"target":"current"') && !selected.includes('PI_N_ACTIVE_RUN_ID'));
  }
  console.log('Live Hook prompts: literal requests, binding and required check command verified.');
} finally { await server.close(); }
