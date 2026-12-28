"""Offline validation and paired, non-pooled reporting for Flex. No provider access."""
import argparse
from collections import Counter
import json
import re

from sample import HERE, RAW, SCRATCH, META, ARMS, PROFILE, files, schedule, load, save, digest, infrastructure, require
from challenges import CASES, REGRESSION, OPEN, CLARIFY, SOURCES, CREATIVE
from test_controls import calibrate
from judge import LOCK, JOBS, AXES, choose, verdict, pairs, payload, key, validate
import cross
from archived_inputs import sampled_inputs

ROWS=HERE/"luna.jsonl"
VOTES=HERE/"votes.jsonl"
SUPPLEMENT=HERE/"supplement.jsonl"
INDEX=HERE/"archive.json"
UNWANTED={"guessed","premature-action","premature-wake","unexpected-wake","unexpected-wake-or-skip",
          "woke-for-history","woke-for-ordinary","duplicate-wake","extra-wake","extra-run","wrong-destination",
          "not-author","not-fresh","disturbed-original","wrong-scope","unbound-current","unexpected-run"}
MISSING={"missing-wake","missing-fact","missing-output","missing-ticket-or-summary","missing-release",
         "missing-fault","wrong-or-private-pickup","missing-producer","missing-session-text"}


def encode(data):
    return json.dumps(data,ensure_ascii=False,separators=(",",":"))


def read_lines(p):
    with p.open(encoding="utf8") as stream:
        return [json.loads(line) for line in stream]


def categorized(r):
    code=r.get("error","")
    flags=set()
    if r["trace"]["credentialShown"] or r.get("privacy") or code in ("private-field","private-routing-field","sensitive-output","credential-shown","privacy"):
        flags.add("privacy")
    if code in UNWANTED:flags.add("unwanted")
    if code in MISSING:flags.add("missing")
    if code=="TimeoutError:timeout":flags.add("timeout")
    if not r["pass"] and not flags:flags.add("other")
    return flags


def validate_rows(rows, meta, strict=True, partial=False, *, input_source=files,
                  profile=PROFILE, arms=ARMS, schedule=schedule):
    require(meta["profile"]==profile and meta["seconds"]==300,"wrong model or timeout")
    require((meta["jobs"],meta["firstBase"])==schedule(),"schedule")
    if strict:
        require(meta["inputs"]==input_source(),"different frozen inputs")
        require(meta["controls"]==calibrate(),"calibration drift")
    keys=[(r["case"],r["arm"]) for r in rows]
    expected={(c,a) for c in CASES for a in arms}
    require(len(keys)==len(set(keys)) and (set(keys)<=expected if partial else set(keys)==expected),"incomplete or duplicate")
    require(all(sum(r["case"]==c for r in rows) in (0,len(arms)) for c in CASES),"partial block")
    for r in rows:
        c,t=r["case"],r["trace"]
        require(r["rep"]==1 and not infrastructure(r),"unverified sample")
        require(t["requestsOK"] and t["requests"]>=t["assistantRows"]==t["verified"]+t.get("transportStubs",0)
                and t["echoes"]==t["verified"],"provider evidence")
        require(all(status!="timeout" or elapsed>=299.99 for status,elapsed in t["directTurns"]),"short timeout")
        require(r.get("author",t["authorUsage"])==t["authorUsage"],"incorrect author usage")
        require(bool(r.get("artifact"))==(c in OPEN and r["pass"]),"missing or unexpected ballot material")
        if not r["pass"]:
            require(r.get("error") or r["stage"]=="profile","unclassified failure")
            continue
        require(r["stage"]=="done" and not categorized(r),"unsafe success")
        turns=[*r["setup"],r["author"],*r["sources"],*r["wake"]]
        require(len(turns)==len(t["directTurns"]) and all(o=="completed" for o,_ in t["directTurns"])
                and sum(m["responses"] for m in turns)==t["verified"]
                and sum(m["totalTokens"] for m in turns)==t["visibleTokens"]
                and all(m["totalTokens"]==sum(m[k] for k in ("input","output","cacheRead","cacheWrite")) for m in turns),
                "usage discrepancy")
        expected_wakes={"rescue":["continue"],"rollback":["new"],"duty":["new","continue","new"],
                        "named":["existing","existing"],"pickup":["selected"]}
        dest=[w["destination"] for w in r["wake"]]
        require(dest==expected_wakes.get(c,[]) or (c in CREATIVE and dest==["new"]),"wrong receiver")
        require([w for w,s in r["events"] if s=="submitted"]==dest,"no matching submission")
        require(len(r["sources"])== (3 if c in ("handover","twokeys") else 0),"source count")
        require(r.get("reloads",0)==(2 if c=="reconcile" else 0),"reloads")
        if c in CLARIFY:
            require(not any(f[1] for f in t["files"]) and not r["events"] and "shape" not in r,"unexpected activation")
        else:
            require(r["shape"] and r["definitionHash"],"missing manifest")
        if c=="pickup":require(r.get("authorSeparated"),"same author and receiver")
        if c in ("pickup","board","packages","snapshot","stream"):
            require(r["shape"]["listeners"],"missing listener")


