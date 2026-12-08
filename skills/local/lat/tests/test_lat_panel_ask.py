"""question ask and question record-chat; only disposable local files, Herdr is stubbed."""
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import importlib.util
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / "herdr-panel/lat_panel.py"
SESSION = "11111111-1111-4111-8111-111111111111"

SECTION = (
    "## 要合併到 dev 嗎？\n\n驗收都過了。\n\n"
    "- A. 合併，不推送（建議）\n  本機與 dev 一致。\n- B. 先不合併\n\n➡️ A：先讓本機一致。\n"
)
def load_module():
    spec = importlib.util.spec_from_file_location("lat_panel_ask", MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# needs-human records say what they need and what waits on them.
HUMAN = ("--advisor", "needs-human", "--authority-gap", "合併要真人核准", "--blocked-work", "交付")
HELP_SECTION = "## 請登入看板\n\n要先登入才能驗收。\n\n- A. 已完成\n- B. 做不到\n"


class AskTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.questions = self.root / ".lat/questions/orch.md"
        self.questions.parent.mkdir(parents=True)
        self.decisions = self.root / ".lat/decisions"
        self.decisions.mkdir()
        binary = self.root / "bin"
        binary.mkdir()
        herdr = binary / "herdr"
        herdr.write_text(
            "#!/bin/sh\n"
            'test "$*" = "plugin list --plugin lat.panel --json" || exit 91\n'
            "printf '%s\\n' '{\"plugins\":[{\"plugin_id\":\"lat.panel\",\"enabled\":true}]}'\n"
        )
        herdr.chmod(0o755)
        self.env = dict(os.environ, PATH=f"{binary}:{os.environ['PATH']}",
                        HERDR_WORKSPACE_ID="herdr-workspace",
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / "plugin-config"),
                        HERDR_PLUGIN_STATE_DIR=str(self.root / "plugin-state"),
                        CODEX_THREAD_ID=SESSION, CLAUDE_CODE_SESSION_ID="",
                        # Demo links are checked against published pages: never the host's.
                        DEMO_CONFIG=str(self.root / "demo.json"),
                        DEMO_DATA=str(self.root / "demo-data"),
                        XDG_CONFIG_HOME=str(self.root / "xdg"))
        for name in ("DEMO_HOST", "DEMO_PORT", "DEMO_BOARD", "LAT_BOARD_URL",
                     "LAT_BOARD_DEMO_URL"):
            self.env.pop(name, None)

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, str(MODULE), *map(str, args)],
            text=True, capture_output=True, env=self.env, cwd=self.root,
        )

    def section(self, text, name="section.md"):
        path = self.root / name
        path.write_text(text)
        return path

    def ask(self, text=SECTION, *extra, question_id="Q1"):
        return self.cli("question", "ask", "--questions", self.questions,
                        "--decisions", self.decisions, "--id", question_id,
                        "--file", self.section(text), *extra)

    def record(self, question_id="Q1"):
        return self.decisions / f"{question_id}.md"

    def check_pending(self):
        return self.cli("question", "check-pending", "--questions", self.questions,
                        "--decisions", self.decisions, "--session-id", SESSION)


class AskTests(AskTestCase):
    def test_one_command_writes_the_record_and_question_then_checks_for_gaps(self):
        result = self.ask(SECTION, "--advisor", "exempt requirement-discussion")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout, "Q1 r1\n")
        self.assertEqual(self.record().read_text(), (
            "# Q1 要合併到 dev 嗎？\n\n"
            "- status: pending\n"
            "- advisor: exempt requirement-discussion\n"
            f"- session: {SESSION}\n"
            "- version: r1\n"
            "- question: 要合併到 dev 嗎？\n"
            "- options: A 合併，不推送（建議） / B 先不合併\n"
            "- authority gap: 需使用者決定\n"
            "- blocked work: 未指定\n"
        ))
        self.assertIn("## 要合併到 dev 嗎？\nQ1 · r1 · 待答", self.questions.read_text())
        self.assertEqual(self.check_pending().returncode, 0)

    def test_given_fields_replace_the_defaults(self):
        result = self.ask(SECTION, "--advisor", "needs-human", "--session-id", "other-session",
                          "--question", "要不要合併", "--authority-gap", "合併要真人核准",
                          "--blocked-work", "交付")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        for line in ("- session: other-session\n", "- question: 要不要合併\n",
                     "- authority gap: 合併要真人核准\n", "- blocked work: 交付\n"):
            self.assertIn(line, text)

    def test_revision_follows_the_panel_and_unchanged_content_keeps_it(self):
        self.ask(SECTION, *HUMAN)
        unchanged = self.record().read_text()

        again = self.ask(SECTION)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertEqual(again.stdout.splitlines()[0], "Q1 r1")
        self.assertEqual(self.record().read_text(), unchanged)

        revised = self.ask(SECTION.replace("驗收都過了。", "驗收都過了，QA 也簽了。"))
        self.assertEqual(revised.returncode, 0, revised.stdout + revised.stderr)
        self.assertEqual(revised.stdout.splitlines()[0], "Q1 r2")
        self.assertIn("- version: r2\n", self.record().read_text())
        self.assertNotIn("- version: r1", self.record().read_text())
        self.assertIn("Q1 · r2 · 待答", self.questions.read_text())

    def test_revising_an_answered_record_reopens_it_and_keeps_the_old_answer(self):
        self.ask(SECTION, *HUMAN)
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: answered") + "\n## 答覆（r1，聊天）\n\n- 答覆：好\n")

        result = self.ask(SECTION.replace("驗收都過了。", "驗收過了，但要先推送嗎？"))

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertIn("- status: pending\n", text)
        self.assertIn("- version: r2\n", text)
        self.assertIn("- 答覆：好\n", text)

    def test_reasking_after_the_question_was_archived_continues_the_record_version(self):
        self.ask(SECTION, *HUMAN)
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: answered"))
        cleanup = self.cli("question", "cleanup", "--questions", self.questions,
                           "--decisions", self.decisions)
        self.assertIn({"id": "Q1", "reason": "decision-not-pending"},
                      json.loads(cleanup.stdout)["archived"])

        result = self.ask(SECTION)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "Q1 r2")
        self.assertIn("- status: pending\n", self.record().read_text())
        self.assertIn("- version: r2\n", self.record().read_text())
        self.assertIn("Q1 · r2 · 待答", self.questions.read_text())

    def test_a_new_record_follows_a_question_already_in_the_panel(self):
        self.ask(SECTION, *HUMAN)
        self.ask(SECTION.replace("驗收都過了。", "改了一次。"))
        self.record().unlink()

        result = self.ask(SECTION.replace("驗收都過了。", "又改了一次。"), *HUMAN)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "Q1 r3")
        self.assertIn("- version: r3\n", self.record().read_text())
        self.assertNotIn("- version: r1", self.record().read_text())

    def test_unchanged_question_on_a_closed_record_is_refused_without_changes(self):
        self.ask(SECTION, *HUMAN)
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: approved"))
        record, questions = self.record().read_text(), self.questions.read_text()

        result = self.ask(SECTION)

        self.assertEqual(result.returncode, 1)
        self.assertIn("approved", result.stderr)
        self.assertEqual((self.record().read_text(), self.questions.read_text()),
                         (record, questions))

    def test_a_new_record_needs_a_valid_advisor_line(self):
        for extra, reason in (((), "--advisor"), (("--advisor", "maybe"), "未知參謀結論")):
            with self.subTest(extra=extra):
                result = self.ask(SECTION, *extra)
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)
                self.assertFalse(self.record().exists())
                self.assertFalse(self.questions.exists())

    def test_an_action_record_naming_no_branch_is_refused_and_nothing_changes(self):
        for action in ("merge", "push"):
            with self.subTest(action=action):
                self.ask(SECTION, *HUMAN, question_id=f"A-{action}")
                record = self.record(f"A-{action}")
                record.write_text(record.read_text() + f"- action: {action}\n")
                before = record.read_text()
                panel = self.questions.read_text()

                result = self.ask(SECTION.replace("驗收", "改過"), question_id=f"A-{action}")

                self.assertEqual(result.returncode, 1)
                self.assertIn(f"- action: {action} <branch> [commit]", result.stderr)
                self.assertIn(f"- action: {action} dev", result.stderr)
                self.assertEqual(record.read_text(), before)
                self.assertEqual(self.questions.read_text(), panel)

    def test_an_action_record_with_a_branch_is_not_refused_for_the_branch(self):
        self.ask(SECTION, *HUMAN, question_id="A-ok")
        record = self.record("A-ok")
        record.write_text(record.read_text() + "- action: push dev\n")

        result = self.ask(SECTION.replace("驗收", "改過"), question_id="A-ok")

        self.assertNotIn("names no branch", result.stderr)

    def test_record_fields_are_refused_for_an_existing_record(self):
        self.ask(SECTION, *HUMAN)
        before = self.record().read_text()

        result = self.ask(SECTION, "--blocked-work", "交付")

        self.assertEqual(result.returncode, 1)
        self.assertIn("--blocked-work", result.stderr)
        self.assertEqual(self.record().read_text(), before)

    def test_a_failed_panel_write_leaves_no_new_record(self):
        # The section parses, so the record is written; the broken panel copy fails the upsert.
        self.questions.write_text("## 要合併到 dev 嗎？\nQ1 · r1 · 待答\n\n沒有作答區\n")

        result = self.ask(SECTION, *HUMAN)

        self.assertEqual(result.returncode, 1)
        self.assertIn("missing answer or submit marker", result.stderr)
        self.assertFalse(self.record().exists())

    def test_rerun_finishes_a_reopen_whose_record_sync_failed(self):
        self.ask(SECTION, *HUMAN)
        self.ask(SECTION.replace("驗收都過了。", "改過一次。"))
        # As if the panel was written at r2 but the record stayed approved at r1.
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: approved").replace("- version: r2", "- version: r1"))

        result = self.ask(SECTION.replace("驗收都過了。", "改過一次。"))

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("- status: pending\n", self.record().read_text())
        self.assertIn("- version: r2\n", self.record().read_text())

    def test_gaps_found_after_writing_fail_the_command(self):
        self.record("OTHER").write_text("# OTHER\n\n- status: pending\n- advisor: needs-human\n")

        result = self.ask(SECTION, *HUMAN)

        self.assertEqual(result.returncode, 1)
        self.assertIn("遺漏待答題目：\n- OTHER", result.stdout)
        self.assertTrue(self.record().exists())


