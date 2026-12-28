"""Isolate the sequential adaptive harness per process. Never parallelize Trial.business within a process."""
import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
import json
import multiprocessing
import os
from pathlib import Path
import random
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0,str(HERE.parent/"adaptive"))
import run_suite as driver
import suite
from suite import ROOT, PROFILE, CASES, OPEN, sample, require, trace_trial, fingerprint

BASELINE = "language"
ARMS = (BASELINE,"state","intent")
SEED = 20261213
META = HERE/"meta.json"
RAW = ROOT/".tmp/ambient-adapt/raw"
BASE = (HERE/"baseline.zh.txt").read_text(encoding="utf8")
CHANGES = {
    "state": ("只把需要 coding agent 的部分交给对话。","涉及多次变化时，分清本次变化和截至当前的结果，按需求判断哪些事实应沿用、哪些要重新取得。"),
    "intent": ("续接可以引用已有约定。","把用户想达成的目的和判断交付是否合用的关键约束一并传给接手者。"),
}


def guide(arm):
    if arm==BASELINE: return BASE
    anchor,addition = CHANGES[arm]
    require(BASE.count(anchor)==1,"insertion point")
    return BASE.replace(anchor,anchor+addition)


def render(draft,arm,description,selected=False):
    if arm==BASELINE: return trace_trial.render(draft,arm,description,selected)
    return driver.render({"candidate":guide(arm)})(draft,"candidate",description,selected)


def schedule():
    jobs,first = driver.schedule(CASES,ARMS,SEED)
    return jobs,{"state":first,"intent":[c for c in OPEN if c not in first]}


def inputs():
    result = driver.inputs()
    for name in ("baseline.zh.txt","renderer.ts.txt","PROTOCOL.md","collect_round.py"):
        result[(HERE/name).relative_to(ROOT).as_posix()] = sample.digest(HERE/name)
    for live,frozen in (("ambientHook.zh.txt","baseline.zh.txt"),("ambientHook.ts","renderer.ts.txt")):
        k = "src/services/"+live
        require(result[k]==sample.digest(HERE/frozen),"product drift")
    return result


def register(binary):
    require(BASE==suite.baseline(),"wrong baseline")
    require(sample.digest(binary)==sample.load(suite.REGISTER)["binary"], "expected the same receiver as Astra Low")
    checks=suite.calibrate()
    require(sum(c["good"]+len(c["bad"]) for c in checks.values())==107,"calibration")
    draft=dict(definitionPath="/draft/hook.json",scriptsDirectory="/draft/scripts",localData="/draft/state",
               referenceDirectory="/draft/ref",statusPath="/draft/hook-status.json",checkCommand="pi-n --check-hook 1 ID")
    for selected in (False,True):
        if selected: draft.update(currentRunId="bound",currentMode="direct")
        request="原样 $1 @@CURRENT@@"
        product=render(draft,BASELINE,request,selected)
        for arm,(anchor,addition) in CHANGES.items():
            require(product.count(anchor)==1 and render(draft,arm,request,selected)==product.replace(anchor,anchor+addition),
                    "other differences")
    jobs, first = schedule()
    sample.save(META,dict(seed=SEED,baseline=BASELINE,profile=PROFILE,controls=checks,jobs=jobs,firstBase=first,
                          seconds=300,observeSeconds=420,inputs=inputs(),binary=sample.digest(binary),
                          variants={a:fingerprint(guide(a)) for a in ARMS}))
    print("Frozen",len(jobs),ARMS,PROFILE,flush=True)


def start_worker():
    global run
    run=suite.install(render)


def execute(name,arm):
    row=trace_trial.finish(run.one(arm,name,1,{arm:arm}))
    driver.clean(row)
    return row


def live(binary, parallel):
    meta=sample.load(META)
    require(schedule()==(meta["jobs"],meta["firstBase"]) and meta["profile"]==PROFILE,"schedule")
    def guard():
        require(inputs()==meta["inputs"] and sample.digest(binary)==meta["binary"],"inputs changed")
    guard()
    RAW.mkdir(parents=True,exist_ok=True)
    queue=iter(n for n in meta["jobs"] if not (RAW/(n+".json")).exists())
    tasks,groups={},{}
    with ProcessPoolExecutor(parallel*len(ARMS),mp_context=multiprocessing.get_context("spawn"),
                             initializer=start_worker) as pool:
        def submit(name):
            if name is None: return
            guard()
            folder=next((RAW/f"{name}-{i}" for i in range(1,4) if not (RAW/f"{name}-{i}").exists()),None)
            require(folder is not None,"technical hold "+name)
            folder.mkdir()
            groups[name]=[]
            print("START",time.strftime("%H:%M:%S"),folder.name,flush=True)
            for arm in meta["jobs"][name]:
                tasks[pool.submit(execute,name,arm)]=folder
        for _ in range(parallel):submit(next(queue,None))
        while tasks:
            ready=next(as_completed(tasks))
            folder=tasks.pop(ready)
            r=ready.result()
            name=r["case"]
            require(folder.name.startswith(name+"-"),"group mix")
            sample.save(folder/(r["arm"]+".json"),r)
            print("REC",name,r["arm"],r["stage"],r.get("error",""),r["seconds"],r["trace"].get("verified"),r.get("excluded",False),flush=True)
            group=groups[name]
            group.append(r)
            if len(group)!=len(ARMS):continue
            guard()
            require({x["arm"] for x in group}==set(ARMS),"incomplete group")
            if any(x.get("excluded") for x in group):
                require(not any(x.get("error","").split(":")[-1] in ("auth","quota","rate-limit") for x in group)
                        and any(x["trace"].get("verified") for x in group),"provider hold")
                submit(name)
            else:
                sample.save(RAW/(name+".json"),sorted(group,key=lambda x:ARMS.index(x["arm"])))
                print("LOCK",name,time.strftime("%H:%M:%S"),flush=True)
                submit(next(queue,None))


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--register",action="store_true")
    parser.add_argument("--live",action="store_true")
    parser.add_argument("--parallel",type=int,choices=(1,2,3),default=3)
    args=parser.parse_args()
    binary=Path(os.environ["AMBIENT_BENCH_BINARY"]).resolve(strict=True)
    if args.register:register(binary)
    if args.live:live(binary,args.parallel)