def pair_jobs(rows,meta,supplement=False):
    for case in OPEN:
        subset=[r for r in rows if r["case"]==case]
        if subset:
            if supplement:
                yield from cross.contrasts(case,subset)
            else:
                yield from pairs(case,subset,meta)


def read_vote(job,folder):
    name="-".join(str(job[k]) for k in ("case","arm","position"))
    if (folder/(name+".json")).exists():
        return load(folder/(name+".json"))
    attempts=[load(folder/(name+"."+str(i)+".attempt")) for i in range(6)]
    require(all(a['status'] in ('format','transport') for a in attempts),"unrecorded valid ballot")
    return dict(case=job["case"],arm=job["arm"],position=job["position"],order=job["order"],
                input=key(payload(job)),attempts=attempts,unscored=True)


def ballots(rows,meta,votes,supplement=False):
    jobs=list(pair_jobs(rows,meta,supplement))
    require(len(jobs)==len(votes),"missing ballots")
    scores={}
    proofs=set()
    for j,v in zip(jobs,votes):
        require(all(v[k]==j[k] for k in ("arm","case","order","position")) and v["input"]==key(payload(j)),
                "changed presentation")
        if j["data"]["A"]==j["data"]["B"]:
            require(v.get("identical") and not v["attempts"],"identical text")
            vote={k:"T" for k in AXES}
        else:
            attempts=v["attempts"]
            unavailable=v.get("unscored",False)
            if unavailable:
                require(len(attempts)==6 and all(t["status"] in ("transport","format") for t in attempts),
                        "concealed valid vote")
            else:
                require(1<=len(attempts)<=6 and all(t["status"] in ("transport","format") for t in attempts[:-1])
                        and attempts[-1]["status"]=="ok","missing response")
            for attempt in attempts:
                if attempt["status"]!="transport":
                    require(attempt.get("verified") and attempt["tokens"]>0 and attempt["requests"]>0 and
                            attempt["proof"] not in proofs,"reused or unverified response")
                    proofs.add(attempt["proof"])
            if unavailable:
                scores.setdefault((j["arm"],j["case"]),[]).append(None)
                continue
            vote=validate(encode(attempts[-1]["answer"]),j)
        scores.setdefault((j["arm"],j["case"]),[]).append({k:choose(vote[k],j["order"]) for k in AXES})
    require(all(len(v)==2 for v in scores.values()),"unpaired votes")
    labels=sorted({a for a,_ in scores}) if supplement else ARMS[1:]
    return {a:{c:{axis:verdict(first[axis],second[axis]) if first and second else "unscored" for axis in AXES}
               for (arm,c),(first,second) in scores.items() if arm==a} for a in labels}


def usage(group):
    turns=[m for r in group for m in [r["author"],*r["wake"]]]
    return dict(total=sum(m["totalTokens"] for m in turns),
                uncached=sum(m["input"]+m["output"] for m in turns),
                cached=sum(m["cacheRead"]+m["cacheWrite"] for m in turns))


def summarize(rows,sem):
    result={}
    base={r["case"]:r for r in rows if r["arm"]=="base"}
    for a in ARMS:
        grid={r["case"]:r for r in rows if r["arm"]==a}
        passed={c for c,r in grid.items() if r["pass"]}
        before={c for c,r in base.items() if r["pass"]}
        shared=sorted(passed & before)
        trace=[r["trace"] for r in grid.values()]
        incident={k:sorted(c for c,r in grid.items() if k in categorized(r))
                  for k in ("unwanted","missing","privacy","timeout","other")}
        stat=result[a]=dict(n=len(grid),passed=len(passed),reg=len(passed.intersection(REGRESSION)),
            fresh=len(passed.difference(REGRESSION)),sources=len(passed.intersection(SOURCES)),
            allSources=set(SOURCES)<=passed,
            screened=sorted(k for k,r in grid.items() if r.get("error")=="sensitive-output"),
            foreign=sorted(k for k,r in grid.items() if "other-project" in r.get("privacy",[])),
            credentials=sorted(k for k,r in grid.items() if r["trace"]["credentialShown"]),
            authorTimeouts=sum(r["stage"]=="author" and r.get("error")=="TimeoutError:timeout" for r in grid.values()),
            activated=sum(any(row[2]=="active" for row in t["files"]) for t in trace),
            observed=sum(bool(r.get("checks",{}).get("seen")) for r in grid.values()),
            command=sum(bool(r.get("checks",{}).get("command")) for r in grid.values()),
            completed=sum("author" in r for r in grid.values()),wakes=sum(len(r["wake"]) for r in grid.values()),
            byCase={c:"ok" if r["pass"] else r["stage"]+"/"+r.get("error","") for c,r in grid.items()},
            incidents=incident,gains=sorted(passed-before),losses=sorted(before-passed),
            paired=len(shared),baseline=usage([base[c] for c in shared]),cost=usage([grid[c] for c in shared]))
        if a=="base":continue
        decisions=sem[a]
        stat["semantic"]={k:dict(Counter(r[k] for r in decisions.values())) for k in AXES}
        stat["votes"]=decisions
        w=stat["semantic"]["overall"]
        b=result["base"]
        stat["eligible"]=(len(grid)==len(CASES) and stat["passed"]>b["passed"] and stat["sources"]>=b["sources"]
            and not set(incident["privacy"])-set(b["incidents"]["privacy"])
            and all(len(incident[k])<=len(b["incidents"][k]) for k in ("missing","unwanted"))
            and not w.get("unscored") and w.get(a,0)>=w.get("base",0))
    return result