NEW_SECTION = (
    "## 改問要不要推送？\n\n背景變了。\n\n- A. 推送\n- B. 暫緩（建議）\n\n➡️ B：先等。\n"
)
FREE_SECTION = "## 請描述狀況\n\n請自由回答。\n"


class AskRevisionSyncTests(AskTestCase):
    def test_revision_replaces_heading_question_and_options(self):
        self.ask(SECTION, *HUMAN)
        result = self.ask(NEW_SECTION)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertIn("# Q1 改問要不要推送？\n", text)
        self.assertIn("- question: 改問要不要推送？\n", text)
        self.assertIn("- options: A 推送 / B 暫緩（建議）\n", text)
        self.assertIn("- version: r2\n", text)
        header, prior = text.split("\n## 舊版 r1（由 r2 取代）\n", 1)
        for old in ("要合併到 dev 嗎？", "A 合併", "r1"):
            self.assertNotIn(old, header)
        # The replaced question stays readable below the header, not as record fields.
        self.assertEqual(prior, "\n- 標題：要合併到 dev 嗎？\n- 原題：要合併到 dev 嗎？\n"
                                "- 原選項：A 合併，不推送（建議） / B 先不合併\n")
        self.assertEqual(text.count("# Q1"), 1)

    def test_answered_record_reopened_gets_the_new_question(self):
        self.ask(SECTION, *HUMAN)
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: answered"))
        result = self.ask(NEW_SECTION)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertIn("# Q1 改問要不要推送？\n", text)
        self.assertIn("- options: A 推送 / B 暫緩（建議）\n", text)
        self.assertIn("- status: pending\n- ", text)
        self.assertIn("- version: r2\n", text)

    def test_question_flag_on_a_revision_sets_the_question_line(self):
        self.ask(SECTION, *HUMAN)
        result = self.ask(NEW_SECTION, "--question", "改問的說明文字")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertIn("- question: 改問的說明文字\n", text)
        self.assertIn("# Q1 改問要不要推送？\n", text)

    def test_other_record_fields_are_still_refused_on_an_existing_record(self):
        self.ask(SECTION, *HUMAN)
        before = self.record().read_text()
        result = self.ask(NEW_SECTION, "--blocked-work", "別的")
        self.assertEqual(result.returncode, 1)
        self.assertIn("--blocked-work only apply to a new record", result.stderr)
        self.assertEqual(self.record().read_text(), before)

    def test_free_text_revision_writes_the_free_answer_options(self):
        self.ask(SECTION, *HUMAN)
        result = self.ask(FREE_SECTION)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertIn("- options: 自由作答\n", text)
        self.assertIn("# Q1 請描述狀況\n", text)

    def test_earlier_answer_bytes_stay_and_unchanged_rerun_changes_nothing(self):
        self.ask(SECTION, *HUMAN)
        answer = "\n## 答覆（r1，聊天）\n\n- 答覆：好\n\n- question: 答覆裡的原文不動\n"
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: answered") + answer)
        self.assertEqual(self.ask(NEW_SECTION).returncode, 0)
        revised = self.record().read_text()
        self.assertTrue(revised.endswith(answer), revised)
        again = self.ask(NEW_SECTION)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.record().read_text(), revised)

    def test_unchanged_question_with_question_flag_changes_nothing(self):
        self.ask(SECTION, *HUMAN)
        before = self.record().read_text()
        self.assertEqual(self.ask(SECTION, "--question", "新的文字").returncode, 0)
        self.assertEqual(self.record().read_text(), before)

    def test_a_missing_header_line_is_added_not_taken_from_an_answer(self):
        self.ask(SECTION, *HUMAN)
        answer = "\n## 答覆（r1，聊天）\n\n- question: 答覆裡的原文\n- options: 答覆裡的選項\n"
        lines = [line for line in self.record().read_text().splitlines(keepends=True)
                 if not line.startswith(("- question:", "- options:"))]
        self.record().write_text("".join(lines) + answer)
        self.assertEqual(self.ask(NEW_SECTION).returncode, 0)
        text = self.record().read_text()
        self.assertTrue(text.endswith(answer), text)
        self.assertIn("- version: r2\n- question: 改問要不要推送？\n", text)

    def test_missing_lines_are_added_instead_of_failing(self):
        self.ask(SECTION, *HUMAN)
        lines = [line for line in self.record().read_text().splitlines(keepends=True)
                 if not line.startswith(("# ", "- question:", "- options:"))]
        self.record().write_text("".join(lines))
        result = self.ask(NEW_SECTION)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.record().read_text()
        self.assertTrue(text.startswith("# Q1 改問要不要推送？\n\n"), text)
        self.assertIn("- version: r2\n- question: 改問要不要推送？\n"
                      "- options: A 推送 / B 暫緩（建議）\n", text)

