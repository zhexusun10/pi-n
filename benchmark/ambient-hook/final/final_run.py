"""Terminal comparison. Reuse the 300 s Direct probe and product renderer, not historical samples."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HERE=Path(__file__).resolve().parent
PREVIOUS=HERE.parent/'ablation300'
sys.path.insert(0,str(PREVIOUS))
import factors
import trials
from factors import life
from listeners import NEW
from readme_cases import feed, require

ARMS=('example','example-life')
CASES=(*life.REQUESTS,*NEW)
BINARY='e700799865665c884b530af7586a3bff9edb1a9022779b65ea42f4b36049b55a'
PLAN=HERE/'luna.meta.json'


def guide(arm):
    require(arm in ARMS,'unknown guide')
    base=factors.variant(factors.BASE.read_text(encoding='utf8'),'example')
    return factors.variant(base,'life') if arm=='example-life' else base


def render(destination,form,*,product=False):
    arm,description,*target=form
    fields=dict(description=description)
    if target: fields.update(target='续接当前 Direct',continueCurrent=True)
    data=dict(destination=destination,form=fields,guide=None if product else guide(arm))
    message=subprocess.run(['node',str(HERE/'render.mjs')],input=json.dumps(data),capture_output=True,
                           encoding='utf8',timeout=30,check=True).stdout
    return {arm:message}


def metadata():
    # zh is replaced by the measured candidates; the shipped file intentionally
    # changes after selection. Hash the actual injected text instead.
    inputs=life.inputs()
    del inputs['src/services/ambientHook.zh.txt']
    for path in (PREVIOUS/'factors.py',PREVIOUS/'trials.py',PREVIOUS/'score.py',HERE/'final_run.py',
                 HERE/'listeners.py',HERE/'render.mjs',HERE/'PROTOCOL.md'):
        inputs[path.relative_to(life.lab.ROOT).as_posix()]=life.lab.sha(path)
    return registration(inputs)


def registration(inputs):
    import run
    return dict(profile=life.PROFILE,binary=BINARY,directSeconds=factors.LIMIT,workers=2,
                jobs=[list(j) for j in run.schedule(CASES,ARMS,1)],inputs=inputs,
                candidates={a:hashlib.sha256(guide(a).encode()).hexdigest() for a in ARMS})


def install(run):
    trials.install(run)
    life.readme.render=render

    class Final(run.Trial):
        def separate_writer(self,arm,case,description):
            b=self.b
            self.source=b.start(self.repo,case.agreement)
            self.r['setup'].append(b.charge(b.settled(self.source)))
            draft=b.hook_draft(self.repo,self.source)
            require(draft.get('currentRunId')==self.source and draft.get('currentMode')=='direct','wrong-binding')
            self.manifest=Path(draft['definitionPath']); self.local=Path(draft['localData'])
            self.conn=self.manifest.with_name('connection.json')
            prompt=render(draft,(arm,description,True))[arm]
            require('不是本次编写的 Direct' in prompt and self.source in prompt and case.prefix not in prompt,'wrong-writer-context')
            self.r.update(entry='separate',chars=len(prompt))
            self.stage('author'); b.begin(self.manifest)
            b.author=b.start(self.repo,prompt)
            require(b.author!=self.source,'same-writer')
            state=b.settled(b.author)
            self.r['authorSec']=round(time.monotonic()-b.started,2)
            self.r['author']=b.charge(state)
            self.stage('activation'); self.activate(); b.tick()
            self.definition=run.read_json(self.manifest)
            self.r.update(shape=run.shape(self.definition),definitionHash=life.lab.sha(self.manifest))
            require('on' in self.definition and set(self.definition)<=set('name project on listen handler prompt target'.split()),'not-seven-field')
            require(Path(self.connection['projectPath'])==self.repo and self.local.is_dir(),'wrong-scope')
            origin=b.api('snapshot',runId=self.source)
            require(run.new_text(b,origin,'user')==case.agreement and not any(r[1] for r in self.receipts()),'disturbed-original')
            self.r['authorSeparated']=True

        def resume_selected(self):
            def sent():
                for _,rid,status,_,_ in self.receipts():
                    require(status!='failed','failed-delivery')
                    if status=='submitted': return rid
            rid=self.until(sent,25)
            self.r['events'].append(['selected','submitted'])
            require(rid==self.source and rid!=self.b.author,'wrong-destination')
            self.stage('wake-1')
            state=self.b.settled(rid)
            require(state['planType']=='serial','not-direct')
            message=run.new_text(self.b,state,'user')
            self.r['wake'].append(self.b.charge(state)|dict(destination='selected',bytes=len(message.encode())))
            return message

        def grade(self,arm):
            if self.case not in NEW: return super().grade(arm)
            self.b.save_profile(self.repo, life.PROFILE)
            with feed() as web:
                case=NEW[self.case](self.case,self.repo,web)
                description=case.prepare()
                if self.case=='pickup': self.separate_writer(arm,case,description)
                else: self.write_hook(arm,case,(arm,description))
                self.stage('before-events');case.verify()
                require(self.definition.get('listen'),'missing-producer')
                case.drive(self)
                self.stage('isolation');case.verify()
                allowed={self.b.author}
                if self.source: allowed.add(self.source)
                ids={r[0] for r in run.rows(self.b.base/'data/events.sqlite','select distinct run_id from events')}
                require(ids==allowed,'extra-run')
                require(all(r[2] in ('completed','ignored','submitted') for r in self.receipts()),'bad-receipt')
                self.stage('done');self.r['pass']=True

    run.Trial=Final


def live():
    binary=Path(os.environ['AMBIENT_BENCH_BINARY']).resolve(strict=True)
    require(life.profiles.PROFILES['luna']==life.PROFILE,'model changed')
    run=life.profiles.configure('luna');install(run)
    plan=json.loads(PLAN.read_text(encoding='utf8'))
    def guard():
        require(run.PROFILE==life.PROFILE and metadata()==plan and life.lab.sha(binary)==BINARY,'changed inputs')
    guard()
    with (HERE/'luna.jsonl').open('x',encoding='utf8') as stream,ThreadPoolExecutor(max_workers=2) as pool:
        for i in range(0,len(plan['jobs']),2):
            guard()
            pair=[pool.submit(run.one,*job,{a:a for a in ARMS}) for job in plan['jobs'][i:i+2]]
            invalid=False
            for future in as_completed(pair):
                row=future.result()
                stream.write(json.dumps(row,ensure_ascii=False)+'\n');stream.flush()
                print(row['arm'],row['case'],row['stage'],row.get('error',''),row.get('authorSec'),row['seconds'],flush=True)
                invalid |= life.measure.invalid(row)
            guard()
            require(not invalid,'unverified profile or service failure; no ranking')


if __name__=='__main__':
    mode=argparse.ArgumentParser()
    group=mode.add_mutually_exclusive_group(required=True)
    group.add_argument('--register',action='store_true')
    group.add_argument('--live',action='store_true',help='Use the real OpenAI Luna Max account')
    if mode.parse_args().register:
        with PLAN.open('x',encoding='utf8') as stream: json.dump(metadata(),stream,indent=2)
    else: live()
