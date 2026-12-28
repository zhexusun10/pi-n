"""Blind evaluation against the promoted language baseline. Offline unless --live."""
import argparse
import json
from pathlib import Path
import sys
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ADAPTIVE = HERE.parent / "adaptive"
sys.path.insert(0, str(ADAPTIVE))
import suite
from suite import OPEN, ROOT, PROFILE, require
import judge_astra as astra
from judge_astra import inputs as astra_inputs
import results_flex
from sample import digest, load

BASELINE = "language"
ARMS = (BASELINE, "state", "intent")
CACHE = ROOT / ".tmp/ambient-adapt/ballots"
META, ROWS, VOTES = (HERE / name for name in ("meta.json", "rows.jsonl", "votes.jsonl"))


def inputs():
    """Bind the original scoring protocol, model guard and the new case rubrics."""
    paths = [Path(__file__).resolve(), *(ADAPTIVE / name for name in ("suite.py", "relay.py", "authority.py"))]
    return {**astra_inputs(), **{p.relative_to(ROOT).as_posix(): digest(p) for p in paths}}


def read_rows(path):
    if not path.is_dir():
        yield from astra.read_rows(path)
        return
    for case in OPEN:
        file = path / (case + ".json")
        if not file.exists():
            continue
        block = load(file)
        require(isinstance(block, list) and all(r["case"] == case for r in block), "wrong case block")
        yield from block


def pair_jobs(rows, meta):
    """Wait for all arms, then present only objectively passed pairs in both orders."""
    with patch.multiple(astra, ARMS=ARMS, OPEN=OPEN):
        ready = list(astra.complete(rows, meta))
    jobs = []
    for case in OPEN:
        group = {r["arm"]: r for r in ready if r["case"] == case}
        if not group or not group[BASELINE]["pass"]:
            continue
        for arm in ARMS[1:]:
            if not group[arm]["pass"]:
                continue
            order = [BASELINE, arm] if case in meta["firstBase"][arm] else [arm, BASELINE]
            for position in (0, 1):
                a, b = (group[key]["artifact"] for key in order)
                data = dict(**suite.rationale(case), A=a, B=b)
                jobs.append(dict(case=case, arm=arm, order=order, position=position, data=data))
                order = order[::-1]
    return jobs


def ballots(rows, meta, votes):
    # Reuse the archived quote, presentation, response-identity and swap checks.
    with patch.multiple(results_flex, ARMS=ARMS, pair_jobs=lambda rows, meta, supplement: pair_jobs(rows, meta)):
        return results_flex.ballots(rows, meta, votes)


def run(rows, meta, output, cache, workers, live):
    # Reuse Astra's incremental driver. Worker threads run the unchanged score()
    # with its six-attempt ceiling and isolated, tool-free provider guard.
    with patch.multiple(astra, pair_jobs=pair_jobs, ballots=ballots, inputs=inputs):
        return astra.run(rows, meta, output, cache, workers, live)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="Pay for missing eligible Astra Low votes")
    parser.add_argument("--rows", type=Path, default=ROWS, help="Rows JSONL or directory of sealed case blocks")
    parser.add_argument("--meta", type=Path, default=META)
    parser.add_argument("--votes", type=Path, default=VOTES)
    parser.add_argument("--cache", type=Path, default=CACHE)
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()
    report = run(list(read_rows(args.rows)), load(args.meta), args.votes, args.cache, args.workers, args.live)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
