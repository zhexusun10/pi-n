"""Offline checks for per-process elapsed time in the published data."""
import csv
import unittest
from collections import Counter
from decimal import Decimal
from pathlib import Path

from analyze import summarize, to_csv
from export import elapsed_seconds
from run import read_jsonl

BASE = Path(__file__).resolve().parent


class TestElapsedTime(unittest.TestCase):
    def test_reject_missing_or_invalid_session_duration(self):
        for v in (None, False, "2.4", -1, 0, 0.0001, float('inf'), float('nan')):
            with self.subTest(value=v), self.assertRaises(ValueError):
                elapsed_seconds({"seconds": v})
        with self.assertRaises(ValueError):
            elapsed_seconds({})

    def test_one_time_per_session(self):
        records = list(read_jsonl(BASE / "raw.jsonl"))
        rows = summarize(records)
        self.assertEqual(len(rows), 60)
        self.assertEqual(to_csv(rows), (BASE / "sessions.csv").read_text())
        selected = [r for r in rows if r["harness"] in ("direct", "codex", "pi-only")]
        groups = Counter((r["harness"], r["task"]) for r in selected)
        self.assertEqual(len(groups), 12)
        self.assertEqual(set(groups.values()), {3})
        for raw, row in zip(records, rows):
            self.assertEqual(row["seconds"], raw["seconds"])
        for harness, total in [("direct", "464.936"), ("pi-only", "469.678"), ("codex", "490.950")]:
            seconds = sum(Decimal(str(r["seconds"])) for r in selected if r["harness"] == harness)
            self.assertEqual(seconds, Decimal(total))

    def test_blind_review_duration_matches_raw_session(self):
        data = {r["cell"]: r for r in read_jsonl(BASE / "history/pytest-raw.jsonl")}
        with (BASE / "history/scores-and-tokens.csv").open() as f:
            scored = list(csv.DictReader(f))
        self.assertEqual(len(scored), 9)
        self.assertEqual({int(r["cell"]) for r in scored}, set(data))
        for row in scored:
            run = data[int(row["cell"])]
            self.assertEqual(row["seconds"], f'{run["seconds"]:.3f}')
            self.assertEqual(row["harness"], run["harness"])
            self.assertEqual(int(row["repetition"]), run["repetition"])


if __name__ == "__main__":
    unittest.main()
