"""Run only in a new process. Never append to an archived group or reroll business failures."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import random
import subprocess
import time

import astra_profile as env
from astra_profile import HERE, ROOT, BENCH, PROFILE, require, trace_trial, trial, sample
from challenges import CASES

ARMS = ("base", "roles", "language")
META = HERE / "meta.json"
RAW = ROOT / ".tmp/ambient-astra/raw"
SEED = 613220
BASE = (HERE / "baseline.zh.txt").read_text(encoding="utf8")


def guide(arm):
    require(arm in ARMS, "unknown arm")
    text = BASE
    for before, after in trial.EDITS.get(arm, []):
        require(text.count(before) == 1, "guide drift")
        text = text.replace(before, after)
    return text


def render(draft, arm, description, selected=False):
    if arm == "base":
        return trace_trial.render(draft, arm, description, selected)
    form = dict(description=description)
    if selected:
        form.update(target="续接当前 Direct", continueCurrent=True)
    data = dict(destination=draft, form=form, guide=guide(arm))
    result = subprocess.run(["node",str(trace_trial.RENDERER)], input=json.dumps(data),
                            capture_output=True, encoding="utf8", check=True, timeout=40)
    require(result.stdout.count(draft["checkCommand"]) == 1 and draft["definitionPath"] in result.stdout,"draft")
    return result.stdout


def inputs():
    hashes = trace_trial.inputs()
    for p in [HERE / name for name in ("collect.py","astra_profile.py","PROTOCOL.md","baseline.zh.txt","renderer.ts.txt")]:
        hashes[p.relative_to(ROOT).as_posix()] = sample.digest(p)
    for original, frozen in [("ambientHook.zh.txt","baseline.zh.txt"), ("ambientHook.ts","renderer.ts.txt")]:
        key = "src/services/"+original
        require(hashes[key] == sample.digest(HERE / frozen), "product changed")
    return hashes


def schedule():
    rng = random.Random(SEED)
    cases = list(CASES)
    rng.shuffle(cases)
    jobs = {name:rng.sample(ARMS, len(ARMS)) for name in cases}
    return jobs, {arm:rng.sample(list(CASES),len(CASES)//2) for arm in ARMS[1:]}


def register(binary):
    jobs, first = schedule()
    draft = dict(definitionPath="/hook/hook.json",scriptsDirectory="/hook/scripts",localData="/hook/state",
                 referenceDirectory="/hook/reference",statusPath="/hook/hook-status.json",checkCommand="pi-n --check-hook 1 ID")
    demo = "原样 @@CURRENT@@ $1"
    raw = render(draft,"base",demo)
    for arm in ARMS[1:]:
        modified = raw
        for before, after in trial.EDITS[arm]:
            require(modified.count(before)==1,"isolation")
            modified = modified.replace(before,after)
        require(modified == render(draft,arm,demo),"changed extra text")
    variants = {a:hashlib.sha256(guide(a).encode()).hexdigest() for a in ARMS}
    require(len(set(variants.values()))==len(ARMS),"duplicate arm")
    sample.save(META,dict(profile=PROFILE, inputs=inputs(), variants=variants, binary=sample.digest(binary),
                           jobs=jobs, firstBase=first, seed=SEED, controls=sample.calibrate(),
                           seconds=300, observeSeconds=420))
    print("Registered",len(jobs),ARMS,PROFILE,flush=True)


def live(binary,parallel):
    plan = sample.load(META)
    def guard():
        require(inputs()==plan["inputs"] and sample.digest(binary)==plan["binary"],"input drift")
    guard()
    require(schedule()==(plan["jobs"],plan["firstBase"]) and plan["profile"]==PROFILE,"schedule")
    run = env.install(render)
    RAW.mkdir(exist_ok=True,parents=True)
    def wave(name):
        guard()
        arms = plan["jobs"][name]
        dest = RAW / (name+".json")
        if dest.exists(): return
        for num in range(1,4):
            directory = RAW / (name+"-"+str(num))
            if directory.exists(): continue
            directory.mkdir()
            print("START",time.strftime("%H:%M:%S"),name,num,flush=True)
            rows = []
            with ThreadPoolExecutor(len(arms)) as group:
                futures = [group.submit(run.one,a,name,1,{a:a}) for a in arms]
                for future in as_completed(futures):
                    r = trace_trial.finish(future.result())
                    sample.save(directory/(r["arm"]+".json"),r)
                    rows.append(r)
                    print("ROW",name,r["arm"],r["stage"],r.get("error",""),r["seconds"],r.get("trace",{}).get("verified"),bool(r.get("excluded")),flush=True)
            guard()
            if not any(r.get("excluded") for r in rows):
                sample.save(dest,sorted(rows,key=lambda r:ARMS.index(r["arm"])))
                print("LOCK",time.strftime("%H:%M:%S"),name,num,flush=True)
                return
            if any(r.get("error","").split(":")[-1] in ("auth","quota","rate-limit") for r in rows) or not any(r["trace"].get("verified") for r in rows):
                raise RuntimeError("Provider hold "+name)
        raise RuntimeError("Technical hold "+name)
    queue = iter(n for n in plan["jobs"] if not (RAW/(n+".json")).exists())
    with ThreadPoolExecutor(parallel) as pool:
        active = {pool.submit(wave,n) for _,n in zip(range(parallel),queue)}
        while active:
            done = next(as_completed(active))
            active.remove(done)
            done.result()
            name = next(queue,None)
            if name: active.add(pool.submit(wave,name))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--register",action="store_true")
    parser.add_argument("--live",action="store_true")
    parser.add_argument("--parallel",type=int,default=3,choices=(1,2,3))
    args = parser.parse_args()
    binary = Path(os.environ["AMBIENT_BENCH_BINARY"]).resolve(strict=True)
    if args.register: register(binary)
    if args.live: live(binary,args.parallel)
