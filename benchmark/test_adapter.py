"""Model-free contract tests: python3 -m unittest discover -s benchmark -p 'test_*.py'."""

import contextlib
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from benchmark.run import API_LOCK, PiNClient, config_for, harbor_usage, observed_trace_usage, retain_trace, run_goal


FAKE_BACKEND = '''#!/usr/bin/env python3
import json, os, sys, uuid
from http.server import HTTPServer, BaseHTTPRequestHandler
media = ''' + repr(API_LOCK.read_text().strip()) + '''
epoch = str(uuid.uuid4())
if sys.argv[1:] == ['--api-inventory']:
 print(json.dumps({'schema':1, 'apiMajor':1, 'contractId':media.split('.')[-1].split('+')[0], 'browserMediaType':media, 'commands':[
  {'command':'snapshot','operation':'','httpIdentity':'read','callable':True},
  {'command':'plan_goal','operation':'','httpIdentity':'connectionToken','callable':True}]}))
 sys.exit()
class ProtocolHandler(BaseHTTPRequestHandler):
 def send_response(self, code, message=None):
  assert self.headers['Content-Type'] == media
  assert str(uuid.UUID(self.headers['X-Pi-N-Request-Id'])) == self.headers['X-Pi-N-Request-Id']
  if self.path.endswith('plan_goal'):
   assert self.headers['X-Pi-N-Operation'].startswith(epoch + ':')
  else:
   assert 'X-Pi-N-Operation' not in self.headers
  super().send_response(code, message)
  self.send_header('X-Pi-N-Instance',epoch)
'''


def adapter_command(root, backend):
    script = root / "backend.py"
    script.write_text(backend, encoding="utf-8")
    runner = Path(__file__).with_name("run.py")
    if os.name == "nt":
        # CreateProcess does not honor shebangs. Prefix only the Python fixture
        # with its interpreter, keeping both inventory and HTTP as real children.
        return [sys.executable, "-c", """
import runpy, subprocess, sys
sys.argv.pop(0)
backend = sys.argv[2]
spawn = subprocess.Popen
def launch(args, *rest, **kwargs):
    if args[0] == backend:
        args = [sys.executable, *args]
    return spawn(args, *rest, **kwargs)
subprocess.Popen = launch
runpy.run_path(sys.argv[0], run_name="__main__")
""", str(runner), "--binary", str(script)]
    script.chmod(0o755)
    return [sys.executable, str(runner), "--binary", str(script)]


class FakeClient:
    def __init__(self, initial, following=()):
        self.initial = initial
        self.following = iter(following)
        self.calls = []

    def call(self, command, data=None, timeout=30):
        self.calls.append((command, data))
        if command == "plan_goal":
            return self.initial
        if command in ("control", "snapshot"):
            return next(self.following)
        raise AssertionError(command)


def state(phase, route="graph", approved=True):
    return {"runId": "one", "phase": phase, "planType": route, "approved": approved,
            "nodes": {"work": {"status": "completed" if phase == "completed" else "running"}},
            "publication": {"status": "completed" if phase == "completed" else "publishing"}}


