import json
import argparse
import tempfile
import subprocess
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from round import launch
from corpus import curate
from grade import score
from interim import correctness
from telemetry import verified


class D70(unittest.TestCase):
    def test_design_without_leaks(self):
        for heading in ("What to build", "要做的事", "做法", "已決定的做法", "Decided approach", "不做"):
            issue = curate(dict(title="task", number=1, body=f"## {heading}\nDesign\nfix abcdef12\n## Handoff\nsecret"))
            self.assertEqual(issue["body"], f"{heading}\nDesign")

    def test_partial_credit_and_broken_baseline(self):
        row = dict(items=["a", "b", "c", "d"], fail_to_pass=["a", "b"])
        result = score(row, dict(passed=["a"], failed=["b", "c"], skipped=["d"], status=1))
        self.assertEqual((result["fixed_fraction"], result["regressions"], result["all_pass"]), (.5, 2, False))
        self.assertEqual(score(row, None)["fixed_fraction"], 0)
        self.assertEqual(score(row, None)["regressions"], 0)

    def test_pair_weight_not_item_weight(self):
        def case(fixed, n, broken=0):
            return dict(fixed=fixed, deciding=n, regressions=broken, all_pass=fixed == n and not broken)
        metrics = correctness([(case(0, 1), case(1, 1)), (case(10, 10), case(8, 10, 1))])
        self.assertEqual((metrics["old_mean"], metrics["new_mean"]), (.5, .9))
        self.assertTrue(metrics["noninferior_mean"])
        self.assertEqual(metrics["new_regressions"], 1)
        self.assertFalse(metrics["no_regressions"])

    def test_pairs_require_order_and_unique_cases(self):
        with tempfile.TemporaryDirectory() as tmp:
            old, new = Path(tmp) / "old", Path(tmp) / "new"
            for path, arm in ((old, "local"), (new, "next")):
                path.write_text(json.dumps(dict(case=1, arm=arm, issue_sha256="a", test_diff_sha256="b",
                                                fixed=0, deciding=1, regressions=0, all_pass=False)))
            cli = [sys.executable, Path(__file__).resolve().parents[1] / "interim.py", "--pair"]
            subprocess.run([*cli, old, new], check=True, capture_output=True)
            for args in ([new, old], [old, new, "--pair", old, new]):
                self.assertEqual(subprocess.run([*cli, *args], capture_output=True).returncode, 2)

    def test_compounds(self):
        self.assertTrue(verified('/bin/sh -lc "cd board && bun test foo.test.ts"'))
        self.assertTrue(verified("cd worker && PYTHONPATH=src uv run --no-project python -m pytest -q"))
        self.assertFalse(verified('echo "cd x && pytest"'))
        self.assertFalse(verified("pytest || true"))

    def test_previously_passing_sibling_is_not_a_fix(self):
        row = dict(items=["red", "green"], fail_to_pass=["red"])
        result = score(row, dict(status=1, failed=["red"], passed=["green"], skipped=[]), "PASS")
        self.assertEqual((result["fixed_fraction"], result["regressions"], result["blind"]), (0, 0, "PASS"))
        self.assertFalse(result["all_pass"])


    def test_incomplete_bootstrap_still_has_an_attempt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "lock").write_text(json.dumps({"selected":[{"id": 4}]}))
            with self.assertRaises(FileNotFoundError):
                launch(argparse.Namespace(lock=root / "lock", id=4, out=root / "out", issue=root / "missing"))
            data = json.loads((root / "out/attempt.json").read_text())
            self.assertEqual((data["id"], data["status"]), (4, "bootstrap failed"))
            self.assertGreaterEqual(data["elapsed_seconds"], 0)
