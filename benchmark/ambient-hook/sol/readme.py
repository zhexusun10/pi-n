"""Real end-to-end Direct trials. Only --live starts the provider; never overwrite a phase."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import time

import api_profile
import lab
import readme_cases as tasks
from readme_cases import require

ARMS = ('slash', 'dialog')


def render(destination, form):
    output = subprocess.run(['node',str(lab.HERE/'entry.mjs')],
        input=json.dumps(dict(destination=destination,form=form)), text=True,encoding='utf8',
        capture_output=True,check=True,timeout=30)
    prompts=json.loads(output.stdout)
    for arm in ARMS:
        require(all(s in prompts[arm] for s in (*form.values(),destination['definitionPath'])), 'render')
        require(not prompts[arm].startswith('/ambient hook'), 'slash-line-leaked')
    return prompts


def assistants(base, sessions=None):
    for f in (base/'data/sessions').glob('*/*.jsonl'):
        if sessions is not None and not any(s in f.name for s in sessions): continue
        for line in f.read_text(encoding='utf8').splitlines():
            try: msg=json.loads(line).get('message',{})
            except ValueError: continue
            if msg.get('role')=='assistant': yield msg


def install(run):
    class Observed(run.Observed):
        # A provider's own retry loop can outlive the wall clock and look like
        # an author timeout. Preserve the explicit signal without storing raw text.
        blocked = False
        next_check = 0

        def tick(self):
            super().tick()
            if self.blocked or time.monotonic()<self.next_check: return
            self.next_check=time.monotonic()+.8
            for msg in assistants(self.base):
                if msg.get('stopReason')=='error' and run.classify_error(msg.get('errorMessage'))=='quota':
                    self.blocked=True
                    raise RuntimeError('usage limit')

    class Trial(run.Trial):
        def write_hook(self, arm, scenario, form):
            b=self.b
            b.save_profile(self.repo, lab.PROFILE)
            if self.case=='mail':
                b.author=b.start(self.repo, '你在排查客户报错。后续收到 Issue 编号和线索，只在 out/issue-<编号>.txt 追加一行，格式为「'+scenario.prefix+'|线索原文」，保留花括号。现在只回复 READY。')
                self.r['setup'].append(b.charge(b.settled(b.author)))
            d=b.hook_draft(self.repo,b.author)
            require(d.get('currentRunId')==b.author,'draft-binding')
            self.manifest=Path(d['definitionPath']); self.local=Path(d['localData'])
            self.conn=self.manifest.with_name('connection.json')
            task=render(d,form)[arm]
            self.r.update(entry='direct' if b.author else 'home',chars=len(task))
            self.stage('author');b.begin(self.manifest)
            if b.author: state=self.follow(b.author,task)
            else:
                b.author=b.start(self.repo,task)
                state=b.settled(b.author)
            self.r['authorSec']=round(time.monotonic()-b.started,2)
            self.r['author']=b.charge(state)
            self.stage('activation');self.activate();b.tick()
            self.definition=run.read_json(self.manifest)
            self.r.update(shape=run.shape(self.definition),definitionHash=lab.sha(self.manifest))
            require('on' in self.definition and set(self.definition)<=set('name project on listen handler prompt target'.split()),'not-seven-field')
            require(Path(self.connection['projectPath'])==self.repo,'wrong-project')
            require(self.local.is_dir(),'missing-local-data')
            if self.case in ('review','deprecated'): require(self.definition.get('listen'),'no-producer')
            require(not any(row[1] for row in self.receipts()),'premature-wake')

        def quiet_polls(self, scenario):
            page=scenario.server.pages[scenario.route]
            count=page['hits']
            run.until(lambda:page['hits']>=count+2,25)
            time.sleep(.9)
            receipts=self.receipts()
            require({r[1] for r in receipts if r[1]}==self.fresh,'unexpected-wake')
            require(sum(bool(r[1]) for r in receipts)==len(self.fresh),'repeated-wake')
            require(not any(r[2]=='failed' for r in receipts),'listener-delivery-failed')
            self.r.setdefault('quietPolls',[]).append(page['hits']-count)
            if not scenario.output: require(scenario.files()==scenario.initial,'premature-project-edit')

        def listener_wake(self):
            def submitted():
                for _,run_id,status,error,_ in self.receipts():
                    if status=='failed': raise AssertionError('delivery-'+run.classify_error(error))
                    if status=='submitted': return run_id
            rid=run.until(submitted,25)
            require(rid!=self.b.author,'not-fresh')
            self.fresh.add(rid);self.r['events'].append(['new','submitted'])
            self.stage('wake-1')
            state=self.b.settled(rid)
            require(state['planType']=='serial','not-direct')
            self.r['wake'].append(self.b.charge(state)|dict(destination='new',bytes=len(run.new_text(self.b,state,'user').encode())))

        def grade(self,arm):
            with tasks.feed() as web:
                scenario=tasks.Scenario(self.case,self.repo,web)
                self.write_hook(arm,scenario,scenario.prepare())
                self.stage('negative')
                scenario.drive(self)
                self.stage('isolation')
                expected={self.b.author,*self.fresh}
                observed={r[0] for r in run.rows(self.b.base/'data/events.sqlite','select distinct run_id from events')}
                require(observed==expected,'unexpected-run')
                receipts=self.receipts()
                require(len(self.r['wake'])==1 and sum(bool(r[1]) for r in receipts)==1,'extra-wake')
                require(all(r[2] in ('completed','ignored','submitted') for r in receipts),'invalid-receipt')
                if self.case=='issue':
                    target=self.b.api('snapshot',runId=next(iter(self.fresh)))
                    sessions={e['sessionId'] for e in target['executions']}
                    require(any('--test' in str(part.get('arguments',{}).get('command',''))
                                for msg in assistants(self.b.base,sessions) for part in msg.get('content',[])
                                if isinstance(part,dict) and part.get('type')=='toolCall' and part.get('name')=='bash'), 'no-test-run')
                self.stage('done');self.r['pass']=True

    run.Observed=Observed
    run.Trial=Trial


def live(run, stem):
    out=lab.HERE/(stem+'.jsonl')
    binary=Path(os.environ['AMBIENT_BENCH_BINARY']).resolve(strict=True)
    require(lab.sha(binary)==lab.BINARY,'wrong-binary')
    require(not out.exists() and not out.with_suffix('.meta.json').exists(),'output-exists')
    install(run)
    with run.sidecar() as raw:
        b=run.Observed(raw)
        models=b.api('provider_auth',version=1,operation='catalog')['models']
        require(any(m['provider']==run.PROVIDER and m['id']==run.MODEL and m['available'] and run.LEVEL in m['thinkingLevels'] for m in models),'profile-unavailable')
        repo=b.base/'check';repo.mkdir()
        b.messages(b.settled(b.start(repo,'只回复 OK。')))
    jobs=list(run.schedule(tasks.NAMES, ARMS, 1))
    files=api_profile.FILES+[lab.HERE/f for f in ('entry.mjs','readme_cases.py','readme.py','PROTOCOL.md')]
    meta=dict(inputs=lab.fingerprints(files),binary=lab.BINARY,profile=lab.PROFILE,workers=2,jobs=jobs)
    with out.with_suffix('.meta.json').open('x',encoding='utf8') as f: json.dump(meta,f,indent=2)
    with out.open('x',encoding='utf8') as f, ThreadPoolExecutor(max_workers=2) as pool:
        for i in range(0,len(jobs),2):
            require(lab.fingerprints(files)==meta['inputs'],'changed-inputs')
            pair=[pool.submit(run.one,*job,{arm:arm for arm in ARMS}) for job in jobs[i:i+2]]
            stop=False
            for result in pair:
                r=result.result()
                f.write(json.dumps(r,ensure_ascii=False)+'\n');f.flush()
                print(r['arm'],r['case'],r['stage'],r.get('error',''),flush=True)
                stop |= (not r.get('trace',{}).get('profileOK') or r['stage'] in ('setup','profile') or
                         any(x in r.get('error','') for x in ('quota','rate-limit','auth','unavailable')))
            if stop or lab.fingerprints(files)!=meta['inputs']:
                raise RuntimeError('infrastructure, profile or renderer changed; withhold ranking')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--live',required=True,choices=['workflows'],help='Uses real paid model calls; no fallback.')
    live(api_profile.configure(),parser.parse_args().live)