class AskHelpTests(AskTestCase):
    def test_help_question_writes_the_kind_line(self):
        result = self.ask(HELP_SECTION, *HUMAN, "--help-question",
                          "--tried", "看過畫面")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("- status: pending\n- advisor: needs-human\n- kind: help\n",
                      self.record().read_text())
        self.assertIn("- options: A 已完成 / B 做不到\n", self.record().read_text())

    def test_user_account_exemption_is_only_for_help_questions(self):
        refused = self.ask(SECTION, "--advisor", "exempt user-account")
        self.assertEqual(refused.returncode, 1)
        self.assertIn("只能用在求助紀錄", refused.stderr)
        self.assertFalse(self.record().exists())

        accepted = self.ask(HELP_SECTION, "--advisor", "exempt user-account", "--help-question",
                            "--tried", "只在使用者手機上")
        self.assertEqual(accepted.returncode, 0, accepted.stdout + accepted.stderr)
        self.assertIn("- advisor: exempt user-account\n- kind: help\n", self.record().read_text())

    def test_help_question_without_a_done_option_is_refused(self):
        result = self.ask(SECTION, *HUMAN, "--help-question")

        self.assertEqual(result.returncode, 1)
        self.assertIn("已完成", result.stderr)
        self.assertFalse(self.record().exists())
        self.assertFalse(self.questions.exists())

    def test_marking_an_existing_record_as_help_checks_the_options_first(self):
        self.ask(SECTION, *HUMAN)
        before = self.record().read_text()

        refused = self.ask(SECTION, "--help-question")
        self.assertEqual(refused.returncode, 1)
        self.assertEqual(self.record().read_text(), before)

        self.record().write_text(self.record().read_text().replace(
            "- advisor: needs-human\n", "- advisor: needs-human\n- kind: decide\n- tried: 看過畫面\n"))
        result = self.ask(HELP_SECTION, "--help-question")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("- kind: decide", self.record().read_text())
        self.assertIn("- status: pending\n- advisor: needs-human\n- kind: help\n",
                      self.record().read_text())
        self.assertIn("- version: r2\n", self.record().read_text())


class AskTriedTests(AskTestCase):
    """A help question says what was already tried; other questions never need the line."""

    TRIED = "ssh 到主機查過 log，沒有這筆紀錄"

    def assert_refused(self, result):
        self.assertEqual(result.returncode, 1)
        self.assertIn("- tried:", result.stderr)

    def test_new_help_question_without_tried_is_refused_and_writes_nothing(self):
        for given in ((), ("--tried", ""), ("--tried", "  \t ")):
            with self.subTest(given=given):
                self.assert_refused(self.ask(HELP_SECTION, *HUMAN,
                                             "--help-question", *given))
                self.assertFalse(self.record().exists())
                self.assertFalse(self.questions.exists())

    def test_tried_is_written_below_the_kind_line_on_one_line(self):
        result = self.ask(HELP_SECTION, *HUMAN, "--help-question",
                          "--tried", f" {self.TRIED}\n- status: approved ")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(f"- kind: help\n- tried: {self.TRIED} - status: approved\n",
                      self.record().read_text())

    def test_user_account_still_needs_the_line_and_it_can_hold_a_reason(self):
        self.assert_refused(self.ask(HELP_SECTION, "--advisor", "exempt user-account",
                                     "--help-question"))
        result = self.ask(HELP_SECTION, "--advisor", "exempt user-account", "--help-question",
                          "--tried", "2FA 核准只在使用者手機上")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("- tried: 2FA 核准只在使用者手機上\n", self.record().read_text())

    def test_other_questions_do_not_need_it_and_cannot_take_it(self):
        refused = self.ask(SECTION, *HUMAN, "--tried", self.TRIED)
        self.assertEqual(refused.returncode, 1)
        self.assertIn("--tried only applies", refused.stderr)
        self.assertFalse(self.record().exists())

        accepted = self.ask(SECTION, *HUMAN)
        self.assertEqual(accepted.returncode, 0, accepted.stdout + accepted.stderr)
        self.assertNotIn("- tried:", self.record().read_text())

    def test_asking_an_existing_help_record_again_checks_its_line(self):
        self.record().write_text("- status: pending\n- advisor: needs-human\n- kind: help\n"
                                 "- tried:   \n- version: r1\n")
        before = self.record().read_text()

        self.assert_refused(self.ask(HELP_SECTION))
        self.assertEqual(self.record().read_text(), before)
        self.assertFalse(self.questions.exists())

        self.record().write_text(before.replace("- tried:   ", f"- tried: {self.TRIED}"))
        result = self.ask(HELP_SECTION)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_marking_an_existing_record_as_help_checks_its_line(self):
        self.ask(SECTION, *HUMAN)
        before = self.record().read_text()

        self.assert_refused(self.ask(HELP_SECTION, "--help-question"))
        self.assertEqual(self.record().read_text(), before)

        self.record().write_text(before.replace(
            "- advisor: needs-human\n", f"- advisor: needs-human\n- tried: {self.TRIED}\n"))
        result = self.ask(HELP_SECTION, "--help-question")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("- kind: help\n", self.record().read_text())

    def test_tried_only_applies_to_a_new_record(self):
        self.ask(SECTION, *HUMAN)
        result = self.ask(SECTION, "--tried", self.TRIED)
        self.assertEqual(result.returncode, 1)
        self.assertIn("--tried", result.stderr)


