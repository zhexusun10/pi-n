"""Run one cell or a counterbalanced series. Logs are private. See export.py for public fields."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import time

BASE = Path(__file__).resolve().parent
MODEL = "gpt-6.3-astra"
TASKS = json.loads((BASE / "tasks.json").read_text())
TOOLS = ("pi", "codex", "direct")


def schedule():
    for rep in range(3):
        for j, task in enumerate(TASKS):
            for i in range(3):
                yield task, rep + 1, TOOLS[(rep + j + i) % 3]

    # Follow-up diagnostic cells, separate from the default comparison.
    for rep in range(3):
        for task in TASKS:
            yield task, rep + 1, "no-code"
        yield TASKS[0], rep + 1, "no-search"
        yield TASKS[0], rep + 1, "neither"


    # Stock Pi with the native script-only setting.
    for rep in range(1, 4):
        for task in TASKS:
            yield task, rep, "pi-only"


def history_schedule():
    task = {"id": "pytest", "prompt": (BASE / "history/prompt.txt").read_text().strip()}
    order = ("pi-only", "codex", "direct")
    for rep in range(3):
        for i in range(3):
            yield task, rep+1, order[(i+rep) % 3]


def read_jsonl(p):
    for line in p.read_text().splitlines():
        if line.strip():
            yield json.loads(line)


def last_text(events):
    completed = [e["message"] for e in read_jsonl(events)
                 if e.get("type") == "message_end" and e["message"].get("role") == "assistant"]
    if not completed or completed[-1].get("stopReason") != "stop":
        raise RuntimeError("No normal assistant stop. Inspect private events.")
    return "".join(c["text"] for c in completed[-1]["content"] if c["type"] == "text")


def run(args, number, task, rep, tool):
    cell = f'{number:02d}-{task["id"]}-{rep}-{tool}'
    out = args.private / cell
    if (out / "result.json").exists():
        raise RuntimeError("Use a fresh private directory, or select unrun cells with --first/--last")
    print("starting", cell, flush=True)
    out.mkdir(mode=0o700)
    prompt = task["prompt"]
    (out / "prompt.txt").write_text(prompt)
    final = out / "final.txt"
    events = out / "events.jsonl"
    historical = task["id"] == "pytest"
    with tempfile.TemporaryDirectory(prefix="shift-", dir=args.scratch) as tmp:
        root = Path(tmp).resolve()
        cwd, home = root / "project", root / "home"
        shutil.copytree(args.history / "task-base" if historical else BASE / "project", cwd)
        home.mkdir()
        env = {k: os.environ[k] for k in ("PATH", "LANG", "LC_ALL", "TZ", "TERM", "TMPDIR", "USER", "SHELL")
               if k in os.environ}
        env.update(HOME=str(home), PWD=str(cwd))
        if historical:
            (root / "venv").symlink_to(args.history / "env-build", target_is_directory=True)
            env.update(PATH=str(root / "venv/bin") + os.pathsep + env["PATH"], PYTHONDONTWRITEBYTECODE="1")
        def git(*cmd):
            return sp.check_output(["git", *cmd], cwd=cwd, env=env)
        git("init", "-q", "-b", "main")
        if historical:
            git("add", "-f", ".")
        else:
            git("add", ".")
        git("-c", "user.name=Benchmark", "-c", "user.email=fixture@example.invalid",
            "commit", "-qm", "Initial shift tally fixture")
        tree = git("rev-parse", "HEAD^{tree}").decode().strip()
        if tool == "codex":
            cfg = home / ".codex"
            cfg.mkdir()
            env["CODEX_HOME"] = str(cfg)
            shutil.copyfile(args.codex_auth, cfg / "auth.json")
            cmd = [args.codex, "exec", "--json", "--ignore-user-config", "--model", MODEL,
                   "--effort", "low", "--sandbox", "workspace-write", "-o", str(final), "-"]
        else:
            cfg = home / (".pi" if tool in ("pi", "pi-only") else ".pi-n") / "agent"
            cfg.mkdir(parents=True)
            env["PI_CODING_AGENT_DIR"] = str(cfg)
            auth = json.loads(args.pi_auth.read_text())["openai-codex"]
            if auth.get("expires", 0) <= time.time()*1000 + 600000:
                raise RuntimeError("Use a fresh openai-codex login for the Pi arms.")
            (cfg / "auth.json").write_text(json.dumps({"openai-codex": auth}))
            if tool in ("pi", "pi-only"):
                if tool == "pi-only":
                    settings = {"defaultTools": ["+codemode"], "codemode": {"mode": "only"}}
                    (cfg / "settings.json").write_text(json.dumps(settings))
                    (out / "settings.json").write_text(json.dumps(settings))
                cmd = [args.pi, "--mode", "json", "-p", "--provider", "openai-codex",
                       "--model", MODEL, "--thinking", "low", prompt]
            else:
                if tool != "direct":
                    prefs = {"overrides": {}}
                    if tool in ("no-code", "neither"):
                        prefs["codeMode"] = "off"
                        prefs["overrides"]["pi-n:openai-codemode-only"] = False
                    if tool in ("no-search", "neither"):
                        prefs["overrides"]["npm:pi-better-web-search"] = False
                    (cfg / "extensions.json").write_text(json.dumps(prefs))
                cmd = [sys.executable, str(BASE / "direct.py"), "--repo", str(args.repo),
                       "--cwd", str(cwd), "--output", str(out), "--prompt-file",
                       str(out / "prompt.txt"), "--model", MODEL, "--timeout", "330"]
        start = time.monotonic()
        logfile = events if tool in ("pi", "pi-only", "codex") else out / "adapter.log"
        with logfile.open("wb") as stdout, (out / "stderr.txt").open("wb") as stderr:
            proc = sp.run(cmd, input=prompt.encode() if tool == "codex" else b"", env=env,
                          cwd=cwd, stdout=stdout, stderr=stderr, timeout=360)
        elapsed = round(time.monotonic()-start, 3)
        if tool == "codex":
            for n, file in enumerate(sorted((cfg / "sessions").rglob("*.jsonl"))):
                shutil.copyfile(file, out / f"rollout-{n}.jsonl")
        if proc.returncode:
            raise RuntimeError(f"Exit {proc.returncode}, see {cell}/stderr.txt")
        if tool in ("pi", "pi-only"):
            final.write_text(last_text(events))
        if not final.is_file() or not final.stat().st_size:
            raise RuntimeError(f"No answer in {cell}")
        (cfg / "auth.json").unlink(missing_ok=True)
        env.pop("CODEX_HOME", None)
        env.pop("PI_CODING_AGENT_DIR", None)
        verify_home = root / "verify-home"
        verify_home.mkdir()
        env["HOME"] = str(verify_home)
        git("add", "-N", ".")
        (out / "changes.patch").write_bytes(git("diff", "--no-ext-diff", "HEAD"))
        if historical:
            result = dict(order=number, task=task["id"], repetition=rep, harness=tool,
                          fixture_tree=tree, seconds=elapsed)
            (out / "pending.json").write_text(json.dumps(result)+"\n")
            print(cell, "ready for held-out checks", elapsed, flush=True)
            return
        check = sp.run(["node", str(BASE / "verify.mjs"), task["id"], str(cwd), str(final)],
                       env=env, cwd=cwd, capture_output=True, timeout=90)
        (out / "verification.log").write_bytes(check.stdout + check.stderr)
        result = dict(order=number, task=task["id"], repetition=rep, harness=tool,
                      fixture_tree=tree, seconds=elapsed, passed=check.returncode == 0)
        (out / "result.json").write_text(json.dumps(result)+"\n")
        print(cell, result["passed"], elapsed, flush=True)


def main():
    os.umask(0o077)
    ap = argparse.ArgumentParser()
    ap.add_argument("--private", type=Path, required=True)
    ap.add_argument("--repo", type=Path, default=BASE.parent.parent)
    ap.add_argument("--pi", default="pi")
    ap.add_argument("--codex", default="codex")
    ap.add_argument("--pi-auth", type=Path, default=Path.home()/".pi-n/pi-agent/auth.json")
    ap.add_argument("--codex-auth", type=Path, default=Path.home()/".codex/auth.json")
    ap.add_argument("--scratch", type=Path, default=Path("/tmp"))
    ap.add_argument("--history", type=Path, help="Run only the matched historical task with this fixture directory")
    ap.add_argument("--first", type=int, default=1)
    ap.add_argument("--last", type=int, default=27)
    args = ap.parse_args()
    args.private = args.private.resolve()
    args.repo = args.repo.resolve()
    args.private.mkdir(exist_ok=True, parents=True, mode=0o700)
    if args.private.is_relative_to(args.repo):
        ap.error("Choose a private results directory outside the repository.")
    if args.private.stat().st_mode & 0o077:
        ap.error("Private results directory must be accessible only to its owner.")
    if args.history:
        args.history = args.history.resolve()
        if not (args.history/"task-base/src/_pytest/helpconfig.py").is_file() or not (args.history/"env-build/bin/python").is_file():
            ap.error("Prepare the historical task first.")
    if not 1 <= args.first <= args.last <= 51:
        ap.error("Use 1..27 for default settings, 28..42 for diagnostics, 43..51 for stock Pi Code Mode only.")
    for executable, expected in ((args.pi, "1.12.0"), (args.codex, "codex-cli 0.180.0")):
        if executable == args.codex and args.first >= 43:
            continue
        version = sp.check_output([executable, "--version"], text=True).strip()
        if version != expected:
            ap.error(f"Expected {expected}, found {version} at {executable}")
    for i, (task, rep, tool) in enumerate(history_schedule() if args.history else schedule(), 1):
        if args.first <= i <= args.last:
            run(args, i, task, rep, tool)


if __name__ == "__main__":
    main()