class AdapterTests(unittest.TestCase):
    def test_client_never_negotiates_an_unknown_api_inventory(self):
        media = API_LOCK.read_text().strip()
        digest = media.split(".")[-1].split("+")[0]
        valid = {"schema": 1, "apiMajor": 1, "contractId": digest, "browserMediaType": media, "commands": []}
        for override in ({"schema": None}, {"schema": True}, {"schema": 999}, {"apiMajor": True},
                         {"contractId": "0" * 64, "browserMediaType": media.replace(digest, "0" * 64)},
                         {"browserMediaType": "application/json"},
                         {"browserMediaType": media.replace(".v1.", ".v999.")}):
            with patch("subprocess.check_output", return_value=json.dumps(valid | override)):
                with self.assertRaisesRegex(RuntimeError, "Unsupported Pi"):
                    PiNClient(1234, "backend")
        with patch("subprocess.check_output", return_value=json.dumps(valid)):
            self.assertEqual(PiNClient(1234, "backend").media, media)

    def test_single_model_graph_mode_and_approval(self):
        with tempfile.TemporaryDirectory() as repo:
            config = config_for(repo, "anthropic/sonnet", "low", 2)
            self.assertTrue(config["autoApprove"])
            self.assertEqual(config["maxFeedback"], 3)
            client = FakeClient(state("running"), [state("completed")])
            finished = run_goal(client, "Build the feature", config, 2, 0)
            self.assertEqual(finished["phase"], "completed")
            self.assertEqual(client.calls[0], ("plan_goal", {"goal": "Build the feature", "config": config, "mode": "graph"}))
            self.assertEqual(client.calls[1][0], "snapshot")
            with self.assertRaisesRegex(RuntimeError, "awaiting_approval"):
                run_goal(FakeClient(state("awaiting_approval", approved=False)), "Build the feature", config, 2, 0)

    def test_plan_failure_never_retries_as_serial(self):
        class FailingClient(FakeClient):
            def call(self, command, data=None, timeout=30):
                self.calls.append((command, data))
                raise RuntimeError("Native Graph execution requires macOS sandbox-exec")

        client = FailingClient(state("running"))
        with self.assertRaisesRegex(RuntimeError, "Native Graph"):
            run_goal(client, "task", {}, 1)
        self.assertEqual([command for command, _ in client.calls], ["plan_goal"])

    def test_compile_trial_rejects_direct_even_with_forged_approval(self):
        for approval in ({}, {"approved": True}):
            client = FakeClient({"runId": "one", "planType": "serial", "phase": "completed",
                                 "nodes": {"task": {"status": "completed"}}, **approval})
            with self.assertRaisesRegex(RuntimeError, "unexpected Run mode"):
                run_goal(client, "task", {}, 1)
            self.assertEqual(len(client.calls), 1)

    def test_fail_closed_on_graph_without_publication(self):
        snap = state("completed")
        snap["publication"] = None
        with self.assertRaisesRegex(RuntimeError, "without published"):
            run_goal(FakeClient(snap), "task", {}, 1)

    def test_fail_closed_on_attention_and_foreign_run(self):
        with self.assertRaisesRegex(RuntimeError, "needs_attention"):
            run_goal(FakeClient(state("needs_attention")), "task", {}, 1)
        other = state("completed")
        other["runId"] = "two"
        with self.assertRaisesRegex(RuntimeError, "switched runs"):
            run_goal(FakeClient(state("running"), [other]), "task", {}, 1, 0)

    def test_partial_trace_usage_survives_unfinished_run(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            session = root / "trace/sessions/node/session.jsonl"
            session.parent.mkdir(parents=True)
            session.write_bytes(b''.join([
                (json.dumps({"type": "message", "message": {"role": "assistant",
                            "usage": {"input": 2, "output": 3, "cacheRead": 7}}}) + '\n').encode('utf-8'),
                (json.dumps({"type": "message", "message": {"role": "assistant",
                            "usage": {"input": 4, "output": 8, "reasoning": 6}}}) + '\n').encode('utf-8'),
                b'123\n',  # non-object JSON record
                b'{"type":"message","message":\xe4\xb8\n',  # interrupted multi-byte UTF-8 record
            ]))
            (root / "trace/planning/first").mkdir(parents=True)
            (root / "trace/planning/first/partition.jsonl").write_text(
                json.dumps({"type": "message_end", "message": {"role": "assistant",
                            "usage": {"input": 1000}}}) + '\n')
            data = observed_trace_usage(root)
            self.assertEqual(data["assistantMessages"], 2)
            self.assertEqual(data["invalidJsonlLines"], 2)
            self.assertEqual(data["usage"]["input"], 6)
            self.assertEqual(data["usage"]["cacheRead"], 7)
            self.assertEqual(data["usage"]["reasoning"], 6)

    def test_usage_includes_cached_tokens_in_harbor_input(self):
        result = {"runMetrics": {"totalUsage": {
            "input": 10, "cacheRead": 7, "cacheWrite": 3, "output": 4,
        }}}
        self.assertEqual(harbor_usage(result), {"input": 20, "cache": 7, "output": 4})
        self.assertEqual(
            harbor_usage({"runMetrics": {"totalUsage": {"input": None, "cacheRead": 2, "cacheWrite": None, "output": 5}}}),
            {"input": 2, "cache": 2, "output": 5},
        )
        self.assertIsNone(harbor_usage({"phase": "failed"}))

    def test_trace_strips_database_preferences_without_changing_live_wal(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data, logs = root / "data", root / "logs"
            data.mkdir()
            logs.mkdir()
            with contextlib.closing(sqlite3.connect(data / "events.sqlite")) as db:
                db.execute("pragma journal_mode=WAL")
                db.execute("create table events (payload text)")
                db.execute("create table settings (id integer primary key, payload text)")
                db.execute("insert into settings values (1, 'private-preference-marker')")
                db.execute("insert into events values ('one')")
                db.commit()
                retain_trace(data, logs)
                self.assertEqual(db.execute("select payload from settings").fetchone(), ('private-preference-marker',))
            archived = logs / "trace/events.sqlite"
            with contextlib.closing(sqlite3.connect(archived)) as copy:
                self.assertEqual(copy.execute("select payload from events").fetchone(), ('one',))
                self.assertEqual(copy.execute("select count(*) from settings").fetchone(), (0,))
            self.assertNotIn(b'private-preference-marker', archived.read_bytes())

    def test_trace_keeps_sessions_and_sqlite_wal_but_not_shadow_repos_or_symlinks(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data, logs = root / "data", root / "logs"
            data.mkdir()
            logs.mkdir()
            (data / "planning" / "one" / "partition-session").mkdir(parents=True)
            (data / "planning" / "one" / "partition.jsonl").write_text('partition')
            (data / "planning" / "one" / "partition-session" / "turns.jsonl").write_text('turns')
            (data / "sessions" / "node").mkdir(parents=True)
            (data / "sessions" / "node" / "agent.jsonl").write_text('node')
            (data / "sessions" / "node" / "jiti").mkdir()
            (data / "sessions" / "node" / "jiti" / "compiled.mjs").write_text('cache')
            (data / "planner-sessions" / "run").mkdir(parents=True)
            (data / "planner-sessions" / "run" / "turns.jsonl").write_text('planner')
            (data / "mergers" / "run").mkdir(parents=True)
            (data / "mergers" / "run" / "output.jsonl").write_text('merger')
            (data / "shadow_repos").mkdir()
            (data / "shadow_repos" / "secret").write_text('no')
            leak = data / "sessions" / "node" / "leak"
            try:
                leak.symlink_to(data / "shadow_repos" / "secret")
            except OSError as error:
                if getattr(error, "winerror", None) != 1314:
                    raise
                # Restricted Windows runners can still exercise the same
                # traversal with a directory junction to the excluded tree.
                subprocess.run(["cmd", "/c", "mklink", "/J", str(leak), str(data / "shadow_repos")],
                               check=True, capture_output=True)
            with contextlib.closing(sqlite3.connect(data / "events.sqlite")) as db:
                db.execute("pragma journal_mode=WAL")
                db.execute("create table settings (id integer primary key, payload text)")
                db.execute("create table events (payload text)")
                db.execute("insert into events values ('one')")
                db.commit()
                retain_trace(data, logs)
            with contextlib.closing(sqlite3.connect(logs / "trace/events.sqlite")) as copy:
                self.assertEqual(copy.execute("select payload from events").fetchone(), ('one',))
            self.assertTrue((logs / "trace/planning/one/partition-session/turns.jsonl").is_file())
            self.assertTrue((logs / "trace/planner-sessions/run/turns.jsonl").is_file())
            self.assertTrue((logs / "trace/sessions/node/agent.jsonl").is_file())
            self.assertTrue((logs / "trace/mergers/run/output.jsonl").is_file())
            self.assertFalse((logs / "trace/shadow_repos").exists())
            self.assertFalse((logs / "trace/sessions/node/leak").exists())
            self.assertFalse((logs / "trace/sessions/node/jiti").exists())
            manifest = json.loads((logs / "trace-manifest.json").read_text())
            self.assertEqual(len(manifest), 6)
            self.assertTrue(all(entry['sha256'] and entry['bytes'] > 0 for entry in manifest))

    def test_reject_unqualified_model(self):
        with tempfile.TemporaryDirectory() as repo:
            with self.assertRaisesRegex(ValueError, "provider/model"):
                config_for(repo, "sonnet", "medium", 4)

    def test_graph_lifecycle_requires_publication_in_task_directory(self):
        backend = FAKE_BACKEND + '''
from pathlib import Path
repo = None
class Handler(ProtocolHandler):
 def do_POST(self):
  global repo
  body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  if self.path.endswith('plan_goal'):
   assert body.get('mode') == 'graph' and body['config']['autoApprove'] is True
   assert os.environ['PLANNER_MODEL'] == os.environ['NODE_AGENT_MODEL'] == body['config']['model']
   repo = Path(body['config']['repository'])
   result = {'runId':'graph-run','phase':'running','approved':True,'planType':'graph'}
  elif self.path.endswith('snapshot'):
   if repo is None: result = {'runId':'','phase':'draft'}
   else:
    (repo/'published.txt').write_text('merged result')
    result = {'runId':'graph-run','phase':'completed','approved':True,'planType':'graph',
      'nodes':{'first':{'status':'completed'},'second':{'status':'completed'}},
      'publication':{'status':os.environ.get('FAKE_PUBLICATION','completed')}}
  else: raise AssertionError(self.path)
  data = json.dumps({'result':result}).encode()
  self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
 def log_message(self, *args): pass
HTTPServer(('127.0.0.1',int(os.environ['PI_N_PORT'])),Handler).serve_forever()
'''
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "instruction.txt").write_text("Build both features")
            command = [*adapter_command(root, backend), "--repository", str(root),
                       "--instruction-file", str(root / "instruction.txt"),
                       "--model", "openai/gpt-test", "--logs", str(root / "logs"),
                       "--timeout", "10"]
            success = subprocess.run(command, capture_output=True, text=True, timeout=20)
            self.assertEqual(success.returncode, 0, success.stderr)
            self.assertEqual((root / "published.txt").read_text(), "merged result")
            result = json.loads((root / "logs/result.json").read_text())
            self.assertEqual((result["route"], result["phase"]), ("graph", "completed"))
            self.assertEqual(result["observedTraceUsage"]["completeness"], "complete")
            self.assertEqual(json.loads((root / "logs/snapshot.json").read_text())["runId"], "graph-run")
            self.assertTrue((root / "logs/trace-manifest.json").exists())
            failure = subprocess.run(command, env={**os.environ, "FAKE_PUBLICATION": "failed"},
                                     capture_output=True, text=True, timeout=20)
            self.assertNotEqual(failure.returncode, 0)
            self.assertIn("without published", failure.stderr)
            failed_result = json.loads((root / "logs/result.json").read_text())
            self.assertEqual((failed_result["runId"], failed_result["route"]), ("graph-run", "graph"))
            self.assertEqual(failed_result["observedTraceUsage"]["completeness"], "partial")
            self.assertEqual(json.loads((root / "logs/snapshot.json").read_text())["runId"], "graph-run")
            self.assertTrue((root / "logs/trace-manifest.json").exists())

    @unittest.skipUnless(os.name == "posix", "SIGTERM is uncatchable on Windows")
    def test_cancel_terminates_backend_without_detached_work(self):
        backend = FAKE_BACKEND + '''
import time
from pathlib import Path
root = Path(os.environ['FAKE_TEST_DIR'])
(root/'backend.pid').write_text(str(os.getpid()))
class Handler(ProtocolHandler):
 def do_POST(self):
  self.rfile.read(int(self.headers['Content-Length']))
  if self.path.endswith('plan_goal'):
   (root/'planning.started').write_text('yes')
   time.sleep(60)
  data = json.dumps({'result':{'runId':'','phase':'draft'}}).encode()
  self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
 def log_message(self, *args): pass
HTTPServer(('127.0.0.1',int(os.environ['PI_N_PORT'])),Handler).serve_forever()
'''
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'instruction.txt').write_text('task')
            process = subprocess.Popen([
                *adapter_command(root, backend), '--repository', str(root),
                '--instruction-file', str(root / 'instruction.txt'),
                '--model', 'openai/test', '--logs', str(root / 'logs'),
                '--timeout', '80',
            ], env={**os.environ, 'FAKE_TEST_DIR': str(root)},
               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                deadline = time.monotonic() + 10
                while not (root / 'planning.started').exists():
                    self.assertIsNone(process.poll(), 'runner terminated before planning')
                    self.assertLess(time.monotonic(), deadline, 'runner never started planning')
                    time.sleep(0.05)
                backend_pid = int((root / 'backend.pid').read_text())
                process.send_signal(signal.SIGTERM)
                _, stderr = process.communicate(timeout=10)
                self.assertNotEqual(process.returncode, 0)
                self.assertIn('Harbor cancelled Pi^n', stderr)
                self.assertIn('cancelled', (root / 'logs/result.json').read_text())
                with self.assertRaises(ProcessLookupError):
                    os.kill(backend_pid, 0)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate(timeout=5)

    @unittest.skipUnless(sys.platform == "linux", "Linux parent-death signal")
    def test_forced_runner_kill_cannot_leave_live_backend(self):
        driver = '''import os, signal, subprocess, sys, time
from pathlib import Path
from benchmark.run import _parent_death_signal
p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
                     start_new_session=True, preexec_fn=_parent_death_signal(os.getpid()))
Path(sys.argv[1]).write_text(str(p.pid))
time.sleep(60)
'''
        with tempfile.TemporaryDirectory() as temp:
            pid_file = Path(temp) / "child.pid"
            process = subprocess.Popen([sys.executable, "-c", driver, str(pid_file)])
            child_pid = None
            try:
                deadline = time.monotonic() + 10
                while not pid_file.exists():
                    self.assertIsNone(process.poll(), "driver died before spawning backend")
                    self.assertLess(time.monotonic(), deadline, "driver did not spawn backend")
                    time.sleep(0.05)
                child_pid = int(pid_file.read_text())
                process.kill()
                process.wait(timeout=5)
                deadline = time.monotonic() + 5
                while True:
                    try:
                        status = Path(f"/proc/{child_pid}/stat").read_text()
                    except FileNotFoundError:
                        break
                    if status.split(") ", 1)[1][0] == "Z":
                        break
                    self.assertLess(time.monotonic(), deadline, "orphan backend still executing")
                    time.sleep(0.05)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
                if child_pid and Path(f"/proc/{child_pid}/stat").exists():
                    try:
                        os.kill(child_pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_local_backend_lifecycle_and_fixed_role_models(self):
        # Stand-in for the Pi^n binary to exercise actual loopback HTTP,
        # backend process startup/cleanup, per-trial request and log artifacts.
        backend = FAKE_BACKEND + '''
class Handler(ProtocolHandler):
 def do_POST(self):
  body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  if self.path.endswith('plan_goal'):
   assert body.get('mode') == 'graph'
   assert body['config']['autoApprove'] is True
   assert os.getcwd() != body['config']['repository']
   assert all(os.environ[k] == body['config']['model'] for k in ('PLANNER_MODEL','NODE_AGENT_MODEL','MERGER_MODEL'))
   assert all(k not in os.environ for k in ('PLANNER_THINKING','NODE_AGENT_THINKING','MERGER_THINKING'))
   result = {'runId':'trial', 'approved':True, 'phase':'running', 'planType':'graph'}
  elif self.path.endswith('snapshot'):
   result = {'runId':'trial', 'approved':True, 'phase':'completed', 'planType':'graph', 'publication':{'status':'completed'}, 'nodes':{'task':{'status':'completed'}}}
  else: raise AssertionError(self.path)
  data = json.dumps({'result':result}).encode()
  self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
 def log_message(self, *args): pass
HTTPServer(('127.0.0.1',int(os.environ['PI_N_PORT'])),Handler).serve_forever()
'''
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "instruction.txt").write_text("Actual Harbor instruction\n")
            result = subprocess.run([
                *adapter_command(root, backend), "--repository", str(root),
                "--instruction-file", str(root / "instruction.txt"),
                "--model", "openai/gpt-test", "--logs", str(root / "logs"),
                "--timeout", "10",
            ], env={**os.environ, "PLANNER_THINKING": "off", "NODE_AGENT_THINKING": "high"},
               capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads((root / "logs/result.json").read_text())["phase"], "completed")
            self.assertTrue((root / "logs/backend.log").exists())


if __name__ == "__main__":
    unittest.main()
