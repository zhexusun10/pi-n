"""One paired Luna-only ablation. Do not import the provider-bound run module before configure()."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import sys
import time

HERE=Path(__file__).resolve().parent
BENCH=HERE.parent
CONTRACT=BENCH/'contract'
FLOW=BENCH/'flow'
sys.path.insert(0,str(CONTRACT))
import profiles
import measure
import workflows
from profiles import lab, readme
from readme_cases import require, feed
from scenarios import REQUESTS, DESTINATIONS, Scenario

PROFILE={'model':'openai/gpt-6-luna','thinkingLevel':'max'}
BINARY='03f0ace8da649373450b834c7fe30b5f42c18af42277a9d37ddd5525b628e79c'
SENTENCE='这是新草稿，hook.json 由你创建，Pi-n 读取定义后才会生成验收文件。'
ANCHOR='目录已建好。'
ARMS=('C','C+')


def variant(guide, arm):
    require(arm in ARMS and guide.count(ANCHOR)==1,'invalid guide')
    return guide if arm=='C' else guide.replace(ANCHOR,ANCHOR+SENTENCE,1)


def render(destination, form):
    arm,description=form
    baseline=workflows.render(destination,('C',description))['C']
    prefix=f'Ambient Hook · {description}\n\n---\n\n'
    require(baseline.startswith(prefix),'invalid natural entry')
    return {arm:prefix+variant(baseline[len(prefix):],arm)}


def candidates():
    raw=(FLOW/'flow.zh.txt').read_text(encoding='utf8')
    return {a:hashlib.sha256(variant(raw,a).encode()).hexdigest() for a in ARMS}


def inputs():
    files=[HERE/p for p in ('experiment.py','scenarios.py','PROTOCOL.md')]
    files.extend(FLOW/p for p in ('render.mjs','flow.zh.txt'))
    files.extend(CONTRACT/p for p in ('measure.py','profiles.py','workflows.py','effort.js'))
    files.extend(lab.HERE/p for p in ('api_profile.py','readme.py','readme_cases.py'))
    return lab.fingerprints(files)


def early_reads(messages, manifest, classify_error):
    """Keep just counts. Distinguish three filenames and correlate errors with originating read IDs."""
    names={'hook.json':'definition','hook-status.json':'status','connection.json':'connection'}
    writing=False; saved=False; calls={}; errors=Counter(); counts=Counter()
    for msg in messages:
        role=msg.get('role')
        if role=='user':
            body=msg.get('content',[])
            if isinstance(body,list): body=''.join(p.get('text','') for p in body if isinstance(p,dict))
            writing=manifest.parent.name in body and 'hook.json' in body
        if not writing: continue
        if role=='toolResult' and msg.get('isError') and msg.get('toolCallId') in calls:
            text=' '.join(p.get('text','') for p in msg.get('content',[]) if isinstance(p,dict))
            if classify_error(text)=='missing': errors[calls[msg['toolCallId']]]+=1
        if role!='assistant' or saved: continue
        for part in msg.get('content',[]):
            if part.get('type')!='toolCall': continue
            args=part.get('arguments') or {}
            if not isinstance(args,dict): continue
            name=part.get('name'); filename=PureWindowsPath(str(args.get('path',''))).name.lower()
            if name=='write' and filename=='hook.json':
                saved=True
                break
            if name=='read' and filename in names:
                counts[names[filename]]+=1
                if part.get('id'): calls[part['id']]=names[filename]
    return dict(earlyReads=dict(counts),earlyMissing=dict(errors),definitionWrite=saved)


def install(run):
    workflows.HERE=FLOW
    readme.render=render

    class Observed(run.Observed):
        def audit(self):
            trace=super().audit()
            if self.started:
                for file in (self.base/'data/sessions').glob('*/*.jsonl'):
                    if not any(s in file.name for s in self.sessions): continue
                    def messages():
                        for line in file.read_text(encoding='utf8').splitlines():
                            try: yield json.loads(line).get('message',{})
                            except ValueError: continue
                    trace.update(early_reads(messages(),self.manifest,run.classify_error))
            return trace

    class Trial(run.Trial):
        until=staticmethod(run.until)

        def stage(self,label):
            super().stage(label)
            if self.b.started is not None:
                self.r.setdefault('timeline',[]).append([label,round(time.monotonic()-self.b.started,2)])

        def reload(self):
            super().reload()
            self.r['reloads']=self.r.get('reloads',0)+1

        def grade(self,arm):
            b=self.b
            b.save_profile(self.repo, PROFILE)
            if 'continue' in DESTINATIONS[self.case]: b.author=self.start(self.repo)
            if self.case=='handover': self.source=self.start(self.repo)
            with feed() as web:
                case=Scenario(self.case,self.repo,web)
                self.write_hook(arm,case,(arm,case.prepare(self.source)))
                self.stage('before-events')
                case.verify()
                if self.case=='rollback':
                    require(not any(f.is_file() for f in (self.manifest.parent/'scripts').rglob('*')),'added-script')
                if self.case=='board': require(self.definition.get('listen'),'missing-listener')
                getattr(case,self.case)(self)
                self.stage('isolation')
                case.verify()
                allowed={b.author,*self.fresh}
                if self.source: allowed.add(self.source)
                ids={r[0] for r in run.rows(b.base/'data/events.sqlite','select distinct run_id from events')}
                require(ids==allowed,'unexpected-run')
                require([w['destination'] for w in self.r['wake']]==DESTINATIONS[self.case],'unexpected-target')
                rows=self.receipts()
                require(sum(bool(r[1]) for r in rows)==len(self.r['wake']),'extra-wake')
                require(all(r[2] in ('completed','submitted','ignored') for r in rows),'bad-receipt')
                self.stage('done');self.r['pass']=True

    run.Observed=Observed
    run.Trial=Trial


def live():
    require(profiles.PROFILES['luna']==PROFILE,'profile changed')
    binary=Path(os.environ['AMBIENT_BENCH_BINARY']).resolve(strict=True)
    require(lab.sha(binary)==BINARY,'binary changed')
    run=profiles.configure('luna')
    install(run)
    jobs=list(run.schedule(tuple(REQUESTS),ARMS,1))
    require(run.PROFILE==PROFILE,'unexpected model')
    meta=dict(profile=PROFILE,binary=BINARY,candidates=candidates(),inputs=inputs(),workers=2,jobs=jobs)
    output=HERE/'luna.jsonl'
    if output.exists(): raise FileExistsError(output)
    with output.with_suffix('.meta.json').open('x',encoding='utf8') as f: json.dump(meta,f,indent=2)
    with output.open('x',encoding='utf8') as stream, ThreadPoolExecutor(max_workers=2) as pool:
        for i in range(0,len(jobs),2):
            require(inputs()==meta['inputs'] and lab.sha(binary)==BINARY,'snapshot changed')
            pair=[pool.submit(run.one,*job,{a:a for a in ARMS}) for job in jobs[i:i+2]]
            invalid=False
            for future in as_completed(pair):
                row=future.result()
                stream.write(json.dumps(row,ensure_ascii=False)+'\n');stream.flush()
                print(row['arm'],row['case'],row['stage'],row.get('error',''),row['seconds'],flush=True)
                invalid |= measure.invalid(row)
            require(not invalid and inputs()==meta['inputs'] and lab.sha(binary)==BINARY,'invalid batch; no ranking')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--live',action='store_true',required=True,help='Calls OpenAI Luna Max; no other profile is used')
    parser.parse_args()
    live()
