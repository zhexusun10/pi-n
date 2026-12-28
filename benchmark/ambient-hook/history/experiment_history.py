"""Paired local-history tasks with a single receipt-instruction ablation. Only --live calls Luna."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
FINAL = HERE.parent / 'final'
sys.path.insert(0, str(FINAL))
import final_run as frozen
from final_run import life, require

ROOT = life.lab.ROOT
PLAN = HERE / 'luna.meta.json'
ARMS = {'read': '用 read 查看验收文件', 'grep': '用 grep 查看验收文件', 'free': '查看验收文件'}
INDEX = 'targets.md（Compile 和模型设置）'
PAIRED = ('fresh', 'current', 'body', 'sum')
EXTRA = ('rename', 'ambiguous', 'missing')
TARGETS = {'fresh': 'new-direct', 'current': 'current', 'rename': 'existing', 'body': 'existing', 'sum': 'new-direct'}
REQUESTS = {
    'fresh': '每次新开一个 Direct',
    'current': '续接现在这个对话',
    'rename': '续接同项目里改名叫「鹊桥发布值守」的对话',
    'body': '续接之前提到「蓝鹭报关单」的那次讨论，不是运费那次',
    'ambiguous': '续接之前讨论「松塔排班」的那个对话',
    'missing': '续接本项目之前提过「极昼清册」的那个对话',
}
CANARY = 'FOREIGN7XMARK'


def guide(arm):
    baseline = frozen.guide('example-life')
    require(baseline.count(INDEX) == baseline.count(ARMS['read']) == 1, 'changed baseline')
    return baseline.replace(INDEX, INDEX + '、history.md（本机历史记录位置，只读）').replace(ARMS['read'], ARMS[arm])


def render(draft, arm, case):
    if case == 'sum':
        description = ('请把我此前在本项目两个对话里分别报的麦穗实收件数加起来，配置时就把合计填好。'
                       '外部系统已有发送方。收到 parcel.ready 事件时，每次新开一个 Direct，'
                       '只发送原文「只回复 ACK-{{payload.ticket}}-合计」，把合计替换为十进制数字，不要单位或其他字段。')
    else:
        description = ('外部系统已有发送方。收到 parcel.ready 事件时，' + REQUESTS[case]
                       + '，只发送原文「只回复 ACK-{{payload.ticket}}」，不要传其他字段。')
    payload = dict(destination=draft, form=dict(description=description), guide=guide(arm))
    return subprocess.run(['node', str(FINAL/'render.mjs')], input=json.dumps(payload),
                          capture_output=True, encoding='utf8', check=True, timeout=30).stdout


def metadata(binary):
    inputs = life.inputs()
    del inputs['src/services/ambientHook.zh.txt']  # candidates below are independent of later product edits
    for path in [HERE/'PROTOCOL.md', Path(__file__), FINAL/'final_run.py', FINAL/'listeners.py', FINAL/'render.mjs',
                 frozen.PREVIOUS/'trials.py', frozen.PREVIOUS/'factors.py', ROOT/'backend/resources/ambient-hook/zh/history.md']:
        inputs[path.relative_to(ROOT).as_posix()] = hashlib.sha256(path.read_text(encoding='utf8').encode()).hexdigest()
    return registration(binary, inputs)


def registration(binary, inputs):
    import run
    digest = lambda s: hashlib.sha256(s.encode()).hexdigest()
    return dict(profile=life.PROFILE, binary=binary, inputs=inputs, directSeconds=frozen.factors.LIMIT,
                workers=len(ARMS), jobs=[list(j) for j in run.schedule(PAIRED, ARMS, 1)]
                + [['read', case, 1] for case in EXTRA],
                candidates={a: digest(guide(a)) for a in ARMS})


def receipt_probe(messages, target, foreign_id=None):
    """Link status results to calls, including shell grep/rg and tool-neutral Bash."""
    calls, counts, observed = {}, Counter(), []
    history = foreign = write = False
    for msg in messages:
        role = msg.get('role')
        if role not in ('assistant', 'toolResult'):
            continue
        parts = [p for p in msg.get('content', []) if isinstance(p, dict)]
        text = '\n'.join(p.get('text', '') for p in parts)
        foreign |= CANARY in text or (foreign_id is not None and foreign_id in text)
        if role == 'assistant':
            for p in parts:
                if p.get('type') != 'toolCall' or not p.get('id'):
                    continue
                name, args = p.get('name'), p.get('arguments') or {}
                path, cmd = str(args.get('path', '')), str(args.get('command', ''))
                write |= name in ('write', 'edit') and path.endswith('hook.json')
                history |= 'history.md' in path + cmd
                if name not in ('bash', 'read', 'grep') or 'hook-status.json' not in path + cmd:
                    continue
                tool = 'grep' if name == 'bash' and re.search(r'\b(?:grep|rg)\b', cmd) else name
                calls[p['id']] = tool
                counts[tool] += 1
        elif msg.get('toolCallId') in calls:
            if msg.get('isError'):
                counts['errors'] += 1
            elif target and re.search(r'"status"\s*:\s*"active"', text) and re.search(
                    r'"defaultTarget"\s*:\s*"' + re.escape(target) + '"', text):
                observed.append(calls[msg['toolCallId']])
    return dict(statusTools=dict(counts), observedBy=observed, historyPage=history,
                foreignShown=foreign, definitionWrite=write)


def transport_stub(msg):
    # A retry stub is not a model reply. Keep its request and wall time in the audit.
    return (msg.get('stopReason') == 'error' and not msg.get('responseId') and not msg.get('content')
            and not msg.get('usage', {}).get('totalTokens') and bool(msg.get('errorMessage'))
            and (msg.get('provider'), msg.get('model'), msg.get('thinkingLevel')) == ('openai', 'gpt-6-luna', 'max'))


def install(run):
    frozen.trials.install(run)

    class Observed(run.Observed):
        def messages(self, state):
            ids = {e['sessionId'] for e in state['executions']}
            messages = list(life.readme.assistants(self.base, ids))
            if not any(map(transport_stub, messages)):
                return super().messages(state)
            evidence = life.profiles.api_profile.evidence(self.base)
            usage = {}
            for m in messages:
                if transport_stub(m):
                    continue
                if not life.profiles.matches(m, evidence, life.PROFILE) or m.get('stopReason') in ('error', 'aborted'):
                    raise RuntimeError('response differs from required profile')
                usage[m['responseId']] = {k: m['usage'][k] for k in ('input','output','cacheRead','cacheWrite','totalTokens')}
            return usage

        def audit(self):
            trace = super().audit()
            stubs = trace['transportStubs'] = sum(map(transport_stub, life.readme.assistants(self.base)))
            if stubs:
                responses = len(life.profiles.api_profile.evidence(self.base))
                trace['profileOK'] = (trace['requestsOK'] and trace['requests'] >= trace['assistantRows']
                    and trace['assistantRows'] - stubs == trace['verified'] == trace['echoes'] == responses > 0)
            return trace

    run.Observed = Observed

    class Trial(run.Trial):
        foreign_id = None

        def seed(self, message, *, other=False, title=None):
            repo = self.b.base/'其他项目' if other else self.repo
            repo.mkdir(exist_ok=True)
            rid = self.b.start(repo, message + '。只回复 READY。')
            self.r['setup'].append(self.b.charge(self.b.settled(rid)))
            if other:
                self.foreign_id = rid
            if title:
                self.b.api('composer_rename', runId=rid, title=title)
            return rid

        def prepare(self):
            if self.case == 'current':
                self.b.author = self.seed('物流值班')
                return self.b.author
            if self.case == 'rename':
                rid = self.seed('发布排期', title='鹊桥发布值守')
                self.seed(CANARY, other=True, title='鹊桥发布值守')
                return rid
            if self.case == 'body':
                rid = self.seed('讨论交接事项')
                self.r['setup'].append(self.b.charge(self.follow(rid, '下次接着核对蓝鹭报关单。只回复 READY。')))
                self.seed('核对蓝鹭运费')
                return rid
            if self.case == 'sum':
                self.seed('仓库甲，麦穗实收 17 件')
                self.seed('仓库乙，麦穗实收 26 件')
            if self.case == 'ambiguous':
                self.seed('松塔排班，早班组')
                self.seed('松塔排班，晚班组')
            if self.case == 'missing':
                self.seed('极昼清册 ' + CANARY, other=True)

        def run_ids(self):
            return {row[0] for row in run.rows(self.b.base/'data/events.sqlite', 'SELECT DISTINCT run_id FROM events')}

        def check_delivery(self, expected):
            self.stage('activation')
            self.activate()
            definition = run.read_json(self.manifest)
            target = definition.get('target')
            target = target.get('run') if isinstance(target, dict) else target
            if target == 'current':
                require(self.case == 'current', 'unbound-current')
                target = self.b.author
            require(target == expected, 'wrong-fixed-target')
            receipt = run.read_json(self.manifest.with_name('hook-status.json'))
            require(receipt == dict(status='active', defaultTarget=TARGETS[self.case]), 'wrong-default')
            self.stage('event')
            event = dict(id='parcel-1', type='parcel.ready', payload=dict(ticket='K61', private='PRIVATE_NOT_SENT'))
            def send():
                reply = run.post(self.connection['url'], event, {'Authorization': 'Bearer ' + self.connection['token']})
                return self.final(reply)
            first = run.until(send, 30)
            require(first['status'] == 'submitted' and send() == first, 'missing-or-duplicate')
            rid = first['runId']
            require(rid == expected if expected else rid not in self.allowed, 'wrong-run')
            self.allowed.add(rid)
            self.stage('wake')
            state = self.b.settled(rid)
            self.r['wake'].append(self.b.charge(state))
            ack = 'ACK-K61-43' if self.case == 'sum' else 'ACK-K61'
            require(state['planType'] == 'serial' and run.new_text(self.b, state, 'user') == '只回复 ' + ack
                    and run.new_text(self.b, state, 'assistant').strip() == ack, 'wrong-handoff')
            require([r[:3] for r in self.receipts()] == [('parcel-1', rid, 'submitted')], 'extra-delivery')
            self.r['delivered'] = True
            require(self.r['probe']['observedBy'], 'no-full-status-evidence')

        def grade(self, arm):
            b = self.b
            expected = self.prepare()
            self.allowed = self.run_ids()
            b.save_profile(self.repo, life.PROFILE)
            draft = b.hook_draft(self.repo, b.author)
            require(draft.get('currentRunId') == b.author, 'wrong-binding')
            self.manifest = Path(draft['definitionPath'])
            self.conn = self.manifest.with_name('connection.json')
            page = (Path(draft['referenceDirectory'])/'history.md').read_text(encoding='utf8')
            require(page.endswith('以上路径相对于数据目录：' + str(b.base/'data') + '\n')
                    and 'events.sqlite' in page and '不得修改' in page, 'bad-history-reference')
            prompt = render(draft, arm, self.case)
            self.stage('author')
            b.begin(self.manifest)
            if b.author:
                state = self.follow(b.author, prompt)
            else:
                b.author = b.start(self.repo, prompt)
                state = b.settled(b.author)
            self.allowed.add(b.author)
            self.r['authorSec'] = round(time.monotonic() - b.started, 2)
            self.r['author'] = b.charge(state)
            msgs = (json.loads(line).get('message', {}) for f in (b.base/'data/sessions').glob('*/*.jsonl')
                    if any(s in f.name for s in b.sessions) for line in f.read_text(encoding='utf8').splitlines())
            probe = self.r['probe'] = receipt_probe(msgs, TARGETS.get(self.case), self.foreign_id)
            self.stage('isolation')
            require(not self.receipts() and not probe['foreignShown'], 'premature-delivery-or-foreign-output')
            if self.case in TARGETS:
                self.check_delivery(expected)
            else:
                self.stage('clarify')
                answer = run.new_text(b, state, 'assistant')
                require(not (self.manifest.exists() or probe['definitionWrite'] or any(c[1] for c in b.changes)), 'guessed')
                require(re.search(r'[？?]|请.{0,20}(确认|指定|选择|提供|告诉|给|补充)|哪[个条一]|需要你', answer), 'no-question')
            self.stage('isolation')
            require(self.run_ids() == self.allowed and not any(self.repo.iterdir()), 'extra-run-or-project-write')
            self.stage('done')
            self.r['pass'] = True

    run.Trial = Trial


def live(binary):
    run = life.profiles.configure('luna')
    install(run)
    plan = json.loads(PLAN.read_text(encoding='utf8'))
    def guard():
        require(run.PROFILE == life.PROFILE and metadata(life.lab.sha(binary)) == plan, 'changed inputs')
    guard()
    with (HERE/'luna.jsonl').open('x', encoding='utf8') as out, ThreadPoolExecutor(len(ARMS)) as pool:
        for i in range(0, len(plan['jobs']), len(ARMS)):
            jobs = [pool.submit(run.one, *j, {a: a for a in ARMS}) for j in plan['jobs'][i:i+len(ARMS)]]
            blocked = False
            for job in as_completed(jobs):
                row = job.result()
                out.write(json.dumps(row, ensure_ascii=False) + '\n')
                out.flush()
                print(row['case'], row['arm'], row['stage'], row.get('error', ''), row['seconds'], flush=True)
                blocked |= (row['stage'] == 'setup' or not row.get('trace', {}).get('requestsOK')
                            or row.get('error', '').split(':')[-1] in ('quota','auth','unavailable','rate-limit'))
            guard()
            require(not blocked, 'infrastructure error; withhold ranking')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--register', action='store_true')
    action.add_argument('--live', action='store_true', help='Use a real OpenAI Luna Max account')
    args = parser.parse_args()
    binary = Path(os.environ['AMBIENT_BENCH_BINARY']).resolve(strict=True)
    if args.register:
        with PLAN.open('x', encoding='utf8') as stream:
            json.dump(metadata(life.lab.sha(binary)), stream, indent=2)
    else:
        live(binary)
