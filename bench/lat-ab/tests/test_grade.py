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
case "$1" in
-C) test "$2" = "$HOME/LoopAgentTeams" || exit 2;;
apply) test "$2 $3" = "--whitespace=nowarn -" || exit 2
       exec /usr/bin/git "$@";;
*) exit 2;;
esac
request="$3 $4 $5 $6 $7 $8"
case "$3" in
archive) shift 6;;
show) shift 8;;
*) exit 2;;
esac
test "$#" = 8 || exit 2
for glob in .env '.env.*' '*.env' '.keys/**' '.lat/**' '*.pem' '*.key' .npmrc; do
    test "$1" = ":(exclude,glob)**/$glob" || exit 2
    shift
done
case "$request" in
"archive abc -- . "*) cat "$HOME/snapshot";;
"show --format= --binary def -- .") printf '%s\\n' '--- a/tests/case.py' '+++ b/tests/case.py' '@@ -1 +1 @@' '-old' '+new';;
*) exit 2;;
esac
""")
        (root / "docker").write_text("""#!/bin/sh
set -eu
case "$1" in
run) test "$2" = --name
    echo "$3" >"$HOME/name"
    shift 3
    test "$1 $2 $3" = "--network=none --cap-drop=ALL --security-opt=no-new-privileges"
    shift 3
    test "$1 $2 $3 $4 $5 $6" = "--memory=4g --cpus=2 --pids-limit=512 --user=10001 -w /work"
    shift 6
    while test "$1" = -e; do shift 2; done
    test "$#" = 5 && test "$1 $2 $3 $4" = "-i fixture sh -c" || exit 2
    case "$5" in *pytest*--junitxml=/tmp/reports/pythonFalse.xml*tests/case.py*) ;; *) exit 2;; esac
    cat >/dev/null
    echo run >>"$HOME/commands"
    n=$(wc -l <"$HOME/commands")
    if test "$(sed -n "${n}p" "$HOME/plan")" = missing; then exit 125; fi
    test "$(sed -n "${n}p" "$HOME/plan")" != fail;;
cp) test "$#" = 3
    test "$2" = "$(cat "$HOME/name"):/tmp/reports/."
    test -d "$3"
    n=$(wc -l <"$HOME/commands")
    mode=$(sed -n "${n}p" "$HOME/plan")
    node=''
    case "$mode" in
    skip) node='<skipped/>';;
    fail) node='<failure/>';;
    absent|missing) exit 1;;
    ok) ;;
    *) exit 2;;
    esac
    echo "<testsuite><testcase name='test'>$node</testcase></testsuite>" >"$3/pythonFalse.xml";;
rm) test "$2 $3" = "-f $(cat "$HOME/name")"
    n=$(wc -l <"$HOME/commands")
    if test "$(sed -n "${n}p" "$HOME/plan")" = missing; then echo "No such container" >&2; exit 1; fi;;
*) exit 2;;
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
        self.assertEqual(self.row["items"], ["pythonFalse:::test"])

    def test_skip_is_delivery_failure_if_control_passes(self):
        self.check_grade("skip\nok", "incorrect", 2)

    def test_missing_report_is_not_success(self):
        self.check_grade("absent\nok", "incorrect", 2)

    def test_recovered_grader(self):
        self.check_grade("fail\nfail\nok", "correct", 3)

    def test_exhausted_grader(self):
        self.check_grade("fail\n" * 6, "invalid", 6)

    def test_missing_container_retries_only_grading(self):
        self.check_grade("missing\nmissing\nok", "correct", 3)