class AskShortFormTests(AskTestCase):
    """The short command: paths from the session record, the section from standard input."""

    def setUp(self):
        super().setUp()
        (self.root / ".git").mkdir()
        sessions = self.root / ".lat/sessions"
        sessions.mkdir()
        (sessions / f"{SESSION}.json").write_text(json.dumps({
            "session_id": SESSION, "workspace": str(self.root), "hcom_name": "orch",
            "decisions_path": str(self.decisions)}))

    def short_ask(self, *extra, text=SECTION):
        return subprocess.run(
            [sys.executable, str(MODULE), "question", "ask", "--id", "Q1", *extra],
            input=text, text=True, capture_output=True, env=self.env, cwd=self.root)

    def test_paths_come_from_the_session_record_and_the_section_from_stdin(self):
        result = self.short_ask("--advisor", "exempt requirement-discussion")

        self.assertEqual((result.returncode, result.stdout), (0, "Q1 r1\n"), result.stderr)
        self.assertIn("- question: 要合併到 dev 嗎？\n", self.record().read_text())
        self.assertIn("Q1 · r1 · 待答", self.questions.read_text())

    def test_given_paths_win_over_the_session_record(self):
        other = self.root / "other-decisions"
        other.mkdir()
        result = self.short_ask("--advisor", "exempt requirement-discussion",
                                "--decisions", other)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((other / "Q1.md").exists())
        self.assertFalse(self.record().exists())

    def test_no_session_record_is_refused_and_writes_nothing(self):
        (self.root / f".lat/sessions/{SESSION}.json").unlink()
        result = self.short_ask("--advisor", "exempt requirement-discussion")

        self.assertEqual(result.returncode, 1)
        self.assertIn("give them explicitly", result.stderr)
        self.assertFalse(self.record().exists())
        self.assertFalse(self.questions.exists())

    def test_needs_human_still_needs_the_gap_and_the_blocked_work(self):
        for given in ((), ("--authority-gap", "要真人核准"), ("--blocked-work", "交付"),
                      ("--authority-gap", " ", "--blocked-work", "交付")):
            with self.subTest(given=given):
                result = self.short_ask("--advisor", "needs-human", *given)
                self.assertEqual(result.returncode, 1)
                self.assertIn("--authority-gap and --blocked-work", result.stderr)
                self.assertFalse(self.record().exists())
                self.assertFalse(self.questions.exists())


class UpsertRecordTests(AskTestCase):
    def upsert(self, text=SECTION, questions=None):
        return self.cli("question", "upsert", "--questions", questions or self.questions,
                        "--decisions", self.decisions, "--id", "Q1",
                        "--file", self.section(text, "upsert.md"))

    def test_a_record_not_pending_is_refused_and_the_printed_ask_reopens_it(self):
        self.ask(SECTION, *HUMAN)
        self.record().write_text(self.record().read_text().replace(
            "- status: pending", "- status: answered"))
        record, questions = self.record().read_text(), self.questions.read_text()

        result = self.upsert(SECTION.replace("驗收都過了。", "要先推送嗎？"))

        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual((self.record().read_text(), self.questions.read_text()),
                         (record, questions))
        command = shlex.split(result.stderr.strip().splitlines()[-1])
        self.assertEqual(command[:4], ["uv", "run", "--no-project", "python"])
        asked = subprocess.run([sys.executable, *command[4:]], text=True,
                               capture_output=True, env=self.env, cwd=self.root)
        self.assertEqual(asked.returncode, 0, asked.stdout + asked.stderr)
        self.assertIn("- status: pending\n", self.record().read_text())
        self.assertIn("- version: r2\n", self.record().read_text())

    def test_a_bad_exempt_basis_line_is_refused_with_the_message_ask_gives(self):
        self.ask(SECTION, *HUMAN)
        text = self.record().read_text().replace(
            "- advisor: needs-human", "- advisor: exempt must-ask")
        changed = SECTION.replace("驗收都過了。", "改了。")
        for basis in ("", "- exempt basis: x\n", "- exempt-basis: nonsense\n"):
            with self.subTest(basis=basis):
                self.record().write_text(text + basis)
                questions = self.questions.read_text()

                result = self.upsert(changed)

                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("exempt must-ask: ", result.stderr)
                self.assertEqual(result.stderr, self.ask(changed).stderr)
                self.assertEqual((self.record().read_text(), self.questions.read_text()),
                                 (text + basis, questions))

    def test_a_new_controller_can_upsert_a_predecessors_pending_question(self):
        self.ask(SECTION, *HUMAN)
        revised = SECTION.replace("驗收都過了。", "第二版。")
        self.ask(revised)
        previous = self.questions.read_text()
        successor = self.questions.with_name("successor.md")

        result = self.upsert(revised, successor)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "Q1 r1")
        self.assertIn("Q1 · r1 · 待答", successor.read_text())
        self.assertIn("- status: pending\n", self.record().read_text())
        self.assertIn("- version: r1\n", self.record().read_text())
        self.assertEqual(self.questions.read_text(), previous)


class AskAutoIdTests(AskTestCase):
    def auto_ask(self, *extra, questions=None, session=SESSION):
        return subprocess.Popen(
            [sys.executable, str(MODULE), "question", "ask",
             "--questions", str(questions or self.questions), "--decisions", str(self.decisions),
             "--file", str(self.section(SECTION)), *HUMAN, "--session-id", session, *extra],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, cwd=self.root)

    def finish(self, process):
        out, error = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 0, out + error)
        return out

    def test_without_an_id_the_next_number_is_used_for_record_and_question(self):
        for name in ("D2.md", "D10.md", "D11-notes.md", "LAT-99.md"):
            (self.decisions / name).write_text("- status: answered\n")

        self.assertEqual(self.finish(self.auto_ask()), "D11 r1\n")

        self.assertTrue(self.record("D11").read_text().startswith("# D11 要合併到 dev 嗎？\n"))
        self.assertIn("D11 · r1 · 待答", self.questions.read_text())

    def test_two_processes_asking_at_once_get_different_ids(self):
        # Both wait on the numbering lock, so they race for it only once both are running.
        with (self.decisions / ".ask-id.lock").open("a") as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            processes = [self.auto_ask(questions=self.questions.with_name(f"{name}.md"),
                                       session=name) for name in ("first", "second")]
            with self.assertRaises(subprocess.TimeoutExpired):
                processes[0].wait(timeout=2)
            self.assertIsNone(processes[1].poll())
            self.assertEqual(list(self.decisions.glob("*.md")), [])

        outputs = sorted(self.finish(process) for process in processes)

        self.assertEqual(outputs, ["D1 r1\n", "D2 r1\n"])
        self.assertEqual(sorted(path.name for path in self.decisions.glob("*.md")),
                         ["D1.md", "D2.md"])

    def test_a_refused_ask_without_an_id_leaves_no_record(self):
        result = self.cli("question", "ask", "--questions", self.questions,
                          "--decisions", self.decisions, "--file", self.section(SECTION))

        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("needs --advisor", result.stderr)
        self.assertEqual(list(self.decisions.glob("*.md")), [])


