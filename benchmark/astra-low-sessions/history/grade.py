"""Apply only a candidate's runtime changes and use the two untouched upstream test modules."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import tempfile


def grade(fixture, patch):
    with tempfile.TemporaryDirectory(prefix="grade-") as tmp:
        root = Path(tmp).resolve()
        cwd = root/"project"
        shutil.copytree(fixture / "task-base", cwd)
        env = dict(PATH=str(fixture/"env-build/bin")+os.pathsep+os.environ["PATH"],
                   HOME=str(root), PYTHONPATH=str(cwd/"src"),
                   PYTHONDONTWRITEBYTECODE="1", PYTEST_DISABLE_PLUGIN_AUTOLOAD="1",
                   LC_ALL="en_US.UTF-8")
        def git(*args, data=None):
            return sp.check_output(["git", *args], cwd=cwd, env=env, input=data)
        git("init", "-q", "-b", "main")
        git("add", "-f", ".")
        tree = git("write-tree").decode().strip()
        if patch:
            git("apply", "--whitespace=nowarn", "--include=src/*", "-", data=patch.encode())
        changed = git("diff", "--name-only").decode().splitlines()
        for f in ("testing/test_config.py", "testing/test_assertion.py"):
            shutil.copyfile(fixture/"acceptance"/f, cwd/f)
        run = sp.run([str(fixture/"env-build/bin/python"), "-m", "pytest", "-p", "no:cacheprovider",
                      "-q", "testing/test_config.py", "testing/test_assertion.py"],
                     cwd=cwd, env=env, stdout=sp.PIPE, stderr=sp.STDOUT, timeout=210, text=True)
        last = run.stdout.strip().splitlines()[-1]
        totals = {k:int(n) for n, k in re.findall(r"(\d+) (passed|failed|xfailed|skipped|errors?)\b", last)}
        if not totals or run.returncode not in (0, 1):
            raise RuntimeError(f"test process failed: {last[:200]}")
        return dict(passed=(run.returncode == 0 and totals == {"passed":372, "xfailed":1}),
                    tests=totals, fixture_tree=tree, edited=changed), run.stdout


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("fixture", type=Path)
    ap.add_argument("data", type=Path, help="Private session directory or exported work JSONL for offline replay")
    ap.add_argument("--jobs", type=int, default=2)
    args = ap.parse_args()
    fixture, data = args.fixture.resolve(), args.data.resolve()
    def work(item):
        if isinstance(item, Path):
            folder = item.parent
            record = json.loads(item.read_text())
            patch = (folder/"changes.patch").read_text()
        else:
            record, patch = item, item["patch"]
        result, output = grade(fixture, patch)
        if record["fixture_tree"] != result["fixture_tree"]:
            raise RuntimeError("Fixture mismatch")
        if isinstance(item, Path):
            (folder/"verification.log").write_text(output)
            (folder/"result.json").write_text(json.dumps({**record, **result})+"\n")
            print(folder.name, result["tests"], flush=True)
        else:
            if result["passed"] != record["passed"] or result["tests"] != record["tests"]:
                raise RuntimeError(f"Cell {record['cell']} did not reproduce: {result['tests']}")
            print(record["cell"], result["tests"], flush=True)
    if data.is_dir():
        items = [p for p in sorted(data.glob("*/pending.json")) if not (p.parent/"result.json").exists()]
    else:
        items = [json.loads(line) for line in data.read_text().splitlines()]
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(pool.map(work, items))


if __name__ == "__main__":
    main()
