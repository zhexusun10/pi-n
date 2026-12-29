#!/usr/bin/env python3
"""Run one Harbor trial against an isolated, local Pi^n backend.

This file runs INSIDE the Harbor task environment. It has no Harbor/Python deps.
"""

import argparse
import contextlib
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from urllib import error, request


ROLE_MODELS = ("PLANNER_MODEL", "NODE_AGENT_MODEL", "MERGER_MODEL")
ROLE_THINKING = ("PLANNER_THINKING", "NODE_AGENT_THINKING", "MERGER_THINKING")
TERMINAL_FAILURES = {"needs_attention", "publication_failed", "rejected", "paused"}


class TrialCancelled(Exception):
    pass


def _handle_cancel(signum, _frame):
    raise TrialCancelled(f"Harbor cancelled Pi^n (signal {signum})")


def _parent_death_signal(parent_pid):
    """Ensure a hard-killed Harbor runner cannot leave a live Linux backend."""
    def arm():
        # Linux prctl(PR_SET_PDEATHSIG, SIGTERM); inherited by the backend only.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "Cannot configure Pi^n parent-death signal")
        if os.getppid() != parent_pid:
            os.kill(os.getpid(), signal.SIGTERM)
    return arm


def harbor_usage(result):
    """Map Pi's uncached/cache token buckets to Harbor's inclusive input count."""
    if not isinstance(result, dict):
        return None
    usage = (result.get("runMetrics") or {}).get("totalUsage")
    if not isinstance(usage, dict):
        return None
    uncached = usage.get("input") or 0
    cache_read = usage.get("cacheRead") or 0
    cache_write = usage.get("cacheWrite") or 0
    output = usage.get("output") or 0
    return {
        "input": uncached + cache_read + cache_write,
        "cache": cache_read,
        "output": output,
    }


def config_for(repository, model, thinking, max_parallel):
    if not model or "/" not in model or not all(model.split("/", 1)):
        raise ValueError("--model must be a fully qualified provider/model identifier")
    if not 1 <= max_parallel <= 8:
        raise ValueError("--max-parallel must be between 1 and 8")
    path = Path(repository).resolve(strict=True)
    if not path.is_dir():
        raise ValueError("Harbor task workdir must be a directory")
    return {
        "repository": str(path),
        "model": model,
        "thinkingLevel": thinking,
        "maxParallel": max_parallel,
        "maxFeedback": 3,
        "autoApprove": True,
    }


API_LOCK = Path(__file__).resolve().parents[1] / "api-contract.lock"


class PiNClient:
    def __init__(self, port, binary, api_lock=API_LOCK):
        registry = json.loads(subprocess.check_output([binary, "--api-inventory"], timeout=10))
        schema = registry.get("schema")
        media = registry.get("browserMediaType")
        expected = api_lock.read_text(encoding="utf-8").strip()
        binding = re.fullmatch(r"application/vnd\.pi-n\.v1\.([a-f0-9]{64})\+json", expected)
        if (type(schema) is not int or schema != 1 or media != expected or not binding
                or type(registry.get("apiMajor")) is not int or registry["apiMajor"] != 1
                or registry.get("contractId") != binding[1]):
            raise RuntimeError("Unsupported Pi^n API inventory")
        self.media = media
        self.identities = {(row["command"], row["operation"]): row["httpIdentity"]
                           for row in registry["commands"] if row["callable"]}
        self.url = f"http://127.0.0.1:{port}/api/"
        self.epoch = None
        self.last_snapshot = None

    def call(self, command, data=None, timeout=30):
        data = {} if data is None else data
        identity = self.identities[command, data.get("operation", "")]
        headers = {"Content-Type": self.media, "X-Pi-N-Request-Id": str(uuid.uuid4())}
        if identity == "connectionToken":
            if not self.epoch:
                self.call("operation_epoch", timeout=min(5, timeout))
            if not self.epoch:
                raise RuntimeError("Missing Pi^n operation epoch")
            headers["X-Pi-N-Operation"] = f"{self.epoch}:{time.time_ns() // 1_000_000}:{uuid.uuid4()}"
        req = request.Request(self.url + command, json.dumps(data).encode("utf-8"), headers, method="POST")
        try:
            with request.urlopen(req, timeout=timeout) as response:
                reply = json.load(response)
                self.epoch = response.headers.get("X-Pi-N-Instance")
        except error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            try:
                detail = json.loads(detail).get("error", detail)
            except ValueError:
                pass
            raise RuntimeError(f"Pi^n {command}: {detail}") from exc
        if not isinstance(reply, dict) or set(reply) != {"result"}:
            raise RuntimeError(f"Invalid Pi^n {command} response: {reply!r}")
        if command in ("plan_goal", "start_direct", "snapshot", "control") and isinstance(reply["result"], dict):
            self.last_snapshot = reply["result"]
        return reply["result"]


