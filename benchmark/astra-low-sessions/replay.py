"""Replay the public fixture diffs and read-only answers without model access."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile
from analyze import summarize
from export import require
from run import BASE, read_jsonl


def inspect(run, data, artifacts):
    cell = run["cell"]
    with tempfile.TemporaryDirectory(prefix="recheck-") as temp:
        root = Path(temp).resolve()
        project = root / "project"
        shutil.copytree(BASE / "project", project)
        env = {"PATH": os.environ["PATH"], "HOME": str(root), "LC_ALL": "C"}
        def git(*args, content=None):
            return sp.check_output(["git", *args], input=content, env=env, cwd=project)
        git("init", "-q", "-b", "main")
        git("add", ".")
        require(git("write-tree").decode().strip() == data["fixture_tree"], "fixture mismatch")
        if artifacts["patch"]:
            git("apply", "--whitespace=nowarn", "-", content=artifacts["patch"].encode())
        answer = root / "answer.txt"
        answer.write_text(artifacts["answer"] if run["task"] == "read" else "See patch.")
        proc = sp.run(["node", str(BASE/"verify.mjs"), run["task"], str(project), str(answer)],
                      env=env, cwd=project, capture_output=True, timeout=90)
        require((proc.returncode == 0) == run["passed"], f"cell {cell} disagrees with verification")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw", type=Path, default=BASE / "raw.jsonl")
    parser.add_argument("--artifacts", type=Path, default=BASE / "work.jsonl")
    parser.add_argument("--archive", type=Path, help="Also replay excluded matched blocks")
    args = parser.parse_args()
    raw = list(read_jsonl(args.raw))
    runs = summarize(raw)
    work = list(read_jsonl(args.artifacts))
    require(len(work) == min(51, len(runs)), "work length mismatch")
    for row, original, artifact in zip(runs, raw, work):
        require(row["cell"] == artifact["cell"], "work order mismatch")
        inspect(row, original, artifact)
    n = len(work)
    if args.archive:
        for old in read_jsonl(args.archive):
            inspect(old, old, old)
            n += 1
    print(f"{n} recorded verdicts reproduced")


if __name__ == "__main__":
    main()
