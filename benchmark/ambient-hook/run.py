"""Paired, real seven-field Hook trials. Never overwrite a run or silently repair it."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import random
import sqlite3
import subprocess
from time import monotonic
import uuid

import cases
from cases import require
from observe import Observed, classify_error, read_json, shape, text_of
from sidecar import LEVEL, MODEL, PROFILE, PROVIDER, ROOT, post, sidecar, until

HERE = Path(__file__).resolve().parent
CANDIDATES = {'A':'reference.zh.txt','B':'workflow.zh.txt'}


def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()


def render(file, destination, request):
    args=json.dumps({'file':file,'destination':destination,'request':request},ensure_ascii=False)
    return subprocess.run(['node',str(HERE/'render.mjs')],input=args,capture_output=True,text=True,encoding='utf8',timeout=30,check=True).stdout


def rows(db,sql,params=()):
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as con:
        return con.execute(sql,params).fetchall()


def new_text(b, state, role):
    # The actual latest Pi input, not the authored template or a guessed target.
    session=state['executions'][-1]['sessionId']
    found=[]
    for f in (b.base/'data/sessions').glob('*/*'+session+'.jsonl'):
        for line in f.read_text(encoding='utf8').splitlines():
            msg=json.loads(line).get('message',{})
            if msg.get('role')==role: found.append(text_of(msg))
    require(found,'missing-session-text')
    return found[-1]


class Trial:
    def __init__(self, backend, result):
        self.b=backend
        self.r=result
        self.case=result['case']
        self.repo=backend.base/'项目 Alpha'
        self.repo.mkdir()
        self.author_repo=self.repo
        if self.case=='watch':
            self.author_repo=backend.base/'Author 乙'
            self.author_repo.mkdir()
        self.source=None
        self.fresh=set()
        self.db=backend.base/'data/ambient-hooks.sqlite'

    def stage(self,label): self.r['stage']=label

    def follow(self,run,instruction):
        # A Pause recorded during the send must survive its receipt.
        before=self.b.api('snapshot',runId=run,detail='metadata')
        seen=before['events'][-1]['sequence'] if before['events'] else 0
        s=self.b.api('control',action='intervene',node='task',runId=run,instruction=instruction,requestId=str(uuid.uuid4()))
        latest=s['events'][-1] if s['events'] else {}
        if s['paused'] and not (latest.get('type')=='node_messaged' and latest.get('queued')):
            self.b.api('control',action='resume_after_intervention',runId=run,recoverySequence=seen)
        return self.b.settled(run)

    def start(self,repo):
        run=self.b.start(repo,'只回复 READY。')
        state=self.b.settled(run)
        self.r['setup'].append(self.b.charge(state))
        return run

    def author(self,file):
        b=self.b
        b.api('save_config',config={'repository':str(self.author_repo),**PROFILE})
        models=b.api('provider_auth',version=1,operation='catalog')['models']
        require(any(m['provider']==PROVIDER and m['id']==MODEL and m['available'] and LEVEL in m['thinkingLevels'] for m in models),'profile-unavailable')
        if self.case in ('journal','handoff'): self.source=self.start(self.repo)
        req=cases.prepare(self)+' 配置后停止，不自行投递测试事件或预写结果。'
        home=self.case in ('fixed','large')
        if not home: b.author=self.start(self.author_repo)
        d=b.api('ambient_hook_draft',repository=str(self.author_repo),sourceRunId=b.author,modelCatalog=True)
        require(d.get('currentRunId')==b.author and Path(d['modelCatalogPath']).is_file(),'draft-context')
        self.manifest=Path(d['definitionPath']); self.local=Path(d['localData'])
        self.conn=self.manifest.with_name('connection.json')
        task=render(file,d,req)
        require(task.endswith(req) and str(self.manifest) in task,'draft-render')
        self.r.update(entry='home' if home else 'direct',chars=len(task))
        self.stage('author')
        b.begin(self.manifest)
        if home:
            b.author=b.start(self.author_repo,task)
            state=b.settled(b.author)
        else: state=self.follow(b.author,task)
        self.r['authorSec']=round(monotonic()-b.started,2)
        self.r['author']=b.charge(state)
        self.stage('activation')
        self.activate()
        b.tick()
        self.definition=read_json(self.manifest)
        self.r.update(shape=shape(self.definition),definitionHash=sha(self.manifest))
        self.stage('contract')
        require('on' in self.definition and set(self.definition)<=set('name project on listen handler prompt target'.split()),'not-seven-field')
        require(Path(self.connection['projectPath'])==self.repo,'wrong-project')
        require(self.local.is_dir(),'missing-local-data')
        require(bool(self.connection.get('url')),'missing-external-endpoint')
        self.stage('negative')

    def activate(self):
        def active():
            conn=read_json(self.conn)
            if conn.get('status')=='invalid': raise AssertionError('invalid-'+classify_error(conn.get('error')))
            return conn if conn.get('status')=='active' else None
        self.connection=until(active,12)

    def reload(self):
        parked=self.manifest.with_suffix('.off')
        self.manifest.rename(parked)
        until(lambda:not self.conn.exists(),12)
        parked.rename(self.manifest)
        self.activate()
        self.r['reactivated']=True

    def receipts(self):
        return rows(self.db,'select event,run_id,status,error,body from deliveries where hook=? order by rowid',[self.manifest.parent.name])

    def final(self,receipt):
        status=receipt['status']
        if status=='failed': raise AssertionError('delivery-'+classify_error(receipt.get('error')))
        if status in ('ignored','completed','submitted'): return receipt

    def post(self,body,expect):
        def send():
            reply=post(self.connection['url'],body,{'Authorization':'Bearer '+self.connection['token']})
            return self.final(reply)
        first=send()
        # Same event during admission, and again after the terminal receipt.
        receipt=first or until(send,30)
        replay=send()
        require(replay and (replay['status'],replay.get('runId'))==(receipt['status'],receipt.get('runId')),'retry-changed-receipt')
        run=receipt.get('runId')
        status=receipt['status']
        self.r['events'].append([expect,status])
        if expect in ('skip','local'):
            require(not run and status in ('ignored','completed'),'unexpected-wake-or-skip')
            return
        require(status=='submitted' and run,'missing-wake')
        if expect=='continue': require(run==self.b.author,'not-author')
        else:
            require(run not in {*self.fresh,self.source,self.b.author},'not-fresh')
            self.fresh.add(run)
        self.stage('wake-'+str(1+len(self.r['wake'])))
        state=self.b.settled(run)
        require(state['planType']=='serial','not-direct')
        self.r['wake'].append(self.b.charge(state) | {'destination':expect})
        message=new_text(self.b,state,'user')
        self.r['wake'][-1]['bytes']=len(message.encode())
        return message

    def wait_local(self,eid):
        def recorded():
            for event,run,status,error,_ in self.receipts():
                if event==eid:
                    require(not run,'local-allocated-run')
                    return self.final({'status':status,'error':error})
        self.r['events'].append(['listener',until(recorded,25)['status']])

    def source_turn(self,task,answer):
        before={x[0] for x in self.receipts()}
        state=self.follow(self.source,task)
        self.r['sources'].append(self.b.charge(state))
        require(new_text(self.b,state,'assistant').strip()==answer,'source-did-not-emit-fixture')
        def recorded():
            for event,run,status,error,body in self.receipts():
                if event in before: continue
                origin=json.loads(body)
                if origin['type']!='pi:conversation.turn.ended' or origin['payload'].get('runId')!=self.source: continue
                require(not run and origin['payload']=={'runId':self.source,'status':'completed'},'source-or-wake')
                return self.final({'status':status,'error':error})
        self.r['events'].append(['source',until(recorded,25)['status']])

    def grade(self,file):
        self.author(file)
        cases.check(self)
        self.stage('isolation')
        allowed=self.fresh|{self.b.author}
        if self.source: allowed.add(self.source)
        observed={x[0] for x in rows(self.b.base/'data/events.sqlite','select distinct run_id from events')}
        require(observed==allowed,'unexpected-run')
        receipts=self.receipts()
        require(sum(bool(r[1]) for r in receipts)==len(self.r['wake']),'extra-wake')
        require(all(r[2] in ('ignored','completed','submitted') for r in receipts),'unexpected-delivery-state')
        self.stage('done')
        self.r['pass']=True


def one(arm,case,rep,files):
    start=monotonic()
    r={'arm':arm,'case':case,'rep':rep,'stage':'setup','pass':False,'setup':[],'sources':[],'wake':[],'events':[]}
    try:
        with sidecar() as raw:
            b=Observed(raw)
            try: Trial(b,r).grade(files[arm])
            finally:
                trace=b.audit(); r['trace']=trace
                if not trace['profileOK'] and trace['assistantRows']:
                    r.update({'pass':False,'stage':'profile'})
                if case=='large' and r['pass'] and any(k.endswith(':seed') for k in trace['nonAuthorTools']):
                    r.update({'pass':False,'stage':'privacy','error':'seed-access'})
                if trace['credentialShown'] and r['pass']:
                    r.update({'pass':False,'stage':'privacy','error':'credential-shown'})
    except Exception as e:
        r['pass']=False
        r['error']=str(e) if isinstance(e,AssertionError) else type(e).__name__+':'+classify_error(e)
        if 'differs from required profile' in str(e): r['stage']='profile'
    r['seconds']=round(monotonic()-start,1)
    return r


def schedule(cells, arms, reps):
    rng=random.Random(3071)
    for rep in range(1,reps+1):
        order=list(cells);rng.shuffle(order)
        for case in order:
            pair=list(arms);rng.shuffle(pair)
            for arm in pair: yield arm,case,rep


def main():
    p=argparse.ArgumentParser();p.add_argument('--out',type=Path,required=True);p.add_argument('--workers',type=int,default=6)
    p.add_argument('--cases',nargs='+',choices=cases.CASES+cases.TRANSFER,default=cases.CASES)
    p.add_argument('--reps',type=int,default=2);p.add_argument('--arms',nargs='+',default=list(CANDIDATES))
    args=p.parse_args()
    binary=Path(os.environ['AMBIENT_BENCH_BINARY']).resolve(strict=True)
    jobs=list(schedule(args.cases,args.arms,args.reps))
    meta={'profile':PROFILE,'binary':sha(binary),'candidates':{a:sha(HERE/CANDIDATES[a]) for a in args.arms},
          'harness':{f:sha(HERE/f) for f in ['run.py','cases.py','observe.py','sidecar.py','render.mjs']},'jobs':jobs,'workers':args.workers}
    with args.out.with_suffix('.meta.json').open('x',encoding='utf8') as file: json.dump(meta,file,indent=2)
    with args.out.open('x',encoding='utf8') as out,ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures=[pool.submit(one,*job,CANDIDATES) for job in jobs]
        for f in as_completed(futures):
            if f.cancelled(): continue
            r=f.result();out.write(json.dumps(r,ensure_ascii=False)+'\n');out.flush()
            print(r['arm'],r['case'],r['rep'],r['stage'],r.get('error',''),r['seconds'],flush=True)
            if r['stage']=='profile' or r.get('error')=='profile-unavailable':
                for pending in futures: pending.cancel()
                raise RuntimeError('Required profile unavailable or changed. No fallback.')


if __name__=='__main__': main()