def run_goal(client, instruction, config, timeout, poll_interval=1.0):
    deadline = time.monotonic() + timeout
    snap = client.call("plan_goal", {"goal": instruction, "config": config, "mode": "graph"}, timeout=timeout)
    run_id = snap.get("runId")
    if not run_id:
        raise RuntimeError("Planning returned no runId")
    while True:
        if snap.get("runId") != run_id:
            raise RuntimeError("Pi^n switched runs during the trial")
        if snap.get("planType") != "graph":
            raise RuntimeError("Compile trial returned an unexpected Run mode")
        phase = snap.get("phase")
        if phase == "completed":
            if (snap.get("approved") is not True
                or not snap.get("nodes") or any(
                    node.get("status") != "completed" for node in snap["nodes"].values()
                ) or (snap.get("publication") or {}).get("status") != "completed"):
                raise RuntimeError("Pi^n reported completion without published successful work")
            return snap
        if phase in TERMINAL_FAILURES or phase == "awaiting_approval":
            failures = {name: node.get("error") for name, node in snap.get("nodes", {}).items()
                        if node.get("status") != "completed"}
            raise RuntimeError(f"Pi^n run {run_id} stopped in {phase}: "
                               f"{(snap.get('publication') or {}).get('error') or failures}")
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Pi^n run {run_id} exceeded {timeout}s (phase={phase})")
        time.sleep(min(poll_interval, max(0, deadline - time.monotonic())))
        snap = client.call("snapshot", {"detail": "metadata"}, timeout=min(30, max(1, deadline - time.monotonic())))


def retain_trace(data_dir, logs):
    """Keep reproducible trial evidence, not the task's shadow Git repo or Pi credentials.

    The backend has stopped before this is called, so SQLite's WAL can safely
    be checkpointed via backup. Never follow symlinks created by agent code.
    """
    source = Path(data_dir)
    trace = logs / "trace"
    trace.mkdir(exist_ok=True)
    manifest = []
    def linked(path):
        return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())

    for directory in ("planning", "planner-sessions", "sessions", "mergers"):
        origin = source / directory
        if not origin.is_dir() or linked(origin):
            continue
        for base, dirs, files in os.walk(origin, followlinks=False):
            dirs[:] = [d for d in dirs if d != "jiti" and not linked(Path(base) / d)]
            for filename in files:
                item = Path(base) / filename
                if not item.is_file() or item.is_symlink():
                    continue
                dest = trace / item.relative_to(source)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(item, dest)
                manifest.append(dest)
    database = source / "events.sqlite"
    if database.is_file() and not database.is_symlink():
        dest = trace / "events.sqlite"
        # Sanitize a private snapshot before exposing any bytes to the trace.
        # VACUUM INTO also excludes free pages from earlier preference edits.
        with contextlib.closing(sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)) as original, \
             contextlib.closing(sqlite3.connect("")) as backup, \
             tempfile.TemporaryDirectory(dir=trace) as stage:
            original.backup(backup)
            backup.execute("DELETE FROM settings")
            backup.commit()
            clean = Path(stage) / "events.sqlite"
            backup.execute("VACUUM INTO ?", (str(clean),))
            clean.replace(dest)
        manifest.append(dest)
    # Do not archive preferences, shadow_repos, runtime.lock or the private Pi
    # directory. Hashes make it possible to detect incomplete log transfers.
    entries = []
    for item in sorted(manifest):
        digest = hashlib.sha256()
        with item.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        entries.append({"path": str(item.relative_to(logs)), "bytes": item.stat().st_size,
                        "sha256": digest.hexdigest()})
    (logs / "trace-manifest.json").write_text(json.dumps(entries, indent=2), encoding="utf-8")


