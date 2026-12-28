"""Offline paired audit. --partial reads locked groups only. --archive requires complete raw data."""
import argparse
from collections import Counter
import hashlib
import json
import re
from statistics import median
from unittest.mock import patch

from collect import ARMS, CASES, HERE, META, PROFILE, RAW, guide, inputs, require, sample, schedule, trace_trial
import trace_events
import judge_astra
import results_flex as flex
from challenges import CLARIFY, OPEN
from sample import digest, load
from archived_inputs import sampled_inputs

ROWS = HERE / "rows.jsonl"
VOTES = HERE / "votes.jsonl"
INDEX = HERE / "archive.json"


# Compare only compatible arms. Use all the original receiver, response,
# timing, job completeness and authorization checks in validate_rows.
def verify(rows, meta, strict=True, partial=False, *, input_source=inputs):
    flex.validate_rows(rows, meta, strict, partial, input_source=input_source,
                       arms=ARMS, profile=PROFILE, schedule=schedule)
    require(meta["variants"]=={a:hashlib.sha256(guide(a).encode()).hexdigest() for a in ARMS},"variant mismatch")
    require(meta["observeSeconds"]==420,"observation limit")
    for r in rows:
        t = r["trace"]
        require(not r.get("excluded") and not r.get("auditErrors") and not t.get("auditErrors"),"technical row")
        require(t["profileOK"] or sample.life.measure.valid_timeout(r),"unverified model")
        require(r["milestones"] == trace_events.milestones(r),"phase mismatch")
        require(r["checks"] == trace_events.counts(r["tools"],t.get("deadlineSec",float("inf"))),"check mismatch")
        if t.get("afterDeadline"):
            require(not r["pass"] and r["stage"]=="author" and not r["events"],"late acceptance")


def current():
    return [r for name in CASES if (RAW/(name+".json")).exists() for r in load(RAW/(name+".json"))]


def counts(rows):
    return {key:sum(r["trace"].get(key,0) for r in rows)
            for key in ("requests","verified","transportStubs","visibleTokens")}


def excluded():
    blocks = []
    for folder in sorted(RAW.glob("*-*")):
        if not folder.is_dir(): continue
        group = [load(p) for p in folder.glob("*.json")]
        keep = load(RAW/(folder.name.rsplit("-",1)[0]+".json"))
        if len(group)==len(ARMS) and all(r in keep for r in group): continue
        blocks.append(dict(group=folder.name,rows=len(group),**counts(group),
                           reasons=[r.get("error","profile") for r in group if r.get("excluded")]))
    return blocks


def safe(data):
    require(not re.search(r"(?i)bearer\s+\S+|sk-[a-z0-9_-]{20}|[a-z]:[\\/]|pin-hook-bench-|BEGIN .*PRIVATE KEY|SYNTHETIC-OTHER-",data),"possible local data")


def archive():
    meta, rows = load(META), current()
    verify(rows, meta)
    votes = flex.read_lines(VOTES)
    judge_astra.ballots(rows, meta, votes)
    judge_plan = load(judge_astra.CACHE/"judge.meta.json")
    require(judge_plan["inputs"]==judge_astra.inputs() and judge_plan["profile"]==PROFILE and
            judge_plan["firstBase"]==meta["firstBase"],"judge drift")
    data = "".join(flex.encode(r)+"\n" for r in rows)
    safe(data); safe(VOTES.read_text(encoding="utf8"))
    if ROWS.exists(): require(ROWS.read_text(encoding="utf8")==data,"archive mismatch")
    else:
        with ROWS.open("x", encoding="utf8", newline="\n") as f: f.write(data)
    sample.save(INDEX,dict(hashes={f.name:digest(f) for f in (ROWS,VOTES,META)},
                           judge=judge_plan,excluded=excluded()))


def summarize(rows, scores):
    with patch.object(flex,"ARMS",ARMS):
        report = flex.summarize(rows,scores)
    shared = sorted(c for c in CASES if sum(r["case"]==c and r["pass"] for r in rows)==len(ARMS))
    for arm in ARMS:
        group = [r for r in rows if r["arm"]==arm]
        done = [r["authorSec"] for r in group if "authorSec" in r]
        replies = [t["report"] for r in group for t in r["tools"] if t["tool"]=="command" and "report" in t
                   and t["returned"]<=r["trace"].get("deadlineSec",float("inf"))]
        # An incorrectly invoked CLI may report an error without identifying
        # the draft. Keep it apart from actual manifest validation failures.
        unbound = [dict(case=r["case"], at=t["returned"], code=t["report"].get("code"))
                   for r in group for t in r["tools"] if t["tool"]=="unbound-check" and "report" in t
                   and t["returned"]<=r["trace"].get("deadlineSec",float("inf"))]
        report[arm].update(
            activated=sum("active" in r["milestones"] for r in group), unbound=unbound,
            medianAuthorSec=round(median(done),2) if done else None,
            deliveryTimeout=[r["case"] for r in group if "timeout" in flex.categorized(r) and r["stage"]!="author"],
            checkStatus=dict(Counter(x["status"] for x in replies)),
            invalid=dict(Counter(x.get("code","unknown") for x in replies if x["status"]=="invalid")),
            fixed=[r["case"] for r in group if "activeAfterInvalid" in r["milestones"]],
            allShared=flex.usage([r for r in group if r["case"] in shared]),
            route=sum(r["pass"] for r in group if r["case"] in ("named",*CLARIFY)),
            openPassed=sum(r["pass"] for r in group if r["case"] in OPEN))
    return dict(scores=report, shared=shared, audit=counts(rows))


def results(strict=False):
    meta, index = load(META), load(INDEX)
    require(all(index["hashes"][f.name]==digest(f) for f in (META,ROWS,VOTES)), "archive changed")
    require(index["judge"]["profile"]==meta["profile"] and index["judge"]["firstBase"]==meta["firstBase"],
            "judge registration")
    if strict: require(sampled_inputs("astra_low:judge")==index["judge"]["inputs"], "judge changed")
    rows, votes = flex.read_lines(ROWS), flex.read_lines(VOTES)
    verify(rows, meta, strict, input_source=lambda: sampled_inputs("astra_low"))
    scores = judge_astra.ballots(rows, meta, votes)
    report = summarize(rows,scores)
    attempts = [t for v in votes for t in v["attempts"]]
    report.update(excluded=index["excluded"], judge=dict(directions=len(votes), attempts=dict(Counter(t["status"] for t in attempts)),
                  tokens=sum(t["tokens"] for t in attempts), requests=sum(t["requests"] for t in attempts),
                  missing=sum(bool(v.get("unscored")) for v in votes), identical=sum(bool(v.get("identical")) for v in votes)))
    return report


if __name__=="__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive",action="store_true")
    parser.add_argument("--check-inputs",action="store_true")
    parser.add_argument("--partial",action="store_true")
    args = parser.parse_args()
    if args.partial:
        rows = current()
        verify(rows, load(META), args.check_inputs, partial=True)
        for r in rows:
            print(r["case"],r["arm"],"ok" if r["pass"] else (r["stage"],r.get("error"),r.get("privacy")))
    else:
        if args.archive: archive()
        print(json.dumps(results(args.check_inputs),ensure_ascii=False,indent=2))
