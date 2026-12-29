"""Join the five shuffled reviews to nine sessions, verify identities and recompute scores offline."""
from pathlib import Path
import argparse
import csv
import hashlib
import io
import json
import math
import statistics

HERE = Path(__file__).resolve().parent
HISTORY = HERE.parent
CAPS = {"behavior":20, "design":20, "tests":25, "docs":15}
HARNESS = ("direct", "pi-only", "codex")


def check(ok, explanation):
    if not ok:
        raise ValueError(explanation)


def load(path):
    return json.loads((HERE / path).read_text(encoding="utf-8"))


def read_rows(path):
    records = list(map(json.loads, path.read_text().splitlines()))
    check(len(records) == len({row["cell"] for row in records}) == 9, "Expected nine unique sessions")
    return {int(r["cell"]): r for r in records}


def rebuild(patch_dir=None):
    for line in (HERE/"locked/score-lock.sha256").read_text().splitlines():
        digest, name = line.split("  ", 1)
        check(hashlib.sha256((HERE/"locked"/name).read_bytes()).hexdigest() == digest, name)
    key, orders = load("key.json"), load("locked/orders.json")
    scores = {letter: [] for letter in key}
    check(len(key) == 9 and len(orders) == 5, "Wrong panel dimensions")
    for number, order in orders.items():
        panel = load(f"locked/panel{number}.json")
        check(len(panel) == 9 and {r["id"] for r in panel} == set(order), "Missing review")
        check(set(order.values()) == set(key), "Duplicate ID")
        for review in panel:
            values = [review[k] for k in CAPS]
            check(all(type(v) is int and 0 <= v <= maximum for v, maximum in zip(values, CAPS.values())),
                  "Rubric bounds exceeded")
            scores[order[review["id"]]].append(sum(values))
    locked = {r["candidate"]: r for r in load("locked/overview.json")}
    usage = read_rows(HISTORY/"pytest-raw.jsonl")
    work = read_rows(HISTORY/"pytest-work.jsonl")
    with (HISTORY.parent/"sessions.csv").open(encoding="utf-8") as f:
        rows = [row for row in csv.DictReader(f) if row["task"] == "pytest"]
    sessions = {int(row["cell"]): row for row in rows}
    check(len(rows) == 9 and {v["cell"] for v in key.values()} == set(sessions) == set(work) == set(usage),
          "Cells do not match")
    output = []
    if patch_dir:
        patch_dir.mkdir(parents=True, exist_ok=False)
    for letter, item in key.items():
        cell = item["cell"]
        row, raw = sessions[cell], usage[cell]
        check(raw["harness"] == row["harness"] and raw["repetition"] == int(row["repetition"]), "Wrong run")
        seconds = raw.get("seconds")
        check(type(seconds) in (int, float) and math.isfinite(seconds) and seconds > 0
              and round(seconds, 3) == seconds and row.get("seconds") == f"{seconds:.3f}",
              "Session duration mismatch")
        diff = work[cell]["patch"].encode()
        check(hashlib.sha256(diff).hexdigest() == item["sha256"], "Patch mismatch")
        if patch_dir:
            (patch_dir/f"{letter}.patch").write_bytes(diff)
        checks = load(f"checks/{letter}-probe.json")
        check(len(checks) == 10 and all(type(c) is bool for c in checks.values()), "Bad probe set")
        expected = {"passed":372, "xfailed":1}
        check(raw["tests"] == work[cell]["tests"] == expected and row["passed"] == "1", "Test mismatch")
        bonus = 10 + sum(checks.values())
        per_panel = [s + bonus for s in scores[letter]]
        avg = statistics.mean(per_panel)
        check(per_panel == locked[letter]["scores"] and avg == locked[letter]["score"], "Score mismatch")
        values = {k:int(row[k]) for k in ("input","cached_input","cache_write","output","total_tokens","model_calls")}
        check(values["model_calls"] == len(raw["calls"]), "Model calls mismatch")
        check(sum(values[k] for k in ("input","cached_input","cache_write","output")) ==
              values["total_tokens"] == sum(c.get("totalTokens",c.get("total_tokens")) for c in raw["calls"]),
              "Token totals mismatch")
        output.append(dict(cell=cell, candidate=letter, harness=raw["harness"], repetition=raw["repetition"],
                           blind_score=f"{avg:.1f}", **values, **{f"panel_{n}":v for n,v in enumerate(per_panel,1)},
                           seconds=row["seconds"]))
    check({(r["harness"],r["repetition"]) for r in output} ==
          {(h,n) for h in HARNESS for n in range(1,4)}, "Incomplete groups")
    return sorted(output, key=lambda r:(HARNESS.index(r["harness"]),r["repetition"]))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--patch-dir", type=Path, help="Extract anonymized patches to a new directory")
    p.add_argument("--write", action="store_true", help="Rebuild the CSV instead of checking it")
    args = p.parse_args()
    rows = rebuild(args.patch_dir)
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=rows[0].keys(), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    target = HISTORY/"scores-and-tokens.csv"
    if args.write:
        target.write_text(buf.getvalue())
    else:
        check(buf.getvalue() == target.read_text(), "Score table mismatch")
    for arm in HARNESS:
        group = [r for r in rows if r["harness"] == arm]
        score = statistics.mean(float(r["blind_score"]) for r in group)
        print(arm, f"{score:.2f}", {k:sum(r[k] for r in group)
                                   for k in ("input","cached_input","output","total_tokens","model_calls")})


if __name__ == "__main__":
    main()
