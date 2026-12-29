"""Regression checks for composing the two independently measured datasets."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from history import collect
from run import read_jsonl


class CollectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.out = self.root / "export"
        self.batch = self.root / "small.jsonl"
        self.rows = list(read_jsonl(Path(__file__).with_name("raw.jsonl")))

    def collect(self, previous):
        self.batch.write_text("".join(json.dumps(row) + "\n" for row in previous))
        args = ["collect.py", str(self.root), str(self.out), "--previous", str(self.batch)]
        with patch("sys.argv", args):
            collect.main()

    def test_rejects_combined_data_before_writing_anything(self):
        with patch("sys.stderr"), self.assertRaises(SystemExit) as err:
            self.collect(self.rows)
        self.assertEqual(err.exception.code, 2)
        self.assertFalse(self.out.exists())

    def test_rejects_wrong_51_cells(self):
        with self.assertRaisesRegex(ValueError, "cell"):
            self.collect(self.rows[:50] + self.rows[:1])
        self.assertFalse(self.out.exists())

    def test_combines_exactly_the_requested_51_rows_with_nine_new_sessions(self):
        previous = self.rows[:51]
        previous[0]["calls"][0]["input"] += 1
        previous[0]["calls"][0]["totalTokens"] += 1
        for n, row in enumerate(self.rows[51:], 1):
            d = self.root / f"{n:02d}-pytest-{row['repetition']}-{row['harness']}"
            d.mkdir()
            (d / "result.json").write_text(json.dumps(row))
            (d / "changes.patch").write_text("")
        with patch.object(collect, "extract", side_effect=self.rows[51:]):
            self.collect(previous)
        combined = list(read_jsonl(self.out / "raw.jsonl"))
        self.assertEqual(combined[:51], previous)
        self.assertEqual(combined[51:], list(read_jsonl(self.out / "pytest-raw.jsonl")))
        self.assertEqual(len(combined), 60)


if __name__ == "__main__":
    unittest.main()
