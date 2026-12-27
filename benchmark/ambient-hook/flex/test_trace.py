"""Offline checks for future runs. No Direct session, sidecar or account."""
import json
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import trace_events
import trace_trial


class Trace(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.run_module = trace_trial.install(observe_seconds=420)

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.backend = self.run_module.Observed(SimpleNamespace(base=Path(tmp.name), client=None))
        self.backend.begin(self.backend.base / "hook.json")
        self.backend.started_wall = 0
        self.backend.sessions.add("author")
        self.log = self.backend.base / "data/sessions/project/author.jsonl"
        self.log.parent.mkdir(parents=True)

    def write(self, second, **message):
        with self.log.open("a", encoding="utf8") as out:
            entry = dict(timestamp=f"1970-01-01T00:00:{second:02d}Z", message=message)
            out.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def test_physical_lines_and_correlated_feedback(self):
        secret = "private\u0085value\u2028\u2029"
        def call(key, cmd):
            return dict(id=key, type="toolCall", name="bash", arguments={"command": cmd})
        self.write(1, role="assistant", content=[
            call("a", "python -c \"subprocess.run(['xx', '--check-hook', '123', 'our-id'])\""),
            call("b", "'pi-n' --check-hook 123 different"),
            call("c", "node --check example.js"),
            call("d", '"pi-n" --check-hook "123" "our-id"')])
        for i, key in enumerate(("other", "b", "c", "d", "a"), 2):
            data = dict(status="active", listenerCount=1, listenerTransports=["stdout"],
                        hasHandler=True, hasPrompt=False, onEmptyHandlerOutput="finish", name=secret)
            if key == "a":
                data = dict(status="invalid", error=secret, hint=secret, code="missing_on", path="$.on")
            data["format"] = "v1"
            text = secret + "\n" + json.dumps(data, ensure_ascii=False, indent=2) + "\nCommand exited"
            self.write(i, role="toolResult", toolCallId=key, isError=key == "a",
                       content=[dict(type="text", text=text)])
        # Frozen readers also get back the original text, even for privacy auditing.
        path = next((self.backend.base / "data/sessions").glob("*/*.jsonl"))
        old = [json.loads(line) for line in path.read_text(encoding="utf8").splitlines()]
        self.assertEqual(len(old), 6)
        self.assertIn(secret, old[-1]["message"]["content"][0]["text"])
        task = SimpleNamespace(r={}, b=self.backend, check="'pi-n' --check-hook 123 our-id")
        self.assertEqual(trace_trial.trial.observe(task), {"command": 2, "seen": 1})
        a, b, c, d = task.r["tools"]
        self.assertEqual(a["report"], dict(status="invalid", format="v1", code="missing_on", path="$.on"))
        self.assertFalse(a["ok"])
        self.assertEqual(a["returned"], 6)
        self.assertEqual(b["tool"], "unbound-check")
        self.assertNotIn("report", c)
        self.assertEqual(d["report"]["listenerTransports"], ["stdout"])
        self.assertNotIn("private", json.dumps(task.r))
        self.assertEqual(trace_events.counts(task.r["tools"], 3), {"command":2})

    def test_only_current_command_reports_prove_activation(self):
        status = self.backend.manifest.with_name("hook-status.json")
        self.write(1, role="assistant", content=[dict(type="toolCall", name="read", id="r",
                                                      arguments=dict(path=str(status)))])
        self.write(2, role="toolResult", toolCallId="r",
                   content=[dict(type="text", text='{\n  "status": "active",\n  "defaultTarget": "existing"\n}')])
        task = SimpleNamespace(r={}, b=self.backend, check="x --check-hook 123 our-id")
        self.assertEqual(trace_trial.trial.observe(task), {})
        for value in ({"status": "active"}, {"status": "active", "format": "foreign"}):
            self.assertIsNone(trace_events.report(json.dumps(value)))
        inputs = trace_trial.inputs()
        self.assertIn("src/services/ambientHook.zh.txt", inputs)
        self.assertIn("src/services/ambientHook.ts", inputs)
        self.assertIn("benchmark/ambient-hook/flex/challenges.py", inputs)
        self.assertIn(trace_trial.RENDERER.relative_to(trace_trial.trial.ROOT).as_posix(), inputs)
        self.assertFalse(any(k.endswith(("renderer.ts.txt", "baseline.zh.txt", "judge.txt", "PROTOCOL.md"))
                             for k in inputs))

    def test_duplicate_cases_and_existing_manifest_stop_before_sampling(self):
        output = self.backend.base / "fresh.jsonl"
        args = ["trace_trial.py", "--live", "--out", str(output), "--cases", "board"]
        with patch("sys.stderr"), patch("sys.argv", args + ["board"]), self.assertRaises(SystemExit) as err:
            trace_trial.main()
        self.assertEqual(err.exception.code, 2)
        output.with_suffix(".meta.json").touch()
        with patch("sys.stderr"), patch("sys.argv", args), self.assertRaises(SystemExit) as err:
            trace_trial.main()
        self.assertEqual(err.exception.code, 2)
        self.assertFalse(output.exists())

    def test_product_renderer_and_separate_milestones(self):
        draft = dict(definitionPath="/a/hook.json",
                     scriptsDirectory="/a/scripts", localData="/a/local", referenceDirectory="/a/ref",
                     checkCommand="pi-n --check-hook 123 our-id", currentRunId="selected", currentMode="direct")
        prompt = trace_trial.render(draft, "product", "任务 $1 和 @@CURRENT@@", True)
        self.assertIn("目标对话：续接当前 Direct", prompt)
        row = dict(trace={"files":[[2, True, "invalid"], [12, True, "active"]]},
                   tools=[dict(tool="command", returned=4, report={"status":"invalid"}, ok=False),
                          dict(tool="command", returned=14, report={"status":"active"}, ok=True)],
                   authorSec=23, timeline=[["before-events", 24], ["done", 47]])
        self.assertEqual(trace_events.milestones(row), dict(
            definition=2, firstReport=4, invalidReport=4, active=12, activeReport=14,
            activeAfterInvalid=14, authorDone=23, **{"before-events": 24, "done":47}))

    def test_shapes_exclude_values_and_arbitrary_keys(self):
        path = self.backend.manifest
        path.write_text('{"name":"private","listen":{"stdout":"private"},"private":true}')
        self.backend.tick()
        path.write_text('{"listen":{"stdout":"private"},"on":"private","handler":"private"}')
        path.with_name("connection.json").write_text('{"status":"active","token":"private"}')
        self.backend.tick()
        steps = self.backend.diagnostics["definition"]
        self.assertEqual(steps[-2][1]["unknown"], 1)
        self.assertEqual(steps[-1][1]["fields"], ["handler", "listen", "on"])
        self.assertEqual(steps[-1][2], {"status":"active"})
        self.assertNotIn("private", json.dumps(steps))
        report = trace_events.report('{"status":"invalid","format":"v1","path":"$.listen[0].private","code":"private"}')
        self.assertEqual(report, {"status":"invalid", "format":"v1", "path":"$.listen[].?"})

    def test_secondary_error_does_not_replace_timeout(self):
        self.log.write_text("{", encoding="utf8")
        task = SimpleNamespace(b=self.backend, r={"pass": False, "stage": "author"}, check="x")
        with self.assertRaisesRegex(TimeoutError, "original"):
            try:
                raise TimeoutError("original")
            finally:
                trace_trial.trial.observe(task)
        self.assertTrue(trace_trial.finish(task.r)["excluded"])
        self.assertEqual(task.r["auditErrors"], [["tools", "JSONDecodeError"]])

    def test_profile_failure_does_not_replace_timeout(self):
        run = self.run_module
        def timeout(task, arm):
            task.stage("author")
            raise TimeoutError("timed out")
        with patch.object(run, "sidecar", return_value=nullcontext(self.backend)), \
             patch.object(run.Trial, "business", timeout), \
             patch.object(run.Observed.__base__, "audit", side_effect=ValueError("private")):
            row = trace_trial.finish(run.one("product", "board", 1, {"product": "product"}))
        self.assertTrue(row["excluded"])
        self.assertEqual((row["stage"], row["error"]), ("author", "TimeoutError:timeout"))
        self.assertEqual(row["trace"]["auditErrors"], [["profile", "ValueError"]])
        self.assertNotIn("private", json.dumps(row))

    def test_late_recovery_cannot_start_business_probe(self):
        import sidecar
        b = self.backend
        b.author = "writer"
        b.started = 1
        parent = type(b).__base__
        with patch.object(parent, "settled", side_effect=TimeoutError("original")), \
             patch.object(trace_trial, "time") as clock, \
             patch.object(sidecar, "until", return_value="completed") as wait:
            clock.monotonic.side_effect = [1, 301, 301, 354]
            with self.assertRaisesRegex(TimeoutError, "original"):
                b.settled("writer")
        self.assertEqual(wait.call_args.args[1], 120)
        self.assertEqual(b.diagnostics["deadlineSec"], 300)
        self.assertEqual(b.diagnostics["afterDeadline"], {"outcome":"completed", "at":353})


if __name__ == "__main__":
    unittest.main()
