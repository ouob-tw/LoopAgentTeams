"""Drive the CLI with disposable Git and Docker stand-ins. No candidate checkout."""
from hashlib import sha256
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
        self.env = dict(os.environ, HOME=tmp.name, REPO=str(DIR.parents[1]), PATH=f"{tmp.name}:{os.environ['PATH']}")
        (root / "LoopAgentTeams").mkdir()
        (root / "record").mkdir()
        (root / "attempt.json").write_text('{"id": 1, "status": 0}')
        (root / "record/delivery.patch").write_bytes(b"")
        with tarfile.open(root / "snapshot", "w") as archive:
            f = tarfile.TarInfo("tests/case.py")
            f.size = 4
            archive.addfile(f, io.BytesIO(b"old\n"))
            link = tarfile.TarInfo("tests/alias.py")
            link.type, link.linkname = tarfile.SYMTYPE, "case.py"
            archive.addfile(link)
        (root / "git").write_text("""#!/bin/sh
if test "$1 $2" = "-C $REPO"; then
    shift 2
    if test "$#" = 3 && test "$1" = rev-parse && test "$2" = --verify && test "$3" = 'fixture^{commit}'; then
        echo abc
    else
        test "$#" = 7 && test "$1" = archive && test "$2" = abc || exit 2
        shift 2
        for skill in lat hcom-spawn three-tier-testing lat-handover retro-log; do
            test "$1" = "skills/local/$skill" || exit 2
            shift
        done
        cat "$HOME/skills"
    fi
    exit
fi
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
    test "$1 $2 $3 $4 $5 $6" = "--memory=4g --cpus=2 --pids-limit=4096 --user=10001 -w /work"
    shift 6
    while test "$1" = -e; do shift 2; done
    test "$#" = 5 && test "$1 $2 $3 $4" = "-i fixture sh -c" || exit 2
    case "$5" in *inside.py*) cat >/dev/null; exit 4;; esac
    case "$5" in *pytest*--junitxml=/tmp/reports/pythonFalse.xml*tests/case.py*) ;; *) exit 2;; esac
    cat >/dev/null
    echo run >>"$HOME/commands"
    n=$(wc -l <"$HOME/commands")
    if test "$(sed -n "${n}p" "$HOME/plan")" = interrupt; then exit 137; fi
    if test "$(sed -n "${n}p" "$HOME/plan")" = missing; then exit 125; fi
    test "$(sed -n "${n}p" "$HOME/plan")" != fail;;
cp) test "$#" = 3
    if test "$2" = "$(cat "$HOME/name"):/home/runner/record"; then
        cp -r "$HOME/record" "$3/"
        test "$EXPORT" = ok
        exit
    fi
    test "$2" = "$(cat "$HOME/name"):/tmp/reports/."
    test -d "$3"
    n=$(wc -l <"$HOME/commands")
    mode=$(sed -n "${n}p" "$HOME/plan")
    node=''
    case "$mode" in
    skip) node='<skipped/>';;
    fail) node='<failure/>';;
    absent|missing) exit 1;;
    ok|interrupt) ;;
    *) exit 2;;
    esac
    echo "<testsuite><testcase name='test'>$node</testcase></testsuite>" >"$3/pythonFalse.xml";;
rm) test "$#" = 3
    test "$2 $3" = "-f $(cat "$HOME/name")"
    echo "$3" >>"$HOME/removed"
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
        return subprocess.check_output([sys.executable, DIR / script, *args], env=self.env, text=True, stderr=subprocess.PIPE).strip()

    def check_grade(self, plan, expected, attempts):
        (self.root / "commands").write_text("")
        (self.root / "plan").write_text(plan)
        result = self.cli("grade.py", self.root / "lock", "1", self.root)
        self.assertEqual(result, expected)
        commands = (self.root / "commands").read_text().splitlines()
        self.assertEqual(len(commands), attempts)
        self.assertEqual(self.row["items"], ["pythonFalse:::test"])

    def test_blind_is_supplementary_and_does_not_rerun_grading(self):
        self.check_grade("fail\nok", "incorrect", 2)
        self.cli("grade.py", self.root / "lock", "1", self.root, "--blind", "PASS")
        result = json.loads((self.root / "score.json").read_text())
        self.assertEqual((result["fixed_fraction"], result["all_pass"], result["blind"]), (0, False, "PASS"))
        self.assertEqual(len((self.root / "commands").read_text().splitlines()), 2)

    def test_blind_on_undelivered_attempt(self):
        (self.root / "attempt.json").write_text('{"id": 1, "status": 87}')
        path = self.root / "score.json"
        path.write_text(json.dumps(dict(case=1, issue_sha256=None, blind=None, fixed_fraction=0,
                                        test_diff_sha256=self.row["test_diff_sha256"])))
        self.cli("grade.py", self.root / "lock", "1", self.root, "--blind", "FAIL")
        result = json.loads(path.read_text())
        self.assertEqual((result["blind"], result["fixed_fraction"]), ("FAIL", 0))
        self.assertFalse((self.root / "grading").exists())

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

    def test_interrupt_overrides_apparently_passing_report(self):
        self.check_grade("interrupt\nok", "incorrect", 2)
        result = json.loads((self.root / "grading/0-delivery/result.json").read_text())
        self.assertEqual((result["status"], result["passed"]), (137, self.row["items"]))

    def test_prevalidation_rejects_skip_and_unappliable_fix(self):
        def validate(name):
            out = self.root / name
            self.cli("bench.py", "validate", out, "--candidates", self.root / "candidates", "--image", "fixture")
            result = json.loads((out / "001/result.json").read_text())
            self.assertFalse(result["valid"])
            return result["reason"]

        (self.root / "commands").write_text("")
        (self.root / "plan").write_text("fail\nskip\n")
        self.assertEqual(validate("skipped")[1]["skipped"], 1)
        with tarfile.open(self.root / "snapshot", "w"):
            pass
        self.assertIn("tests/case.py", validate("missing-target"))
        self.assertEqual((self.root / "commands").read_text().splitlines(), ["run", "run"])

    def test_failed_round_preserves_export_and_truncated_event_evidence(self):
        root = self.root
        with tarfile.open(root / "skills", "w") as archive:
            archive.addfile(tarfile.TarInfo("skills/local/lat/SKILL.md"))
        issue = root / "issue"
        issue.write_text(json.dumps(dict(number=1, title="t", body="b", comments=[], state="OPEN")))
        self.row["issue_sha256"] = sha256(issue.read_bytes()).hexdigest()
        (root / "lock").write_text(json.dumps(dict(selected=[self.row])))
        events = b'{"type":"usage","tokens":7,"model":"fixture"}\n{"type":"\xe4'
        (root / "record/events.jsonl").write_bytes(events)
        for export in ("failed", "ok"):
            out = root / export
            self.env["EXPORT"] = export
            with self.assertRaises(subprocess.CalledProcessError):
                self.cli("round.py", root / "lock", "1", out, "--version", "local", "--ref", "fixture",
                         "--issue", issue, "--controller", root / "plan", "--other", root / "commands")
            name = (root / "name").read_text().strip()
            self.assertEqual(json.loads((out / "recovery.json").read_text()),
                             {"container": name, "source": "/home/runner/record"})
            self.assertEqual((out / "record/events.jsonl").read_bytes(), events)
            self.assertEqual(name in (root / "removed").read_text().splitlines(), export == "ok")
        summary = json.loads((out / "round.json").read_text())
        self.assertEqual((summary["status"], summary["tokens"]), (4, 7))
        self.assertIn("truncated events", summary["missing"])