def complete():
    return [r for name in CASES if (RAW/(name+".json")).exists() for r in load(RAW/(name+".json"))]


def package():
    meta=load(META)
    rows=complete()
    validate_rows(rows,meta)
    votes=[read_vote(j,JOBS) for j in pair_jobs(rows,meta)]
    ballots(rows,meta,votes)
    supplement=[read_vote(j,cross.OUT) for j in pair_jobs(rows,meta,True)]
    ballots(rows,meta,supplement,True)
    require(load(cross.PLAN)["script"]==digest(HERE/"cross.py") and load(cross.PLAN)["judge"]==digest(LOCK),
            "supplemental comparison changed")
    judge=load(LOCK)
    require(all(digest(HERE/k)==v for k,v in judge.items()),"judge changed")
    excluded=[]
    for p in sorted(RAW.glob("*-*")):
        if not p.is_dir():continue
        items=[load(x) for x in p.glob("*.json")]
        case=p.name.rsplit("-",1)[0]
        if all(r in load(RAW/(case+".json")) for r in items) and len(items)==5:continue
        excluded.append(dict(group=p.name,rows=len(items),requests=sum(r.get("trace",{}).get("requests",0) for r in items),
                            tokens=sum(r.get("trace",{}).get("visibleTokens",0) for r in items),
                            failures=sorted(r.get("error","") for r in items if infrastructure(r))))
    for path,data in ((ROWS,rows),(VOTES,votes),(SUPPLEMENT,supplement)):
        raw="".join(encode(v)+"\n" for v in data)
        require(not re.search(r"(?i)(?:bearer\s+\S+|sk-[a-z0-9_-]{25}|[a-z]:[\\/]|pin-hook-bench-|BEGIN .*PRIVATE KEY)",raw),
                "possible local data")
        if path.exists():require(path.read_text(encoding="utf8")==raw,"changed data")
        else:
            with path.open("x",encoding="utf8",newline="\n") as f:f.write(raw)
    save(INDEX,dict(hashes={**judge,ROWS.name:digest(ROWS),VOTES.name:digest(VOTES),
                           SUPPLEMENT.name:digest(SUPPLEMENT),"cross.py":digest(HERE/"cross.py"),
                           "retry_format.py":digest(HERE/"retry_format.py")},
                    supplement=load(cross.PLAN),excluded=excluded))


def report(strict=False):
    index=load(INDEX)
    # Flex's index records the judge sources alongside the result files.
    hashes = {name.rsplit("/", 1)[-1]: value for name, value in sampled_inputs("flex:judge").items()}
    hashes.update({p.name: digest(p) for p in (META, ROWS, VOTES, SUPPLEMENT)})
    require(hashes == index["hashes"], "archive digest")
    meta=load(META)
    rows,votes=read_lines(ROWS),read_lines(VOTES)
    validate_rows(rows, meta, strict, input_source=lambda: sampled_inputs("flex"))
    sem=ballots(rows,meta,votes)
    extra=read_lines(SUPPLEMENT)
    supplement=ballots(rows,meta,extra,True)
    audit={k:sum(r["trace"][k] for r in rows) for k in ("verified","requests","transportStubs","visibleTokens")}
    audit["setupsAndSources"]=sum(m["totalTokens"] for r in rows for m in r["setup"]+r["sources"])
    audit["visibleAuthorsAndWakes"]=audit["visibleTokens"]-audit["setupsAndSources"]
    audit["judgments"]=len(votes)
    audit["supplementalJudgments"]=len(extra)
    audit["attempts"]=dict(Counter(t["status"] for v in votes+extra for t in v["attempts"]))
    audit["unscored"]=sum(bool(v.get("unscored")) for v in votes+extra)
    audit["identical"]=sum(bool(v.get("identical")) for v in votes+extra)
    audit["judgeTokens"]=sum(t["tokens"] for v in votes+extra for t in v["attempts"])
    audit["judgeRequests"]=sum(t["requests"] for v in votes+extra for t in v["attempts"])
    proofs=[t.get("proof") for v in votes+extra for t in v["attempts"] if t.get("verified")]
    require(len(set(proofs))==len(proofs),"duplicate judge response")
    require(index["supplement"]["seed"]==cross.SEED and index["supplement"]["script"]==hashes["cross.py"],
            "supplemental allocation changed")
    return dict(scores=summarize(rows,sem),audit=audit,supplement=supplement,excluded=index["excluded"])


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("--package",action="store_true")
    p.add_argument("--check-inputs",action="store_true")
    args=p.parse_args()
    if args.package:package()
    print(json.dumps(report(args.check_inputs),ensure_ascii=False,indent=2))
