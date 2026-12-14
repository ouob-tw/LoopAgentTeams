"""Drive the CLI with disposable Git and Docker stand-ins. No candidate checkout."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

DIR = Path(__file__).resolve().parents[1]


class Grader(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        self.env = dict(os.environ, HOME=tmp.name, PATH=f"{tmp.name}:{os.environ['PATH']}")
        (root / "LoopAgentTeams").mkdir()
        (root / "record").mkdir()
        (root / "attempt.json").write_text('{"id": 1, "status": 0}')
        (root / "record/delivery.patch").write_bytes(b"")
        with tarfile.open(root / "snapshot", "w") as archive:
            f = tarfile.TarInfo("tests/case.py")
            f.size = 4
            archive.addfile(f, io.BytesIO(b"old\n"))
        (root / "git").write_text("""#!/bin/sh
case "$3" in
archive) cat "$HOME/snapshot";;
show) printf '%s\\n' '--- a/tests/case.py' '+++ b/tests/case.py' '@@ -1 +1 @@' '-old' '+new';;
*) exec /usr/bin/git "$@";;
esac
""")
        (root / "docker").write_text("""#!/bin/sh
case "$1" in
run) cat >/dev/null;
    printf "%s " "$@" | tr "\\n" " " >>"$HOME/commands"
    echo >>"$HOME/commands"
    n=$(wc -l <"$HOME/commands")
    test "$(sed -n "${n}p" "$HOME/plan")" != fail;;
cp) n=$(wc -l <"$HOME/commands")
    mode=$(sed -n "${n}p" "$HOME/plan")
    case "$mode" in
    skip) node='<skipped/>';;
    fail) node='<failure/>';;
    absent) exit 1;;
    esac
    echo "<testsuite><testcase name='test'>$node</testcase></testsuite>" >"$3/bun.xml";;
esac
""")
        for name in ("docker", "git"):
            (root / name).chmod(0o755)
        (root / "candidates").write_text("| 1 | LAT | #1 | title | bug | area | small | abc | def | 1 | y | tests/case.py | notes |")
        (root / "plan").write_text("fail\nok\n")
        self.cli("bench.py", "validate", root / "results", "--candidates", root / "candidates", "--image", "fixture")
        self.row = json.loads((root / "results/001/result.json").read_text())
        self.assertTrue(self.row["valid"], self.row)
        (root / "lock").write_text(json.dumps(dict(selected=[self.row])))

    def cli(self, script, *args):
        return subprocess.check_output([sys.executable, DIR / script, *args], env=self.env, text=True).strip()

    def check_grade(self, plan, expected, attempts):
        (self.root / "commands").write_text("")
        (self.root / "plan").write_text(plan)
        result = self.cli("grade.py", self.root / "lock", "1", self.root)
        self.assertEqual(result, expected)
        commands = (self.root / "commands").read_text().splitlines()
        self.assertEqual(len(commands), attempts)
        self.assertTrue(all("--network=none" in c and "fixture" in c for c in commands))

    def test_skip_is_delivery_failure_if_control_passes(self):
        self.check_grade("skip\nok", "incorrect", 2)

    def test_missing_report_is_not_success(self):
        self.check_grade("absent\nok", "incorrect", 2)

    def test_recovered_grader(self):
        self.check_grade("fail\nfail\nok", "correct", 3)

    def test_exhausted_grader(self):
        self.check_grade("fail\n" * 6, "invalid", 6)