class ApproveTests(AskTestCase):
    def approve(self, scope="合併到 dev，不推送", question_id="Q1"):
        return self.cli("question", "approve", "--decisions", self.decisions,
                        "--id", question_id, "--scope", scope)

    def answer(self):
        self.assertEqual(self.ask(SECTION, *HUMAN).returncode, 0)
        result = self.cli("question", "record-chat", "--questions", self.questions,
                          "--decisions", self.decisions, "--id", "Q1",
                          "--text", "A", "--source", "session s-1 第 3 則")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_an_answered_record_gets_the_scope_and_turns_approved(self):
        self.answer()
        before = self.record().read_text()

        result = self.approve("合併到 dev\n- status: pending")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.record().read_text(), before.replace(
            "- status: answered", "- status: approved")
            + "- 核准：合併到 dev\n  - status: pending\n")

    def test_refusals_change_nothing(self):
        self.assertEqual(self.ask(SECTION, *HUMAN).returncode, 0)
        pending = self.record().read_text()
        self.assertIn("not answered", self.approve().stderr)
        self.assertEqual(self.record().read_text(), pending)

        self.answer_help()
        help_record = self.record("H1").read_text()
        self.assertIn("help record", self.approve(question_id="H1").stderr)
        self.assertEqual(self.record("H1").read_text(), help_record)

        for scope in ("", "  "):
            self.assertIn("--scope", self.approve(scope).stderr)
        self.assertIn("not found", self.approve(question_id="NONE").stderr)

        self.record().write_text(pending.replace("- status: pending", "- status: answered"))
        self.assertIn("no recorded answer", self.approve().stderr)
        self.assertIn("- status: answered", self.record().read_text())

        self.record().write_text(pending.replace("- status: pending", "- status: approved"))
        approved = self.record().read_text()
        self.assertIn("not answered", self.approve().stderr)
        self.assertEqual(self.record().read_text(), approved)

    def answer_help(self):
        self.assertEqual(self.ask(HELP_SECTION, *HUMAN, "--help-question", "--tried", "看過畫面",
                                  question_id="H1").returncode, 0)
        self.record("H1").write_text(self.record("H1").read_text().replace(
            "- status: pending", "- status: answered"))


class HelpTextTests(AskTestCase):
    def test_ask_and_upsert_help_show_how_to_write_the_done_option(self):
        for command in ("ask", "upsert"):
            with self.subTest(command):
                result = self.cli("question", command, "--help")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("- A. 已完成", result.stdout)


class RecordChatTests(AskTestCase):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.ask(SECTION, *HUMAN).returncode, 0)

    def record_chat(self, *extra, text="A，先不推送", source="session s-1 第 3 則"):
        return self.cli("question", "record-chat", "--questions", self.questions,
                        "--decisions", self.decisions, "--id", "Q1",
                        "--text", text, "--source", source, *extra)

    def board_status(self):
        result = self.cli("board", "questions", "--questions", self.questions)
        return json.loads(result.stdout)["questions"][0]["status"]

    def test_chat_answer_is_recorded_like_a_panel_answer(self):
        result = self.record_chat(text="A，先不推送\n- status: pending")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual((output["id"], output["revision"], output["status"]),
                         ("Q1", 1, "answered"))
        text = self.record().read_text()
        self.assertIn("- status: answered\n", text)
        self.assertRegex(text, (
            r"\n\n## 答覆（r1，聊天，[0-9T:+-]+）\n\n"
            r"- 題目：Q1 r1\n"
            r"- 答覆：A，先不推送\n  - status: pending\n"
            r"- 來源：聊天，session s-1 第 3 則，section_sha256 [0-9a-f]{64}\n"
            r"- 記錄：由 question record-chat 記錄；答覆的意思與核准範圍由主控判斷後補寫\n\Z"
        ))
        self.assertEqual(self.board_status(), "recorded")

    def test_recorded_chat_answer_can_be_approved_as_usual(self):
        self.assertEqual(self.record_chat().returncode, 0)
        self.record().write_text(self.record().read_text().replace(
            "- status: answered", "- status: approved") + "- 核准：合併到 dev，不推送\n")

        cleanup = self.cli("question", "cleanup", "--questions", self.questions,
                           "--decisions", self.decisions)

        self.assertEqual(cleanup.returncode, 0, cleanup.stderr)
        self.assertIn({"id": "Q1", "reason": "recorded"}, json.loads(cleanup.stdout)["archived"])
        self.assertEqual(self.check_pending().returncode, 0)

    def test_refusals_change_nothing(self):
        cases = (
            ("record not pending", lambda: self.record().write_text(
                self.record().read_text().replace("- status: pending", "- status: approved")),
             {}, "not pending"),
            ("record at another revision", lambda: self.record().write_text(
                self.record().read_text().replace("- version: r1", "- version: r2")),
             {}, "decision record is at r2"),
            ("blank text", lambda: None, {"text": "  "}, "--text"),
            ("blank source", lambda: None, {"source": " "}, "--source"),
        )
        for name, prepare, kwargs, reason in cases:
            with self.subTest(name):
                original = self.record().read_text()
                prepare()
                record, questions = self.record().read_text(), self.questions.read_text()
                result = self.record_chat(**kwargs)
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)
                self.assertEqual((self.record().read_text(), self.questions.read_text()),
                                 (record, questions))
                self.record().write_text(original)

    def test_a_failed_mark_undoes_both_files_so_a_retry_records(self):
        panel = load_module()
        original = panel.questions._append_journal
        record, questions = self.record().read_text(), self.questions.read_text()

        def refuse_mark(*args, **kwargs):
            if kwargs.get("kind") == "set-status":
                raise OSError("disk full")
            return original(*args, **kwargs)

        with patch.object(panel.questions, "_append_journal", refuse_mark):
            with self.assertRaises(OSError):
                panel.record_chat_answer(self.questions, self.decisions, "Q1", "A", "s-1")
        self.assertEqual((self.record().read_text(), self.questions.read_text()),
                         (record, questions))
        self.assertEqual(self.record_chat().returncode, 0)
        self.assertEqual(self.board_status(), "recorded")

    def test_already_recorded_question_is_refused(self):
        self.assertEqual(self.record_chat().returncode, 0)
        self.record().write_text(self.record().read_text().replace(
            "- status: answered", "- status: pending"))

        result = self.record_chat()

        self.assertEqual(result.returncode, 1)
        self.assertIn("already recorded", result.stderr)