def observed_trace_usage(logs):
    """Count completed Pi assistant replies, including when a run times out.

    Keep these independent, explicitly partial observations for auditing; never
    substitute them for a successful run's official metrics or imply an in-flight
    reply was billed 0.
    """
    keys = ("input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens")
    usage = dict.fromkeys(keys, 0)
    messages = 0
    invalid_lines = 0
    for file in (logs / "trace").rglob("*.jsonl"):
        if file.is_symlink() or not file.is_file():
            continue
        with file.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except ValueError:
                    invalid_lines += 1
                    continue
                if not isinstance(record, dict):
                    invalid_lines += 1
                    continue
                if record.get("type") != "message":
                    continue
                message = record.get("message") or {}
                if not isinstance(message, dict) or message.get("role") != "assistant":
                    continue
                buckets = message.get("usage")
                if not isinstance(buckets, dict):
                    continue
                messages += 1
                for key in keys:
                    value = buckets.get(key)
                    if isinstance(value, (int, float)) and not isinstance(value, bool):
                        usage[key] += value
    return {"assistantMessages": messages, "usage": usage,
            "invalidJsonlLines": invalid_lines,
            "note": "Completed Pi assistant replies only; excludes in-flight usage."}


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True)
    parser.add_argument("--api-lock", type=Path, default=API_LOCK)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--instruction-file", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("--max-parallel", type=int, default=4)
    parser.add_argument("--timeout", type=int, default=28800)
    parser.add_argument("--logs", required=True)
    args = parser.parse_args(argv)
    logs = Path(args.logs)
    logs.mkdir(parents=True, exist_ok=True)
    instruction = Path(args.instruction_file).read_text(encoding="utf-8")
    config = config_for(args.repository, args.model, args.thinking, args.max_parallel)
    if not instruction.strip() or args.timeout <= 0:
        raise ValueError("Empty instruction or invalid timeout")
    port = free_port()
    signal.signal(signal.SIGTERM, _handle_cancel)
    signal.signal(signal.SIGINT, _handle_cancel)
    # Pi credentials must remain accessible to Graph nodes. Pi^n isolates
    # runtime data except the current session, so keep Pi config beside it.
    with tempfile.TemporaryDirectory(prefix="pi-n-harbor-") as data_dir, \
         tempfile.TemporaryDirectory(prefix="pi-n-harbor-pi-") as pi_dir:
        env = os.environ.copy()
        env.update({"PI_N_PORT": str(port), "PI_N_DATA_DIR": data_dir,
                    "PI_CODING_AGENT_DIR": pi_dir,
                    "PI_N_ISOLATED_PI_MODELS": "1"})
        # Avoid hidden .env or role-specific overrides silently changing the
        # provider/model or thinking level for Planner, nodes or merger.
        env.update({key: args.model for key in ROLE_MODELS})
        for key in ROLE_THINKING:
            env.pop(key, None)
        with (logs / "backend.log").open("w", encoding="utf-8") as output:
            client = PiNClient(port, args.binary, args.api_lock)
            process = subprocess.Popen([args.binary], cwd=data_dir, env=env,
                                       stdout=output, stderr=subprocess.STDOUT,
                                       start_new_session=(os.name == "posix"),
                                       preexec_fn=(_parent_death_signal(os.getpid())
                                                   if sys.platform == "linux" else None))
            try:
                for _ in range(100):
                    if process.poll() is not None:
                        raise RuntimeError(f"Pi^n backend exited during startup ({process.returncode})")
                    try:
                        client.call("snapshot", timeout=1)
                        break
                    except TrialCancelled:
                        raise
                    except (OSError, RuntimeError):
                        time.sleep(0.1)
                else:
                    raise TimeoutError("Pi^n backend did not start")
                snap = run_goal(client, instruction, config, args.timeout)
                (logs / "snapshot.json").write_text(json.dumps(snap, indent=2), encoding="utf-8")
                (logs / "result.json").write_text(json.dumps({
                    "runId": snap["runId"], "route": snap.get("planType"),
                    "phase": snap["phase"], "model": args.model,
                    "planning": snap.get("planning"), "runMetrics": snap.get("runMetrics"),
                }, indent=2), encoding="utf-8")
                print(f"Pi^n {snap['runId']} completed ({snap.get('planType')})", flush=True)
            except Exception as exc:
                snap = client.last_snapshot or {}
                (logs / "snapshot.json").write_text(json.dumps(snap, indent=2), encoding="utf-8")
                (logs / "result.json").write_text(json.dumps({
                    "runId": snap.get("runId"), "route": snap.get("planType"),
                    "phase": snap.get("phase", "failed"), "model": args.model,
                    "planning": snap.get("planning"), "runMetrics": snap.get("runMetrics"),
                    "error": str(exc),
                }, indent=2), encoding="utf-8")
                raise
            finally:
                # Do not let a second Harbor signal interrupt child cleanup.
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                signal.signal(signal.SIGINT, signal.SIG_IGN)
                if process.poll() is None:
                    try:
                        if os.name == "posix":
                            os.killpg(process.pid, signal.SIGTERM)
                        else:
                            process.terminate()
                    except ProcessLookupError:
                        pass
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        try:
                            if os.name == "posix":
                                os.killpg(process.pid, signal.SIGKILL)
                            else:
                                process.kill()
                        except ProcessLookupError:
                            pass
                        process.wait()
                # The runtime directory is deleted at the end of the trial.
                # Fail closed if archiving fails rather than report an
                # unauditable successful run.
                retain_trace(data_dir, logs)
                result_path = logs / "result.json"
                if result_path.is_file():
                    result = json.loads(result_path.read_text(encoding="utf-8"))
                    observed = observed_trace_usage(logs)
                    observed["completeness"] = ("complete" if result.get("phase") == "completed"
                                                 and not result.get("error") else "partial")
                    result["observedTraceUsage"] = observed
                    result_path.write_text(json.dumps(result, indent=2), encoding="utf-8")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Pi^n Harbor trial failed: {exc}", file=sys.stderr)
        sys.exit(1)
