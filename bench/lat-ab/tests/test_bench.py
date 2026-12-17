import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / "bench.py"


class Bench(unittest.TestCase):
    def test_lock_rejects_missing_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = subprocess.run([sys.executable, CLI, "lock", tmp], capture_output=True, text=True)
            self.assertNotEqual(p.returncode, 0)
            self.assertIn("shortfall", p.stdout)
            self.assertFalse((Path(tmp) / "lock.json").exists())

    def test_reserve_order_and_exhaustion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            deps = root / "dependencies"
            deps.write_text("pinned")
            for i in range(56):
                part = root / f"{i:03}"
                part.mkdir()
                (root / f"{i}.json").write_text(json.dumps({"number": i}))
                row = dict(id=i, issue=i, project=["LAT", "spotify", "shopee", "gohakka"][i % 4],
                           valid=i != 0, reason="skipped")
                (part / "result.json").write_text(json.dumps(row))
            subprocess.run([sys.executable, CLI, "lock", root, "--dependencies", deps, "--tracker", root], check=True)
            lock = root / "lock.json"
            data = json.loads(lock.read_text())
            self.assertEqual(len(data["selected"]), 50)
            self.assertTrue(all(data["substitutes"].values()))
            self.assertEqual(data["excluded"], {"0": "skipped"})
            self.assertEqual(data["dependencies"], ["pinned"])
            selected = next(row for row in data["selected"] if row["project"] == "LAT")
            for i, reserve in enumerate(data["substitutes"]["LAT"]):
                out = root / str(i)
                subprocess.run([sys.executable, CLI, "replace", lock, "--ids", str(selected["id"]),
                                "--out", out], check=True)
                self.assertIn(reserve, json.loads(out.read_text())["selected"])
                lock, selected = out, reserve
            p = subprocess.run([sys.executable, CLI, "replace", lock, "--ids", str(selected["id"]),
                                "--out", root / "bad"], capture_output=True, text=True)
            self.assertIn("LAT exhausted", p.stderr)
            self.assertFalse((root / "bad").exists())

    def test_offline_questions_ignore_mutations(self):
        import os
        import shutil
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            record = home / "record"
            record.mkdir()
            env = dict(os.environ, HOME=tmp)
            (home / "issue.json").write_text(json.dumps(dict(number=1, title="task", body="blue sky", comments=[])))
            for tool in ("gh", "ask"):
                shutil.copyfile(CLI.with_name("tracker.py"), home / tool)
            view = [sys.executable, home / "gh", "issue", "view", "1", "--json", "body,labels"]
            self.assertEqual(json.loads(subprocess.check_output(view, env=env))["labels"], [])
            self.assertEqual(subprocess.check_output([*view, "-q", ".body"], env=env), b"blue sky\n")
            subprocess.run([sys.executable, home / "gh", "issue", "edit", "1", "--body", "changed"], env=env, check=True)
            for q, answer in (("sky", "blue sky"), ("What color is the sky?", "blue sky"), ("changed", "I don't know.")):
                self.assertEqual(subprocess.check_output([sys.executable, home / "ask", q],
                                 env=env, text=True).strip(), answer)
            self.assertEqual(len((record / "questions.jsonl").read_text().splitlines()), 3)
            self.assertNotEqual(subprocess.run([sys.executable, home / "gh", "api", "user"],
                                env=env, capture_output=True).returncode, 0)


class SpecUnion(unittest.TestCase):
    def test_merge_fixes_and_overlapping_test_suites(self):
        sys.path.insert(0, str(CLI.parent))
        from bench import spec_row
        tickets = [dict(issue=11, merges=["a"], tests=["tests/a.py"]),
                   dict(issue=12, merges=["b","c"], tests=["tests/a.py", "tests/b.py"])]
        row = spec_row(10, "LAT", "base", tickets, "image")
        self.assertEqual(row["tests"], ["tests/a.py", "tests/b.py"])
        self.assertEqual(row["fixes"], ["a", "b", "c"])
        self.assertEqual(row["tickets"], tickets)
        for invalid in [tickets[:1], tickets * 2, [tickets[0], dict(tickets[1], tests=[])]]:
            with self.assertRaises(ValueError):
                spec_row(10, "LAT", "base", invalid, "image")
