"""Submitting an answer records it in the decision record; HCOM is stubbed, files are disposable."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import unittest

from test_lat_panel_board import BoardTestCase, FOUR_KINDS, TEXT

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from lat_decision_status import read_decision_status

PENDING = "# {id}: 題目\n\n- status: pending\n- advisor: needs-human\n- version: r{revision} (panel)\n"


def load_watch():
    spec = importlib.util.spec_from_file_location("lat_watch_autorecord", SCRIPTS / "lat-watch.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class AutoRecordTestCase(BoardTestCase):
    def setUp(self):
        super().setUp()
        self.decisions = self.root / "decisions"
        self.decisions.mkdir()
        sessions = self.root / "project-a/.lat/sessions"
        sessions.mkdir()
        (sessions / "s-a.json").write_text(json.dumps({"decisions_path": str(self.decisions)}))
        for question_id, revision in (("Q1", 2), ("Q2", 1), ("Q3", 1), ("Q4", 1)):
            self.decision(question_id).write_text(PENDING.format(id=question_id, revision=revision))

    def decision(self, question_id):
        return self.decisions / f"{question_id}.md"

    def question(self, question_id):
        [question] = [item for item in self.board("questions", "--questions", self.questions)["questions"]
                      if item["id"] == question_id]
        return question

    def message(self):
        return self.calls()[-1][-1]

    def journal_line(self, kind):
        lines = self.journal().splitlines()
        return next(number for number, line in enumerate(lines, 1)
                    if json.loads(line).get("kind") == kind)


class RecordedTests(AutoRecordTestCase):
    def test_board_answer_is_recorded_verbatim_with_its_source_and_the_controller_told(self):
        result = self.answer(self.questions, "Q4", 1, "--text", "ab\n- status: pending", "--note", "why\nmore")

        self.assertTrue(result["recorded"])
        self.assertTrue(result["notified"])
        self.assertEqual(self.question("Q4")["status"], "recorded")
        record = self.decision("Q4").read_text()
        self.assertEqual(read_decision_status(self.decision("Q4")).status, "answered")
        self.assertIn("- status: answered\n- advisor: needs-human\n", record)
        self.assertIn("- 題目：Q4 r1\n", record)
        # Verbatim, with continuation lines indented so none of them reads as a record field.
        self.assertIn("- 答覆：其他：ab\n  - status: pending\n- 備註：why\n  more\n", record)
        submit = json.loads(self.journal().splitlines()[self.journal_line("batch-submit") - 1])
        section_sha256 = next(change["section_sha256"] for change in submit["changed_questions"]
                              if change["id"] == "Q4")
        self.assertIn(
            f"- 來源：面板，{self.questions.parents[1] / 'panel-journal.jsonl'} "
            f"第 {self.journal_line('batch-submit')} 行，time {submit['time']}，"
            f"section_sha256 {section_sha256}\n", record)

        message = self.message()
        self.assertIn('Q4 r1: answer "其他：ab\\n- status: pending", note "why\\nmore"', message)
        self.assertIn("decision record status answered", message)
        self.assertNotIn("not recorded", message)

    def test_recorded_answer_passes_the_omission_check_cleanup_and_the_watcher(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")

        present, missing, inconsistent, unreadable, reverse = self.core.pending_question_gaps(
            self.questions, self.decisions)
        self.assertEqual((missing, inconsistent, unreadable, reverse), ([], [], [], []))
        self.assertEqual([identifier for identifier, _ in present], ["Q1", "Q2", "Q4"])
        self.assertFalse(load_watch().pending_decision(self.decisions, "Q3"))
        cleanup = self.core.cleanup_questions(self.questions, self.decisions)
        self.assertIn({"id": "Q3", "reason": "recorded"}, cleanup["archived"])

    def test_panel_batch_submit_records_each_question_on_its_own(self):
        self.decision("Q2").write_text(self.decision("Q2").read_text().replace("pending", "approved", 1))
        expected = {}
        for question_id, answer in (
            ("Q1", self.core.QuestionAnswer("single", ("A. 合併到 dev，不推送",), "", "")),
            ("Q2", self.core.QuestionAnswer("multi", ("封存",), "", "")),
            ("Q3", self.core.QuestionAnswer("text", (), "想法", "")),
        ):
            section = next(item for item in self.core.parse_questions(self.questions.read_text())
                           if item["id"] == question_id)
            saved = self.core.write_question_answer(
                self.questions, question_id, section["revision"],
                self.core.question_section_sha256(section), answer)
            expected[question_id] = (section["revision"], saved["section_sha256"])
        submitted = self.core.submit_question_answers(self.questions, expected)

        self.core.mark_submit_notification_pending(
            self.questions, submitted, state_dir=self.state, config_dir=self.config)

        self.assertEqual([self.question(item)["status"] for item in ("Q1", "Q2", "Q3")],
                         ["recorded", "submitted", "recorded"])
        self.assertIn("- 答覆：A. 合併到 dev，不推送\n", self.decision("Q1").read_text())
        self.assertIn("- 答覆：想法\n", self.decision("Q3").read_text())
        self.assertNotIn("## 答覆", self.decision("Q2").read_text())
        [binding] = self.core.list_bindings(config_dir=self.config)
        self.core.send_pending_notification(self.questions, binding, state_dir=self.state, env=self.env)
        message = self.message()
        self.assertIn('Q1 r2: answer "A. 合併到 dev，不推送"; Q3 r1: answer "想法"', message)
        self.assertIn('Q2 r1: answer "封存"; not recorded: decision record is not pending '
                      "(status: approved)", message)


class NotRecordedTests(AutoRecordTestCase):
    def assert_not_recorded(self, question_id, revision, *answer, reason):
        before = self.decision(question_id).read_text() if self.decision(question_id).exists() else None
        result = self.answer(self.questions, question_id, revision, *answer)
        self.assertFalse(result["recorded"])
        self.assertIn(reason, result["record_reason"])
        self.assertTrue(result["notified"])
        self.assertEqual(self.question(question_id)["status"], "submitted")
        self.assertIn(f"not recorded: {result['record_reason']}", self.message())
        if before is not None:
            self.assertEqual(self.decision(question_id).read_text(), before)

    def test_missing_decision_record(self):
        self.decision("Q3").unlink()
        self.assert_not_recorded("Q3", 1, "--text", "想法", reason="decision record not found")
        self.assertEqual(sorted(path.name for path in self.decisions.iterdir()),
                         ["Q1.md", "Q2.md", "Q4.md"])

    def test_unreadable_decision_status(self):
        self.decision("Q3").write_text("# Q3\n\n沒有狀態行\n")
        self.assert_not_recorded("Q3", 1, "--text", "想法", reason="status unreadable")

    def test_decision_record_at_another_revision(self):
        self.decision("Q1").write_text(PENDING.format(id="Q1", revision=1))
        self.assert_not_recorded("Q1", 2, "--select", "1", reason="decision record is at r1")

    def test_failed_provenance_check(self):
        result = self.answer(self.questions, "Q3", 1, "--text", "想法")
        self.assertTrue(result["recorded"])
        # Asked again unchanged and resubmitted by hand outside the panel: no journal proves it.
        self.questions.write_text(FOUR_KINDS.replace(TEXT, TEXT.replace("答覆：\n\n- [ ]", "答覆：別的\n\n- [x]")))
        outcome = self.core.record_submitted_answers(self.questions, ["Q3"], config_dir=self.config)
        self.assertFalse(outcome[0]["recorded"])
        self.assertIn("section hash mismatch", outcome[0]["reason"])

    def test_record_put_back_when_the_question_cannot_be_marked_recorded(self):
        before = self.decision("Q3").read_text()
        original = self.core.questions._set_recorded_locked

        def refuse(*args, **kwargs):
            raise OSError("disk full")

        self.core.questions._set_recorded_locked = refuse
        self.addCleanup(setattr, self.core.questions, "_set_recorded_locked", original)
        question = next(item for item in self.core.parse_questions(self.questions.read_text())
                        if item["id"] == "Q3")
        saved = self.core.write_question_answer(
            self.questions, "Q3", 1, self.core.question_section_sha256(question),
            self.core.QuestionAnswer("text", (), "想法", ""))
        self.core.submit_question_answers(self.questions, {"Q3": (1, saved["section_sha256"])})

        [outcome] = self.core.record_submitted_answers(self.questions, ["Q3"], config_dir=self.config)

        self.assertFalse(outcome["recorded"])
        self.assertEqual(outcome["reason"], "the question could not be marked recorded: disk full")
        self.assertEqual(self.decision("Q3").read_text(), before)
        self.assertEqual(self.question("Q3")["status"], "submitted")

    def test_controller_without_a_session_record(self):
        (self.root / "project-a/.lat/sessions/s-a.json").unlink()
        self.assert_not_recorded("Q3", 1, "--text", "想法", reason="session record cannot be read")


def load_script(name):
    spec = importlib.util.spec_from_file_location(f"autorecord_{name}", SCRIPTS / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MorariAnswerTests(AutoRecordTestCase):
    """An answer the Morari assistant sent through the board (#873): its record names the source
    and keeps the request ID, which `board find-answer` finds it by."""

    def via(self, request_id):
        # Joined with `=`, as the board passes it.
        return ("--via=morari", f"--request-id={request_id}")

    def test_record_names_morari_and_keeps_the_request_id_and_every_reader_takes_it(self):
        result = self.answer(self.questions, "Q1", 2, "--select", "2", "--note", "照建議", *self.via("req-1"))
        self.assertTrue(result["recorded"])
        record = self.decision("Q1").read_text()
        self.assertRegex(record, r"\n## 答覆（r2，Morari 助理，[^）]+）\n")
        self.assertIn("- 來源：Morari 助理，", record)
        self.assertIn("- 答覆：C. 先不合併\n- 備註：照建議\n", record)
        self.assertIn("- 請求編號：req-1\n- 記錄：", record)
        # Every reader of the record takes it as it takes a panel answer.
        self.assertEqual(read_decision_status(self.decision("Q1")).status, "answered")
        preauth = load_script("lat-preauth.py")
        self.assertEqual(preauth.human_answer_problems(self.decision("Q1"))[0], [])
        self.assertIsNone(preauth.prior_promise_problem("Q1 r2", self.decisions))
        review = load_script("_lat_review.py")
        self.assertEqual(review.last_answer(record.splitlines())[1], "C. 先不合併")
        self.core.approve_answer(self.decisions, "Q1", "先不合併")
        self.assertEqual(read_decision_status(self.decision("Q1")).status, "approved")

        found = self.board("find-answer", "--request-id", "req-1")
        self.assertEqual(found, {"status": "found", "id": "Q1", "revision": 2, "answer": "C. 先不合併",
                                 "note": "照建議", "source": "Morari 助理", "session_id": "s-a", "hcom_name": "ctl-a"})

    def test_an_ordinary_question_and_one_of_each_action_are_answered_and_recorded(self):
        for number, action in enumerate((None, "merge", "push", "deploy-test", "deploy-prod",
                                         "install-host", "appearance")):
            with self.subTest(action=action):
                self.questions.write_text(FOUR_KINDS)
                self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1)
                                               + (f"- action: {action}\n" if action else ""))
                request_id = f"req-action-{number}"
                result = self.answer(self.questions, "Q3", 1, "--text", f"答 {action}", *self.via(request_id))
                self.assertTrue(result["recorded"], result)
                self.assertEqual(read_decision_status(self.decision("Q3")).status, "answered")
                record = self.decision("Q3").read_text()
                self.assertIn("- 來源：Morari 助理，", record)
                self.assertIn(f"- 請求編號：{request_id}\n", record)
                self.assertEqual(self.board("find-answer", f"--request-id={request_id}")["answer"], f"答 {action}")

    def test_only_the_request_id_it_came_with_finds_it(self):
        self.answer(self.questions, "Q3", 1, "--text", "第一行\n第二行", *self.via("req-2"))
        self.answer(self.questions, "Q2", 1, "--select", "1")
        self.assertNotIn("請求編號", self.decision("Q2").read_text())
        self.assertIn("- 來源：面板，", self.decision("Q2").read_text())
        self.assertEqual(self.board("find-answer", "--request-id", "req-2")["answer"], "第一行\n第二行")
        self.assertEqual(self.board("find-answer", "--request-id", "req-3"), {"status": "not_found", "unreadable": []})
        # A prefix of an ID is another ID.
        self.assertEqual(self.board("find-answer", "--request-id", "req")["status"], "not_found")

    def test_a_miss_names_the_records_and_directories_it_could_not_read(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("req-hidden"))
        self.decision("Q3").chmod(0o000)
        self.addCleanup(self.decision("Q3").chmod, 0o644)
        if os.access(self.decision("Q3"), os.R_OK):
            self.skipTest("a file without read permission is still readable here (root)")
        self.assertEqual(self.board("find-answer", "--request-id", "req-hidden"),
                         {"status": "not_found", "unreadable": ["ctl-a:Q3"]})
        self.decision("Q3").chmod(0o644)
        moved = self.decisions.with_name("decisions-away")
        self.decisions.rename(moved)
        self.addCleanup(moved.rename, self.decisions)
        self.assertEqual(self.board("find-answer", "--request-id", "req-hidden"),
                         {"status": "not_found", "unreadable": ["ctl-a"]})

    def test_an_answer_recorded_later_still_names_morari_and_its_request_id(self):
        self.decision("Q3").unlink()
        result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("req-late"))
        self.assertFalse(result["recorded"])
        # The controller, told to record it by hand, is told who sent it.
        self.assertIn('Q3 r1: answer "想法", sent by Morari 助理 (request ID req-late); not recorded:', self.message())
        self.assertEqual(self.board("find-answer", "--request-id", "req-late")["status"], "not_found")
        # The record is put right and the answer recorded again, as the controller would.
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1))
        [outcome] = self.core.record_submitted_answers(self.questions, ["Q3"], config_dir=self.config)
        self.assertTrue(outcome["recorded"], outcome)
        self.assertIn("- 來源：Morari 助理，", self.decision("Q3").read_text())
        self.assertEqual(self.board("find-answer", "--request-id", "req-late")["id"], "Q3")

    def test_a_source_without_a_good_request_id_writes_nothing(self):
        before = self.questions.read_text()
        for request_id in ("", "a b", "x\n- status: pending", "-dash", "x" * 129):
            result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via(request_id), code=1)
            self.assertEqual(result["status"], "error", request_id)
            self.assertIn("request ID", result["reason"])
        self.assertEqual(self.questions.read_text(), before)
        self.assertEqual(read_decision_status(self.decision("Q3")).status, "pending")


UPSERT_RECORD = ("# Q5 要用哪個名稱？\n\n- status: pending\n- advisor: needs-human\n- version: r1\n"
                 "- question: 要用哪個名稱？\n- options: A 甲名 / B 乙名\n"
                 "- authority gap: 需使用者決定\n- blocked work: 命名\n")


class UpsertRevisionTests(AutoRecordTestCase):
    """question upsert moves the record to the new revision so the panel answer records itself."""

    def upsert(self, title, options, question_id="Q5"):
        section = self.root / "section.md"
        section.write_text(f"## {title}\n\n背景。\n\n" + "".join(f"- {o}\n" for o in options))
        result = self.run_cli("question", "upsert", "--questions", self.questions,
                              "--decisions", self.decisions, "--id", question_id, "--file", section)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_upsert_revision_then_panel_answer_records_on_the_new_revision(self):
        self.decision("Q5").write_text(UPSERT_RECORD)
        self.assertEqual(self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"]), "Q5 r1\n")
        self.assertEqual(self.decision("Q5").read_text(), UPSERT_RECORD)

        self.assertEqual(self.upsert("改用哪個名稱？", ["A. 丙名", "B. 丁名"]), "Q5 r2\n")
        record = self.decision("Q5").read_text()
        self.assertTrue(record.startswith(
            "# Q5 改用哪個名稱？\n\n- status: pending\n- advisor: needs-human\n- version: r2\n"
            "- question: 改用哪個名稱？\n- options: A 丙名 / B 丁名\n"), record)
        # The replaced question stays readable, but not as record fields.
        self.assertIn("## 舊版 r1（由 r2 取代）\n\n- 標題：要用哪個名稱？\n"
                      "- 原題：要用哪個名稱？\n- 原選項：A 甲名 / B 乙名\n", record)

        result = self.answer(self.questions, "Q5", 2, "--select", "2")

        self.assertTrue(result["recorded"], result.get("record_reason"))
        self.assertEqual(self.question("Q5")["status"], "recorded")
        record = self.decision("Q5").read_text()
        self.assertEqual(read_decision_status(self.decision("Q5")).status, "answered")
        self.assertIn("- 題目：Q5 r2\n", record)
        self.assertIn("- 答覆：B. 丁名\n", record)
        self.assertIn("- 原選項：A 甲名 / B 乙名\n", record)

    def test_later_revision_keeps_older_versions_and_answer_sections(self):
        self.decision("Q5").write_text(UPSERT_RECORD)
        self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"])
        self.upsert("改用哪個名稱？", ["A. 丙名", "B. 丁名"])
        self.answer(self.questions, "Q5", 2, "--select", "2")
        # upsert refuses an answered record; reopen it so the next revision can be written.
        answered = self.decision("Q5").read_text().replace("- status: answered", "- status: pending")
        self.decision("Q5").write_text(answered)
        answer = answered[answered.index("## 答覆"):]

        self.assertEqual(self.upsert("最後用哪個名稱？", ["A. 戊名", "B. 己名"]), "Q5 r3\n")

        record = self.decision("Q5").read_text()
        self.assertIn("- version: r3\n- question: 最後用哪個名稱？\n- options: A 戊名 / B 己名\n",
                      record)
        newer, older = record.index("## 舊版 r2（由 r3 取代）"), record.index("## 舊版 r1（由 r2 取代）")
        self.assertLess(newer, older)
        self.assertIn("- 原題：改用哪個名稱？\n- 原選項：A 丙名 / B 丁名\n", record[newer:older])
        self.assertTrue(record.endswith(answer), record)
        self.assertEqual(read_decision_status(self.decision("Q5")).status, "pending")
        self.assertEqual(self.core.questions.decision_revision(self.decision("Q5")), 3)

    def test_field_names_in_any_case_are_kept_as_the_old_version(self):
        self.decision("Q5").write_text(UPSERT_RECORD.replace("- question:", "- Question:"))
        self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"])
        self.upsert("改用哪個名稱？", ["A. 丙名", "B. 丁名"])
        record = self.decision("Q5").read_text()
        self.assertIn("- question: 改用哪個名稱？\n", record)
        self.assertIn("- 原題：要用哪個名稱？\n", record)

    def test_record_with_an_unreadable_status_is_refused(self):
        self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"])
        self.decision("Q5").write_text("# Q5\n\n- version: r1\n")
        section = self.root / "section.md"
        section.write_text("## 改用哪個名稱？\n\n背景。\n\n- A. 丙名\n")
        questions = self.questions.read_text()
        result = self.run_cli("question", "upsert", "--questions", self.questions,
                              "--decisions", self.decisions, "--id", "Q5", "--file", section)
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("decision record status unreadable", result.stderr)
        self.assertEqual(self.questions.read_text(), questions)
        self.assertEqual(self.decision("Q5").read_text(), "# Q5\n\n- version: r1\n")

    def test_record_without_a_version_line_is_left_alone(self):
        plain = "- status: pending\n- advisor: needs-human\n"
        self.decision("Q5").write_text(plain)
        self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"])
        self.upsert("改用哪個名稱？", ["A. 丙名", "B. 丁名"])
        self.assertEqual(self.decision("Q5").read_text(), plain)

    def test_upsert_without_a_record_leaves_the_decisions_directory_alone(self):
        before = sorted(path.name for path in self.decisions.iterdir())
        self.upsert("要用哪個名稱？", ["A. 甲名", "B. 乙名"])
        self.assertEqual(self.upsert("改用哪個名稱？", ["A. 丙名", "B. 丁名"]), "Q5 r2\n")
        self.assertEqual(sorted(path.name for path in self.decisions.iterdir()), before)


if __name__ == "__main__":
    unittest.main()
