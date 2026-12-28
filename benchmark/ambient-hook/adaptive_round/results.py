"""Validate sealed groups, actual provider use and independent swapped ballots. No model calls."""
import argparse
import json
from collections import Counter
from statistics import median

import collect_round as study
from collect_round import ARMS, BASELINE, CASES, HERE, META, OPEN, PROFILE, RAW, driver, require, suite
import ballots
import results_flex as legacy
import trace_events
from sample import digest, load, save, infrastructure
from archived_inputs import sampled_inputs

ROWS = HERE/"rows.jsonl"
VOTES = HERE/"votes.jsonl"
INDEX = HERE/"archive.json"


def incidents(row):
    flags = legacy.categorized(row)
    diff = row.get("difference",{}).get("kind")
    if diff in ("missing-file","missing") or row.get("error")=="missing-code": flags.add("missing")
    if diff in ("duplicate","extra"): flags.add("excess-output")
    if len(flags)>1: flags.discard("other")
    return flags


def check_success(r):
    case, trace = r["case"],r["trace"]
    require(r["stage"]=="done" and not incidents(r) and not r.get("difference"),"unsafe success")
    turns = [*r["setup"],r["author"],*r["sources"],*r["wake"]]
    require(len(turns)==len(trace["directTurns"]) and all(o=="completed" for o,_ in trace["directTurns"])
            and sum(m["responses"] for m in turns)==trace["verified"]
            and sum(m["totalTokens"] for m in turns)==trace["visibleTokens"]
            and all(m["totalTokens"]==sum(m[k] for k in ("input","output","cacheRead","cacheWrite")) for m in turns),
            "usage mismatch")
    dest=[w["destination"] for w in r["wake"]]
    expected={"rescue":["continue"],"duty":["new","continue","new"],"named":["existing","existing"],
              "pickup":["selected"],"venue":["new","new"]}
    if case in OPEN and case not in suite.CLARIFY:
        require(all(k=="new" for k in dest) and len(dest)<=(2 if case=="relay" else 1),"unexpected creative wake")
    else:
        require(dest==expected.get(case,[]),"wrong receiver")
    require([w for w,s in r["events"] if s=="submitted"]==dest,"unmatched submission")
    require(len(r["sources"])==(3 if case in ("handover","twokeys") else 0),"source count")
    require(r.get("reloads",0)=={"amend":2,"rules":1,"reconcile":2}.get(case,0),"reload count")
    if case in suite.CLARIFY:
        require(not any(f[1] for f in trace["files"]) and not r["events"] and "shape" not in r,"unexpected activation")
    else:
        require(r["shape"] and r["definitionHash"],"missing manifest")
    if case=="pickup": require(r.get("authorSeparated"),"writer resumed")
    if case in ("pickup","board","snapshot","stream"):require(r["shape"]["listeners"],"no listener")
    if case=="relay":require(all(f"readings-{i}" in dict(r["timeline"]) for i in range(2)),"missing shift")


def verify(rows, meta, strict=False, partial=False, *, input_source=study.inputs):
    require(meta["profile"]==PROFILE and meta["baseline"]==BASELINE and meta["seconds"]==300
            and meta["observeSeconds"]==420 and meta["seed"]==study.SEED,"registration")
    require(meta["variants"]=={a:study.fingerprint(study.guide(a)) for a in ARMS},"guide mismatch")
    require(study.schedule()==(meta["jobs"],meta["firstBase"]),"schedule")
    if strict:
        require(meta["inputs"]==input_source(),"changed inputs")
        require(meta["controls"]==suite.calibrate(),"changed controls")
    expected={(n,a) for n in CASES for a in ARMS}
    keys={(r["case"],r["arm"]) for r in rows}
    require(len(keys)==len(rows) and (keys<=expected if partial else keys==expected),"missing or duplicate")
    for case in CASES:
        g=[r for r in rows if r["case"]==case]
        if g:
            require(len(g)==3 and len({r["chars"]-len(study.guide(r["arm"])) for r in g})==1,"unmatched forms")
    for r in rows:
        t=r["trace"]
        require(not r.get("excluded") and not r.get("auditErrors") and not t.get("auditErrors") and
                r["rep"]==1 and not infrastructure(r),"unverified sample")
        require(t["requestsOK"] and t["requests"]>=t["assistantRows"]==t["verified"]+t.get("transportStubs",0)
                and t["echoes"]==t["verified"],"profile evidence")
        require(all(o!="timeout" or elapsed>=299.99 for o,elapsed in t["directTurns"]),"short timeout")
        require(r.get("author",t["authorUsage"])==t["authorUsage"],"wrong usage")
        require(bool(r.get("artifact"))==(r["case"] in OPEN and r["pass"]),"unexpected ballot material")
        require(r["milestones"]==trace_events.milestones(r) and
                r["checks"]==trace_events.counts(r["tools"],t.get("deadlineSec",float("inf"))),"trace mismatch")
        if t.get("afterDeadline"):
            require(not r["pass"] and r["stage"]=="author" and not r["events"],"late probes")
        if r["pass"]: check_success(r)
        else: require(r.get("error"), "no failure reason")


def current():
    return [r for c in CASES if (RAW/(c+".json")).exists() for r in load(RAW/(c+".json"))]


def counts(rows):
    return {k:sum(r["trace"].get(k,0) for r in rows) for k in ("verified","requests","transportStubs","visibleTokens")}


