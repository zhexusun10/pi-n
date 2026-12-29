"""Rebuild the session table from per-response counts, offline."""
import argparse
import csv
import io
import json
from math import fsum
from pathlib import Path
from statistics import median
from export import CX_KEYS, PI_KEYS, STOCK, check_codex_tools, elapsed_seconds, require, usage_only
from run import MODEL, schedule, history_schedule

HERE = Path(__file__).resolve().parent
ARMS = ("direct", "pi-only", "codex", "pi", "no-code", "no-search", "neither")


def summarize(records):
    require(len(records) in (27, 42, 51, 60), "Unexpected number of cells")
    for group in (records[:51], records[51:]):
        require(len({r["fixture_tree"] for r in group}) <= 1, "Mixed fixture trees")
    result = []
    for index, (record, (task, rep, arm)) in enumerate(zip(records, [*schedule(), *history_schedule()]), 1):
        require((record["cell"], record["task"], record["repetition"], record["harness"]) ==
                (index, task["id"], rep, arm), f"Wrong or missing cell {index}")
        require(record["model"] == MODEL and record["effort"] == "low", "Wrong model or effort")
        require(record["calls"] and type(record["passed"]) is bool, "Empty cell")
        if arm == "codex":
            check_codex_tools(record.get("top_level_tools"))
        else:
            expected = STOCK.copy()
            if arm in ("direct", "no-search", "pi-only"):
                expected.add("codemode")
            if arm in ("direct", "no-code"):
                expected.add("web_search")
            require(set(record["tools"]) == expected, "Tool configuration mismatch")
            if arm != "pi":
                require(record["code_mode"] == ("only" if "codemode" in expected else "off"), "Mode mismatch")
        inputs = []
        cached = written = outputs = reasoning = 0
        for raw in record["calls"]:
            if arm == "codex":
                i, c, w, o, r, n = usage_only(raw, CX_KEYS).values()
            else:
                fresh, o, c, w, r, n = usage_only(raw, PI_KEYS).values()
                i = fresh + c + w
            require(n == i + o > 0 and c + w <= i and r <= o, "Invalid response counts")
            inputs.append(i - c - w)
            cached += c
            written += w
            outputs += o
            reasoning += r
        result.append(dict(cell=index, task=task["id"], repetition=rep, harness=arm,
                           passed=int(record["passed"]), model_calls=len(inputs),
                           first_input=inputs[0], input=sum(inputs), cached_input=cached,
                           cache_write=written, output=outputs, reasoning=reasoning,
                           total_tokens=sum(inputs)+cached+written+outputs, scripts=record.get("scripts", ""),
                           scripts_with_api=record.get("scripts_with_api", ""),
                           web_search_runs=record.get("web_search_runs", ""), seconds=elapsed_seconds(record)))
    return result


def to_csv(rows):
    f = io.StringIO()
    writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
    writer.writeheader()
    for row in rows:
        writer.writerow({**row, "seconds": format(row["seconds"], ".3f")})
    return f.getvalue()


def show(rows):
    print("Task     Harness    Pass    Calls  First*   Input   Cached   Output    Total   Mean(s)    Sum(s)")
    for task in ("all", "small", "read", "fix", "feature", "pytest"):
        for arm in ARMS:
            selected = [r for r in rows if r["harness"] == arm and (task in ("all", r["task"]) or
                        (task == "small" and r["task"] != "pytest"))]
            if not selected or (task == "all" and len(selected) != 12) or (task == "small" and len(selected) != 9):
                continue
            def total(k):
                return sum(r[k] for r in selected)
            first = median(r["first_input"] for r in selected)
            seconds = fsum(r["seconds"] for r in selected)
            print(f"{task:8s} {arm:10s} {total('passed')}/{len(selected)} {total('model_calls'):8} "
                  f"{first:7} {total('input'):7} {total('cached_input'):8} "
                  f"{total('output'):8} {total('total_tokens'):8} "
                  f"{seconds / len(selected):9.3f} {seconds:9.3f}")
    print("Mean(s) and Sum(s) use per-session durations, including sessions that ran concurrently.")
    print("* Median first-request input. Input excludes separately reported cache reads and writes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path, nargs="?", default=HERE/"raw.jsonl")
    parser.add_argument("--write", type=Path)
    parser.add_argument("--check", type=Path)
    args = parser.parse_args()
    rows = summarize([json.loads(line) for line in args.data.read_text().splitlines()])
    table = to_csv(rows)
    if args.check:
        require(args.check.read_text() == table, "Session table differs")
    if args.write:
        args.write.write_text(table)
    show(rows)