class VisualLinkTest(AskTestCase):
    URL = "https://demo.example/board?variant=b"

    def upsert(self, *extra):
        return self.cli("question", "upsert", "--questions", self.questions,
                        "--decisions", self.decisions, "--id", "Q1",
                        "--file", self.section(SECTION), *extra)

    def board(self):
        result = self.cli("board", "questions", "--questions", self.questions)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)["questions"][0]

    def test_ask_writes_each_link_into_the_question(self):
        other = "http://demo.example/board?variant=c"
        result = self.ask(SECTION, "--advisor", "exempt requirement-discussion", "--session-id", SESSION,
                          "--visual", self.URL, "--visual", other)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"【示意】{self.URL}\n【示意】{other}\n", self.questions.read_text())
        question = self.board()
        self.assertEqual(question["visuals"], [self.URL, other])
        # The links are not part of what the question shows as text.
        self.assertEqual(question["recommendation"], "➡️ A：先讓本機一致。")
        self.assertEqual([option["label"] for option in question["options"]],
                         ["合併，不推送", "先不合併"])
        self.assertNotIn("示意", json.dumps(question, ensure_ascii=False).replace('"visuals"', ""))

    def test_upsert_writes_a_link_and_changing_it_is_a_new_revision(self):
        result = self.upsert("--visual", self.URL)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Q1 r1", result.stdout)
        self.assertEqual(self.board()["visuals"], [self.URL])
        self.assertIn("Q1 r1", self.upsert("--visual", self.URL).stdout)
        self.assertIn("Q1 r2", self.upsert("--visual", self.URL + "2").stdout)
        self.assertIn("Q1 r3", self.upsert().stdout)
        self.assertNotIn("visuals", self.board())

    def test_links_follow_a_details_block(self):
        details = SECTION + "\n【詳細資訊】\n來由。\n【詳細資訊結束】\n"
        self.assertEqual(self.ask(details, "--advisor", "exempt requirement-discussion", "--session-id", SESSION,
                                  "--visual", self.URL).returncode, 0)
        question = self.board()
        self.assertEqual(question["details"], "來由。")
        self.assertEqual(question["visuals"], [self.URL])
        self.assertEqual(question["recommendation"], "➡️ A：先讓本機一致。")

    def test_a_link_written_above_the_details_block_counts(self):
        section = SECTION + f"\n【示意】{self.URL}\n\n【詳細資訊】\n來由。\n【詳細資訊結束】\n"
        self.assertEqual(self.ask(section, "--advisor", "exempt requirement-discussion",
                                  "--session-id", SESSION).returncode, 0)
        question = self.board()
        self.assertEqual(question["visuals"], [self.URL])
        self.assertEqual(question["recommendation"], "➡️ A：先讓本機一致。")

    def test_a_bad_link_above_the_details_block_is_refused(self):
        section = SECTION + "\n【示意】javascript:alert(1)\n\n【詳細資訊】\n來由。\n【詳細資訊結束】\n"
        result = self.ask(section, "--advisor", "exempt requirement-discussion",
                          "--session-id", SESSION)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.questions.exists())

    def test_blank_lines_between_links_keep_them_links(self):
        section = SECTION + f"\n【示意】{self.URL}\n\n【示意】{self.URL}2\n"
        self.assertEqual(self.ask(section, "--advisor", "exempt requirement-discussion",
                                  "--session-id", SESSION).returncode, 0)
        question = self.board()
        self.assertEqual(question["visuals"], [self.URL, self.URL + "2"])
        self.assertEqual(question["recommendation"], "➡️ A：先讓本機一致。")

    def test_question_without_a_link_has_none(self):
        self.assertEqual(self.upsert().returncode, 0)
        self.assertNotIn("【示意】", self.questions.read_text())
        self.assertNotIn("visuals", self.board())

    def test_other_schemes_and_malformed_links_write_nothing(self):
        for bad in ("javascript:alert(1)", "ftp://demo.example/a", "file:///etc/passwd",
                    "demo.example/a", "https://", "https://a b/", "https://a/\n## 另一題",
                    "https://a/\x1b]8;;"):
            with self.subTest(bad):
                for result in (
                    self.upsert("--visual", bad),
                    self.ask(SECTION, "--advisor", "exempt requirement-discussion", "--session-id", SESSION,
                             "--visual", bad),
                ):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("http", result.stderr)
                self.assertFalse(self.questions.exists())
                self.assertFalse(self.record().exists())

    def test_a_section_file_cannot_carry_another_scheme(self):
        section = SECTION + "\n【示意】javascript:alert(1)\n"
        result = self.ask(section, "--advisor", "exempt requirement-discussion", "--session-id", SESSION)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("http", result.stderr)
        self.assertFalse(self.questions.exists())

    def test_a_hand_edited_link_of_another_scheme_is_not_offered(self):
        self.assertEqual(self.upsert("--visual", self.URL).returncode, 0)
        self.questions.write_text(self.questions.read_text().replace(self.URL, "javascript:alert(1)"))
        self.assertNotIn("visuals", self.board())

    def test_a_marker_inside_the_text_is_plain_text(self):
        section = SECTION.replace("驗收都過了。", "驗收都過了。\n\n【示意】先看這裡")
        self.assertEqual(self.ask(section, "--advisor", "exempt requirement-discussion",
                                  "--session-id", SESSION).returncode, 0)
        question = self.board()
        self.assertNotIn("visuals", question)
        self.assertIn("【示意】先看這裡", question["context"])

    def test_plain_text_lists_the_links_after_the_background(self):
        module = load_module()
        self.assertEqual(self.upsert("--visual", self.URL).returncode, 0)
        section = module.parse_questions(self.questions.read_text())[0]
        text = module.question_plain_text(section)
        self.assertNotIn("【示意】", text)
        self.assertLess(text.index("驗收都過了。"), text.index(f"看示意：{self.URL}"))
        self.assertLess(text.index(f"看示意：{self.URL}"), text.index("A. 合併"))

    def test_each_link_can_say_which_option_it_shows(self):
        other = self.URL + "2"
        third = self.URL + "3"
        result = self.upsert("--visual", f"A|新版|{self.URL}", "--visual", f"B|{other}",
                             "--visual", f"整體比較|{third}", "--visual", self.URL + "4")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"【示意】A|新版|{self.URL}\n【示意】B|{other}\n", self.questions.read_text())
        question = self.board()
        self.assertEqual(question["visuals"], [self.URL, other, third, self.URL + "4"])
        self.assertEqual(question["visual_labels"], ["A. 新版", "B", "整體比較", ""])
        self.assertEqual([option["label"] for option in question["options"]], ["合併，不推送", "先不合併"])
        section = load_module().parse_questions(self.questions.read_text())[0]
        text = load_module().question_plain_text(section)
        self.assertNotIn("|", text)
        for line in (f"看示意 A. 新版：{self.URL}", f"看示意 B：{other}", f"看示意 整體比較：{third}",
                     f"看示意：{self.URL}4"):
            self.assertIn(line, text.splitlines())

    def test_unlabeled_links_carry_no_labels(self):
        self.assertEqual(self.upsert("--visual", self.URL, "--visual", self.URL + "2").returncode, 0)
        question = self.board()
        self.assertEqual(question["visuals"], [self.URL, self.URL + "2"])
        self.assertNotIn("visual_labels", question)

    def test_a_bar_inside_the_link_stays_part_of_the_link(self):
        url = "https://demo.example/a?x=1|2"
        self.assertEqual(self.upsert("--visual", url, "--visual", f"新版|{url}",
                                     "--visual", f"A|新版|{url}").returncode, 0)
        question = self.board()
        self.assertEqual(question["visuals"], [url, url, url])
        self.assertEqual(question["visual_labels"], ["", "新版", "A. 新版"])

    def test_a_label_does_not_let_a_bad_link_through(self):
        for bad in ("新版|javascript:alert(1)", "A|新版|ftp://demo.example/a", "A|新版|demo.example/a",
                    "A|新版", "A|", f"新版\n## 另一題|{self.URL}"):
            with self.subTest(bad):
                result = self.upsert("--visual", bad)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("demo link refused", result.stderr)
                self.assertFalse(self.questions.exists())

    def test_a_line_break_trimmed_from_a_field_still_writes_nothing(self):
        for bad in (f"Z|\n新版|{self.URL}", f"A|\n新版|{self.URL}", f"A|新版|\n{self.URL}", f"{self.URL}\n"):
            with self.subTest(bad):
                for result in (
                    self.upsert("--visual", bad),
                    self.ask(SECTION, "--advisor", "exempt requirement-discussion", "--session-id", SESSION,
                             "--visual", bad),
                ):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("demo link refused", result.stderr)
                self.assertFalse(self.questions.exists())
                self.assertFalse(self.record().exists())
        # Rewriting an existing question takes the same path.
        self.assertEqual(self.upsert("--visual", f"A|新版|{self.URL}").returncode, 0)
        before = self.questions.read_text()
        self.assertNotEqual(self.upsert("--visual", f"Z|\n新版|{self.URL}").returncode, 0)
        self.assertEqual(self.questions.read_text(), before)

    def test_a_letter_must_be_one_of_the_options(self):
        for text, letter in ((SECTION, "C"), ("## 還有什麼想法？\n\n請自由回答。\n", "A")):
            with self.subTest(letter):
                result = self.cli("question", "upsert", "--questions", self.questions,
                                  "--decisions", self.decisions, "--id", "Q1",
                                  "--file", self.section(text), "--visual", f"{letter}|新版|{self.URL}")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"no option {letter}", result.stderr)
                self.assertFalse(self.questions.exists())
        multi = "## 要開哪些？\n\n- [ ] 綁定\n- [ ] 封存\n"
        self.assertEqual(self.cli("question", "upsert", "--questions", self.questions,
                                  "--decisions", self.decisions, "--id", "Q1", "--file", self.section(multi),
                                  "--visual", f"B|封存|{self.URL}").returncode, 0)
        self.assertEqual(self.board()["visual_labels"], ["B. 封存"])