def excluded():
    other=[]
    for folder in sorted(RAW.glob("*-*")):
        if not folder.is_dir(): continue
        group = [load(p) for p in folder.glob("*.json")]
        locked = load(RAW/(folder.name.rsplit("-",1)[0]+".json"))
        if len(group)==len(ARMS) and all(r in locked for r in group):continue
        other.append(dict(group=folder.name,rows=len(group),**counts(group),
                          reasons=[r.get("error","audit") for r in group if r.get("excluded")]))
    return other


def archive():
    meta, rows = load(META), current()
    verify(rows,meta,True)
    votes=legacy.read_lines(VOTES)
    ballots.ballots(rows,meta,votes)
    plan=load(ballots.CACHE/"judge.meta.json")
    require(plan["inputs"]==ballots.inputs() and plan["profile"]==PROFILE and plan["firstBase"]==meta["firstBase"],"judge inputs")
    for vote in votes:driver.clean(vote)
    text="".join(driver.clean(r)+"\n" for r in rows)
    if ROWS.exists():require(ROWS.read_text("utf8")==text,"archive mismatch")
    else:
        with ROWS.open("x", encoding="utf8",newline="\n") as out:out.write(text)
    save(INDEX,dict(hashes={p.name:digest(p) for p in (ROWS,META,VOTES)},judge=plan,excluded=excluded()))


def recommend(baseline, candidate, arm):
    scores=candidate["semantic"]["overall"]
    wins,losses=scores.get(arm,0),scores.get(BASELINE,0)
    safety=all(len(candidate["incidents"][k])<=len(baseline["incidents"][k])
               for k in ("unwanted","missing","excess-output"))
    return (candidate["passed"]>=baseline["passed"] and candidate["night"]>=baseline["night"]
            and safety and set(candidate["incidents"]["privacy"])<=set(baseline["incidents"]["privacy"])
            and not scores.get("unscored") and wins>=losses
            and (candidate["passed"]>baseline["passed"] or wins>losses))


def summarize(rows,sem):
    table={}
    passed={a:{r["case"] for r in rows if r["arm"]==a and r["pass"]} for a in ARMS}
    common=sorted(set.intersection(*passed.values()))
    for arm in ARMS:
        group=[r for r in rows if r["arm"]==arm]
        done=[r["authorSec"] for r in group if "authorSec" in r]
        actual=passed[arm]
        table[arm]=s=dict(
            passed=len(actual),retained=len(actual.intersection(suite.RETAINED)),
            new=len(actual.intersection(suite.NEW)),night=len(actual.intersection(suite.NIGHT)),
            open=len(actual.intersection(OPEN)),
            gains=sorted(actual-passed[BASELINE]),losses=sorted(passed[BASELINE]-actual),
            failures={r["case"]:[r["stage"],r.get("error"),r.get("difference")] for r in group if not r["pass"]},
            incidents={flag:[r["case"] for r in group if flag in incidents(r)]
                       for flag in ("unwanted","missing","excess-output","privacy","timeout","other")},
            approved=sum("activeReport" in r["milestones"] for r in group),
            invalid=[r["case"] for r in group if "invalidReport" in r["milestones"]],
            recovered=[r["case"] for r in group if "activeAfterInvalid" in r["milestones"]],
            medianAuthorSec=round(median(done),2) if done else None,
            cost=legacy.usage([r for r in group if r["case"] in common]))
        if arm!=BASELINE:
            s["semantic"]={k:dict(Counter(pair[k] for pair in sem[arm].values())) for k in legacy.AXES}
            s["byCase"]=sem[arm]
            s["retest"]=len(group)==len(CASES) and recommend(table[BASELINE],s,arm)
    return dict(scores=table,shared=common,audit=counts(rows))


def results(strict=True):
    meta, index = load(META),load(INDEX)
    require(all(digest(p)==index["hashes"][p.name] for p in (ROWS,META,VOTES)), "archive drift")
    require(index["judge"]["profile"]==PROFILE and index["judge"]["firstBase"]==meta["firstBase"],"judge schedule")
    if strict: require(index["judge"]["inputs"]==sampled_inputs("adaptive_round:judge"),"judge drift")
    rows,votes=legacy.read_lines(ROWS),legacy.read_lines(VOTES)
    verify(rows, meta, strict, input_source=lambda: sampled_inputs("adaptive_round"))
    sem=ballots.ballots(rows,meta,votes)
    report=summarize(rows,sem)
    attempts=[t for v in votes for t in v["attempts"]]
    report.update(excluded=index["excluded"], judge=dict(
        directions=len(votes),attempts=dict(Counter(t["status"] for t in attempts)),
        requests=sum(t["requests"] for t in attempts), tokens=sum(t["tokens"] for t in attempts),
        missing=sum(bool(v.get("unscored")) for v in votes),identical=sum(bool(v.get("identical")) for v in votes),
        preferences={a:dict(Counter(driver.vote_label(v) for v in votes if v["arm"]==a)) for a in ARMS[1:]}))
    return report


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--archive",action="store_true",help="Seal this completed run once")
    cli.add_argument("--check-inputs",action="store_true")
    cli.add_argument("--partial",action="store_true")
    args=cli.parse_args()
    if args.partial:
        rows=current()
        verify(rows,load(META),args.check_inputs,True)
        print(len(rows),"verified",counts(rows))
        for r in rows:
            if not r["pass"]: print(r["case"],r["arm"],r["stage"],r["error"],r.get("difference"))
    else:
        if args.archive: archive()
        print(json.dumps(results(args.check_inputs),ensure_ascii=False,indent=2))
