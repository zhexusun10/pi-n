"""Run the upstream pytest #13253 controls without invoking a model."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

TESTS = ("testing/test_config.py", "testing/test_assertion.py")
VERSION = "src/_pytest/_version.py"


def run(root, name, full, expected):
    with tempfile.TemporaryDirectory(prefix="control-", dir=root) as tmp:
        home = Path(tmp)
        project = home / "project"
        source = root / ("acceptance" if name == "merged" else "task-base")
        shutil.copytree(source, project)
        if name == "merged":
            shutil.copyfile(root / "task-base" / VERSION, project / VERSION)
        if name == "base-with-new-tests":
            for path in TESTS:
                shutil.copyfile(root / "acceptance" / path, project / path)
        python = root / "env-build/bin/python"
        env = dict(HOME=str(home), TMPDIR=str(home), PATH=f"{python.parent}:{os.environ['PATH']}",
                   PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", PYTHONDONTWRITEBYTECODE="1",
                   PYTHONPATH=str(project / "src"))
        args = [str(python), "-m", "pytest", "-p", "no:cacheprovider", "-q", *TESTS]
        if not full:
            args.extend(["-k", "test_disable_plugin_autoload or test_installed_plugin_rewrite"])
        proc = subprocess.run(args, env=env, cwd=project, text=True, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, timeout=180)
        last = proc.stdout.strip().splitlines()[-1]
        counts = {category: int(n) for n, category in re.findall(r"(\d+) (failed|passed|xfailed)", last)}
        actual = tuple(counts.get(category, 0) for category in ("passed", "failed", "xfailed"))
        if actual != expected or proc.returncode != int(expected[1] > 0):
            raise RuntimeError(f"{name} did not match {expected}\n{proc.stdout[-3500:]}")
        print(f"{name}: {last}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="Directory prepared by prepare.py")
    parser.add_argument("--full", action="store_true", help="Run both complete upstream test modules")
    args = parser.parse_args()
    cases = [
        ("base", (4, 0, 0), (349, 0, 1)),
        ("base-with-new-tests", (18, 9, 0), (363, 9, 1)),
        ("merged", (27, 0, 0), (372, 0, 1)),
    ]
    for label, subset, full in cases:
        run(args.destination.resolve(), label, args.full, full if args.full else subset)
