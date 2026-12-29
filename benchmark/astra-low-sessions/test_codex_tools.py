"""Offline checks for public tool evidence and private rollout projection."""
from copy import deepcopy
from pathlib import Path
import unittest

from analyze import summarize
from export import CODEX_EXEC, check_codex_tools, codex_tools
from run import read_jsonl

BASE = Path(__file__).resolve().parent


def item(kind, cid="test", **data):
    return {"type": "response_item", "payload": {"type": kind, "call_id": cid, **data}}


class ToolEvidenceTest(unittest.TestCase):
    def test_only_tool_names_leave_the_rollout(self):
        events = [
            item("message"), item("additional_tools"), item("reasoning"),
            item("custom_tool_call", name="exec", input="private", metadata="extra"),
            {"type": "token_usage_record"}, {"type": "event_msg"},
            item("custom_tool_call_output", output="private"),
            item("custom_tool_call", "next", name="exec"),
            item("custom_tool_call_output", "next"),
        ]
        self.assertEqual(codex_tools(events), [{"type": "custom_tool_call", "name": "exec"}] * 2)

    def test_invalid_or_ambiguous_trace_fails_closed(self):
        call = item("custom_tool_call", name="exec")
        result = item("custom_tool_call_output")
        for events in ([call, call, result], [call], [result], [call, result, result],
                       [item("function_call", name="exec")], [item("web_search_call")],
                       [item("custom_tool_call", name="different"), result],
                       [item("custom_tool_call", None, name="exec"), result]):
            with self.subTest(length=len(events)), self.assertRaises(ValueError):
                codex_tools(events)

    def test_public_rows_require_the_two_field_schema(self):
        for invalid in (None, {}, [dict(CODEX_EXEC, input="extra")], [{"name": "exec"}]):
            with self.assertRaises(ValueError):
                check_codex_tools(invalid)
        rows = list(read_jsonl(BASE / "raw.jsonl"))
        damaged = deepcopy(rows)
        next(r for r in damaged if r["harness"] == "codex").pop("top_level_tools")
        with self.assertRaisesRegex(ValueError, "custom_tool_call"):
            summarize(damaged)

    def test_recorded_tools_are_not_model_call_counters(self):
        sessions = list(read_jsonl(BASE / "raw.jsonl"))
        history = list(read_jsonl(BASE / "history/pytest-raw.jsonl"))
        self.assertEqual(sessions[-9:], history)
        for rows, count, tools in ((sessions, 12, 58), (history, 3, 28),
                                   (list(read_jsonl(BASE / "interrupted.jsonl")), 1, 3)):
            codex = [r for r in rows if r["harness"] == "codex"]
            self.assertEqual(len(codex), count)
            for r in codex:
                self.assertTrue(r["top_level_tools"])
                check_codex_tools(r["top_level_tools"])
            self.assertEqual(sum(len(r["top_level_tools"]) for r in codex), tools)
        self.assertEqual(sum(r["model_calls"] for r in summarize(sessions) if r["harness"] == "codex"), 70)


if __name__ == "__main__":
    unittest.main()
