"""Export the historical task. Optionally append it to the first 51 records."""
import argparse
import json
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from run import history_schedule, read_jsonl
from export import extract, require
from analyze import summarize, to_csv


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("private", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--previous", type=Path, help="Existing small-task raw JSONL")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    records, work = [], []
    for n, (task, rep, arm) in enumerate(history_schedule(), 1):
        root = args.private / f"{n:02d}-pytest-{rep}-{arm}"
        record = extract(root, n, task, rep, arm)
        result = json.loads((root/"result.json").read_text())
        patch = (root/"changes.patch").read_text()
        tests = result["tests"]
        require(result["passed"] == (tests == {"passed":372, "xfailed":1}), "Wrong verdict")
        paths = [line.split(" b/")[-1] for line in patch.splitlines() if line.startswith("diff --git ")]
        record.update(cell=51+n, tests=tests, changed_files=paths)
        work.append({"cell":51+n, "task":"pytest", "patch":patch, "passed":result["passed"],
                     "fixture_tree":result["fixture_tree"], "tests":tests})
        records.append(record)
    require(len({row["fixture_tree"] for row in records}) == 1, "inconsistent base trees")

    def save(path, rows):
        path.write_text("".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows))

    save(args.output / "pytest-raw.jsonl", records)
    save(args.output / "pytest-work.jsonl", work)
    if args.previous:
        previous = list(read_jsonl(args.previous))
        require(len(previous) in (51, 60), "Expected original or combined records")
        all_rows = previous[:51] + records
        table = summarize(all_rows)
        save(args.output/"raw.jsonl", all_rows)
        (args.output/"sessions.csv").write_text(to_csv(table))


if __name__ == "__main__":
    main()