OTHER = "22222222-2222-4222-8222-222222222222"
GAP = ("--authority-gap", "合併要真人核准", "--blocked-work", "交付")


class AdviseTests(AskTestCase):
    """question advise: the advising record shares numbering with ask and never overwrites."""

    def advise(self, *extra, text=SECTION):
        return self.cli("question", "advise", "--questions", self.questions,
                        "--decisions", self.decisions, "--file", self.section(text),
                        *GAP, *extra)

    def ask_new(self):
        return self.cli("question", "ask", "--questions", self.questions,
                        "--decisions", self.decisions, "--file", self.section(SECTION), *HUMAN)

    def test_new_records_take_the_next_number_shared_with_ask(self):
        self.assertEqual(self.ask_new().stdout, "D1 r1\n")
        result = self.advise()
        self.assertEqual((result.returncode, result.stdout), (0, "D2 r1 advising\n"),
                         result.stderr)
        self.assertEqual(self.ask_new().stdout, "D3 r1\n")
        self.assertEqual(self.record("D2").read_text(), (
            "# D2 要合併到 dev 嗎？\n\n"
            "- status: advising\n"
            f"- session: {SESSION}\n"
            "- version: r1\n"
            "- question: 要合併到 dev 嗎？\n"
            "- options: A 合併，不推送（建議） / B 先不合併\n"
            "- authority gap: 合併要真人核准\n"
            "- blocked work: 交付\n"
        ))
        # The consultation is not a panel question.
        self.assertNotIn("D2", self.questions.read_text())

    def test_an_existing_id_is_refused_and_the_record_stays_byte_identical(self):
        self.record("D4").write_bytes(b"# D4 approved elsewhere\n\n- status: approved\r\n")
        before = self.record("D4").read_bytes()

        result = self.advise("--id", "D4")

        self.assertEqual(result.returncode, 1)
        self.assertIn("already exists; nothing written", result.stderr)
        self.assertIn("the next unused number is now D5", result.stderr)
        self.assertEqual(self.record("D4").read_bytes(), before)

    def test_a_given_free_id_is_created(self):
        result = self.advise("--id", "FEVALO-1-CONFIRM")

        self.assertEqual(result.stdout, "FEVALO-1-CONFIRM r1 advising\n", result.stderr)
        self.assertIn("- status: advising\n", self.record("FEVALO-1-CONFIRM").read_text())

    def test_help_consultation_needs_the_done_option_and_tried(self):
        self.assertIn("needs --tried",
                      self.advise("--help-question", text=HELP_SECTION).stderr)
        result = self.advise("--help-question", "--tried", "試過 ssh\n登入", text=HELP_SECTION)
        self.assertEqual(result.returncode, 0, result.stderr)
        text = self.record("D1").read_text()
        self.assertIn("- kind: help\n- tried: 試過 ssh 登入\n", text)
        self.assertEqual(self.advise("--tried", "x").returncode, 1)

    def test_asking_a_changed_consultation_keeps_r1_with_the_new_choices(self):
        self.advise("--id", "Q1")
        changed = SECTION.replace("- B. 先不合併", "- B. 改合併到 main")

        result = self.ask(changed)

        self.assertEqual(result.stdout, "Q1 r1\n", result.stderr)
        text = self.record().read_text()
        self.assertIn("- options: A 合併，不推送（建議） / B 改合併到 main\n", text)
        self.assertNotIn("先不合併", text)
        self.assertNotIn("## 舊版", text)

    def test_a_merged_consultation_set_to_pending_also_takes_the_new_choices(self):
        self.advise("--id", "Q1")
        text = self.record().read_text().replace(
            "- status: advising\n", "- status: pending\n- advisor: needs-human\n")
        self.record().write_text(text)

        result = self.ask(SECTION.replace("- B. 先不合併", "- B. 改合併到 main"))

        self.assertEqual(result.stdout, "Q1 r1\n", result.stderr)
        self.assertIn("/ B 改合併到 main\n", self.record().read_text())

    def test_a_rerun_after_a_failed_sync_still_updates_the_choices(self):
        self.advise("--id", "Q1")
        before = self.record().read_bytes()
        changed = SECTION.replace("- B. 先不合併", "- B. 改合併到 main")
        self.assertEqual(self.ask(changed).returncode, 0)
        self.record().write_bytes(before)  # as if the record sync had failed

        result = self.ask(changed)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("/ B 改合併到 main\n", self.record().read_text())

    def test_a_version_shown_on_another_panel_keeps_its_choices(self):
        other = self.root / ".lat/questions/predecessor.md"
        self.assertEqual(self.cli("question", "ask", "--questions", other,
                                  "--decisions", self.decisions, "--id", "Q1",
                                  "--file", self.section(SECTION), *HUMAN).returncode, 0)

        result = self.ask(SECTION.replace("- B. 先不合併", "- B. 改合併到 main"))

        # The new question is r2 on this panel, so the panel and the record agree.
        self.assertEqual(result.stdout, "Q1 r2\n", result.stderr)
        text = self.record().read_text()
        self.assertIn("- version: r2\n", text)
        self.assertIn("/ B 改合併到 main\n", text)
        self.assertIn("- 原選項：A 合併，不推送（建議） / B 先不合併", text)

    def test_a_written_question_line_is_kept_unless_a_new_one_is_given(self):
        self.advise("--id", "Q1", "--question", "dev 要不要先合併，main 之後再說？")

        self.assertEqual(self.ask(SECTION).returncode, 0)
        self.assertIn("- question: dev 要不要先合併，main 之後再說？\n", self.record().read_text())

    def test_bad_id_and_blank_fields_are_refused(self):
        self.assertIn("--id 'Q 1'", self.advise("--id", "Q 1").stderr)
        result = self.cli("question", "advise", "--questions", self.questions,
                          "--decisions", self.decisions, "--file", self.section(SECTION),
                          "--authority-gap", " ", "--blocked-work", "交付")
        self.assertIn("--authority-gap is empty", result.stderr)
        self.assertEqual(list(self.decisions.iterdir()), [])

    def test_ask_with_record_options_on_an_existing_id_names_the_next_number(self):
        self.advise("--id", "Q1")
        before = self.record().read_bytes()

        result = self.ask(SECTION, *HUMAN)

        self.assertEqual(result.returncode, 1)
        self.assertIn("the next unused number is now D1", result.stderr)
        self.assertEqual(self.record().read_bytes(), before)

    def test_asking_the_consultation_keeps_r1_and_makes_it_pending(self):
        self.advise("--id", "Q1")

        result = self.ask(SECTION)

        self.assertEqual((result.returncode, result.stdout), (0, "Q1 r1\n"), result.stderr)
        self.assertIn("- status: pending\n", self.record().read_text())
        self.assertIn("- version: r1\n", self.record().read_text())
        self.assertIn("Q1 · r1 · 待答", self.questions.read_text())


class TwoControllerTests(AskTestCase):
    """A later controller cannot revise another session's decided record; its owner can."""

    CHANGED = SECTION.replace("要合併到 dev 嗎？", "要合併到 main 嗎？")

    def decided(self, session, status="approved", question_id="Q1"):
        lines = ["# Q1 要合併到 dev 嗎？", "", f"- status: {status}", "- advisor: needs-human"]
        if session:
            lines.append(f"- session: {session}")
        lines += ["- version: r1", "- question: 要合併到 dev 嗎？", "- options: A 合併 / B 不合併",
                  "", "## 答覆（r1，面板）", "- 答覆：A", "- 核准範圍：合併到 dev"]
        self.record(question_id).write_text("\n".join(lines) + "\n")
        return self.record(question_id).read_bytes()

    def test_later_writer_cannot_revise_another_sessions_approved_decision(self):
        for status in ("approved", "answered", "proxy-confirmed", "advisor-resolved"):
            with self.subTest(status=status):
                before = self.decided(OTHER, status)

                result = self.ask(self.CHANGED)

                self.assertEqual(result.returncode, 1)
                self.assertIn(f"Q1 is {status} by another controller (session {OTHER})",
                              result.stderr)
                self.assertIn("omit --id", result.stderr)
                self.assertEqual(self.record().read_bytes(), before)
                self.assertFalse(self.questions.exists())

    def test_the_same_controller_can_still_revise_its_own_decision(self):
        self.decided(SESSION)

        result = self.ask(self.CHANGED)

        self.assertEqual((result.returncode, result.stdout), (0, "Q1 r2\n"), result.stderr)
        text = self.record().read_text()
        self.assertIn("- status: pending\n", text)
        self.assertIn("- 答覆：A\n", text)

    def test_another_sessions_open_record_and_an_unowned_one_stay_revisable(self):
        for session, status in ((OTHER, "pending"), (OTHER, "advising"), (None, "approved")):
            with self.subTest(session=session, status=status):
                self.questions.unlink(missing_ok=True)
                self.decided(session, status)
                self.assertEqual(self.ask(self.CHANGED).returncode, 0)

    def test_a_question_in_the_own_file_counts_as_own(self):
        self.assertEqual(self.ask(SECTION, *HUMAN, "--session-id", OTHER).returncode, 0)
        text = self.record().read_text().replace("- status: pending", "- status: approved")
        self.record().write_text(text)

        self.assertEqual(self.ask(self.CHANGED).returncode, 0)

    def test_a_successor_after_handover_revises_its_predecessors_decision(self):
        sessions = self.root / ".lat/sessions"
        sessions.mkdir()
        (sessions / f"{SESSION}.json").write_text(json.dumps({"hcom_name": "new-boss"}))
        (sessions / "middle.json").write_text(
            json.dumps({"hcom_name": "mid-boss", "successor": "new-boss"}))
        (sessions / f"{OTHER}.json").write_text(
            json.dumps({"hcom_name": "old-boss", "successor": "mid-boss"}))
        self.decided(OTHER)

        self.assertEqual(self.ask(self.CHANGED).returncode, 0)

    def test_a_handover_kept_in_history_and_an_older_base_name_still_count(self):
        sessions = self.root / ".lat/sessions"
        sessions.mkdir()
        (sessions / f"{SESSION}.json").write_text(json.dumps({"hcom_name": "lat-new-boss"}))
        # The predecessor started a new round, so its handover moved into its history.
        (sessions / f"{OTHER}.json").write_text(json.dumps({
            "hcom_name": "old-boss", "status": "active",
            "history": [{"hcom_name": "old-boss", "successor": "new-boss"}]}))
        self.decided(OTHER)

        self.assertEqual(self.ask(self.CHANGED).returncode, 0)

    def test_a_successor_with_a_custom_decisions_folder_is_found(self):
        sessions = self.root / ".lat/sessions"
        sessions.mkdir()
        (sessions / f"{SESSION}.json").write_text(json.dumps({"hcom_name": "new-boss"}))
        (sessions / f"{OTHER}.json").write_text(
            json.dumps({"hcom_name": "old-boss", "successor": "new-boss"}))
        self.decisions = self.root / "elsewhere/decisions"
        self.decisions.mkdir(parents=True)
        self.decided(OTHER)

        self.assertEqual(self.ask(self.CHANGED).returncode, 0)

    def test_an_unrelated_ended_session_is_not_a_predecessor(self):
        sessions = self.root / ".lat/sessions"
        sessions.mkdir()
        (sessions / f"{SESSION}.json").write_text(json.dumps({"hcom_name": "new-boss"}))
        (sessions / f"{OTHER}.json").write_text(
            json.dumps({"hcom_name": "old-boss", "successor": "someone-else"}))
        self.decided(OTHER)

        self.assertEqual(self.ask(self.CHANGED).returncode, 1)

if __name__ == "__main__":
    unittest.main()
