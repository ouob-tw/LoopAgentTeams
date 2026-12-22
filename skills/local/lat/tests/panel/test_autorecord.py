"""Submitting an answer records it in the decision record; HCOM is stubbed, files are disposable."""
import json
import os
import re
import unittest

from agent_writes import questions as questions_module
from test_board_helper import BoardTestCase, FOUR_KINDS, TEXT

PENDING = "# {id}: 題目\n\n- status: pending\n- advisor: needs-human\n- version: r{revision} (panel)\n"


class AutoRecordTestCase(BoardTestCase):
    def setUp(self):
        super().setUp()
        self.decisions = self.root / "project-a/.lat/decisions"
        self.decisions.mkdir()
        for question_id, revision in (("Q1", 2), ("Q2", 1), ("Q3", 1), ("Q4", 1)):
            self.decision(question_id).write_text(PENDING.format(id=question_id, revision=revision))

    def decision(self, question_id):
        return self.decisions / f"{question_id}.md"

    def status(self, question_id):
        return re.search(r"^- status: (.+)$", self.decision(question_id).read_text(), re.M)[1]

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
        self.assertEqual(self.status("Q4"), "answered")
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
        original = questions_module._set_recorded_locked

        def refuse(*args, **kwargs):
            raise OSError("disk full")

        questions_module._set_recorded_locked = refuse
        self.addCleanup(setattr, questions_module, "_set_recorded_locked", original)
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
        (self.root / "xdg-state/lat2/sessions/claude-s-a.json").unlink()
        self.assert_not_recorded("Q3", 1, "--text", "想法", reason="no session record for s-a")


class MorariAnswerTests(AutoRecordTestCase):
    """An answer the Morari assistant sent through the board (#873): its record names the source
    and keeps the request ID, which `board find-answer` finds it by."""

    def via(self, request_id):
        # Joined with `=`, as the board passes it.
        return ("--via=morari", f"--request-id={request_id}")

    def test_record_names_morari_and_keeps_the_request_id(self):
        result = self.answer(self.questions, "Q1", 2, "--select", "2", "--note", "照建議", *self.via("req-1"))
        self.assertTrue(result["recorded"])
        record = self.decision("Q1").read_text()
        self.assertRegex(record, r"\n## 答覆（r2，Morari 助理，[^）]+）\n")
        self.assertIn("- 來源：Morari 助理，", record)
        self.assertIn("- 答覆：C. 先不合併\n- 備註：照建議\n", record)
        self.assertIn("- 請求編號：req-1\n- 記錄：", record)
        self.assertEqual(self.status("Q1"), "answered")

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
                self.assertEqual(self.status("Q3"), "answered")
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
        # A controller of a removed LAT version leaves a binding without a session record (#962).
        self.core.bind_controller("ctl-old", "claude", "s-old", self.root / "old", "ws-a", "tab-o", "pane-o",
                                  config_dir=self.config)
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
        self.assertEqual(self.status("Q3"), "pending")


class ConsentClassTests(AutoRecordTestCase):
    """Each listed question says whether answering it needs the owner's consent, as its decision
    record tells for that revision (ouob-tw/LoopAgentTeams-work#1015)."""

    def classes(self):
        [controller] = self.board("list")["controllers"]
        return {item["id"]: item["consent_class"] for item in controller["questions"]}

    def record(self, question_id, revision, *lines):
        self.decision(question_id).write_text(
            PENDING.format(id=question_id, revision=revision) + "".join(f"- {line}\n" for line in lines))

    def test_only_an_explicit_subject_none_without_an_action_is_ordinary(self):
        self.record("Q1", 2, "subject: none")
        self.record("Q2", 1, "subject: none", "action: merge dev abc123")
        self.record("Q3", 1, "subject: spend")
        # Q4 keeps the record of setUp: no subject line at all.
        self.assertEqual(self.classes(), {"Q1": "ordinary", "Q2": "consent", "Q3": "consent", "Q4": "unclassified"})

    def test_every_other_subject_and_every_recorded_action_needs_consent(self):
        for subject in ("spend", "delete-user-data", "account-quota", "publish", "sign-contract"):
            with self.subTest(subject=subject):
                self.record("Q3", 1, f"subject: {subject}")
                self.assertEqual(self.classes()["Q3"], "consent")
        for action in ("merge dev abc", "push dev abc", "deploy-test abc", "deploy-prod abc",
                       "install-host abc", "appearance", ""):
            with self.subTest(action=action):
                self.record("Q3", 1, "subject: none", f"action: {action}".rstrip())
                self.assertEqual(self.classes()["Q3"], "consent")

    def test_a_record_that_does_not_tell_is_unclassified(self):
        self.decision("Q1").unlink()
        self.record("Q2", 2, "subject: none")  # the record of another revision
        self.decision("Q3").write_text("# Q3\n\n- status: pending\n- subject: none\n")  # no version
        self.decision("Q4").write_bytes(b"\xff\xfe- subject: none\n")
        self.assertEqual(self.classes(), dict.fromkeys(("Q1", "Q2", "Q3", "Q4"), "unclassified"))
        # A subject named only in the text under a heading is not the record's own.
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + "\n## Card\n\n- subject: none\n")
        self.assertEqual(self.classes()["Q3"], "unclassified")

    def test_each_controller_is_classed_from_its_own_decision_records(self):
        self.record("Q1", 2, "subject: none")
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(TEXT)
        (self.root / "project-b/.lat/decisions").mkdir()
        (self.root / "project-b/.lat/decisions/Q3.md").write_text(PENDING.format(id="Q3", revision=1) + "- subject: none\n")
        listed = {item["hcom_name"]: item for item in self.board("list")["controllers"]}
        self.assertEqual([item["consent_class"] for item in listed["ctl-b"]["questions"]], ["ordinary"])
        self.assertEqual(listed["ctl-a"]["questions"][0]["consent_class"], "ordinary")


class LineAgentAnswerTests(AutoRecordTestCase):
    """An answer the LINE agent sent through the board (ouob-tw/LoopAgentTeams-work#1015): the
    question's class is read again with its revision, one that needs consent takes the owner's,
    and the record names the source 經 LINE agent."""

    def setUp(self):
        super().setUp()
        for question_id, revision in (("Q1", 2), ("Q2", 1), ("Q3", 1)):
            self.decision(question_id).write_text(PENDING.format(id=question_id, revision=revision) + "- subject: none\n")

    def via(self, request_id, shown="ordinary", *more):
        return ("--via=line", f"--request-id={request_id}", f"--expected-class={shown}", *more)

    def assert_nothing_written(self, before):
        self.assertEqual(self.questions.read_text(), before)
        self.assertEqual(self.calls(), [])
        self.assertNotIn("## 答覆", self.decision("Q3").read_text())

    def test_an_ordinary_question_is_answered_and_its_record_names_the_line_agent(self):
        result = self.answer(self.questions, "Q1", 2, "--select", "2", *self.via("line-1"))
        self.assertTrue(result["recorded"], result)
        record = self.decision("Q1").read_text()
        self.assertRegex(record, r"\n## 答覆（r2，經 LINE agent，[^）]+）\n")
        self.assertIn("- 來源：經 LINE agent，", record)
        self.assertIn("- 請求編號：line-1\n- 記錄：", record)
        self.assertNotIn("擁有者同意", record)
        self.assertEqual(self.board("find-answer", "--request-id=line-1")["source"], "經 LINE agent")

    def test_a_question_that_needs_consent_is_refused_without_the_owners(self):
        for lines in ("- subject: spend\n", "- subject: none\n- action: push dev abc\n", ""):
            shown = "consent" if lines else "unclassified"
            with self.subTest(shown=shown, lines=lines):
                self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + lines)
                before = self.questions.read_text()
                result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-2", shown), code=1)
                self.assertEqual((result["status"], result["consent_class"]), ("consent_required", shown))
                self.assert_nothing_written(before)

    def test_with_the_owners_consent_it_is_answered_and_the_record_says_so(self):
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + "- subject: spend\n")
        result = self.answer(self.questions, "Q3", 1, "--text", "買", *self.via("line-3", "consent", "--owner-consent"))
        self.assertTrue(result["recorded"], result)
        record = self.decision("Q3").read_text()
        self.assertIn("- 來源：經 LINE agent，", record)
        self.assertIn("- 請求編號：line-3\n- 擁有者同意：已帶同意標記（題目分類：需要同意）\n- 記錄：", record)
        submit = json.loads(self.journal().splitlines()[self.journal_line("batch-submit") - 1])
        self.assertEqual((submit["answer_via"], submit["consent_class"], submit["owner_consent"]), ("line", "consent", True))

    def test_an_unclassified_question_is_answered_with_consent_even_without_a_record(self):
        self.decision("Q3").unlink()
        result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-4", "unclassified", "--owner-consent"))
        self.assertEqual((result["status"], result["recorded"]), ("submitted", False))
        self.assertIn("sent by 經 LINE agent (request ID line-4)", self.message())

    def test_a_class_that_changed_since_it_was_shown_is_refused_either_way(self):
        before = self.questions.read_text()
        # Shown as ordinary, now needing consent: refused even with the owner's consent to hand.
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + "- subject: publish\n")
        for more in ((), ("--owner-consent",)):
            result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-5", "ordinary", *more), code=1)
            self.assertEqual((result["status"], result["consent_class"]), ("question_changed", "consent"))
            self.assertIn("consent", result["reason"])
        # Shown as needing consent, now ordinary: what the owner agreed to is not this question.
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + "- subject: none\n")
        result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-5", "consent", "--owner-consent"), code=1)
        self.assertEqual((result["status"], result["consent_class"]), ("question_changed", "ordinary"))
        self.assert_nothing_written(before)

    def test_a_question_that_changed_says_the_class_of_what_is_there_now(self):
        before = self.questions.read_text()
        # Asked again as r2 since it was shown as r1: the class of r2 comes with the refusal.
        self.decision("Q1").write_text(PENDING.format(id="Q1", revision=2) + "- subject: spend\n")
        result = self.answer(self.questions, "Q1", 1, "--select", "1", *self.via("line-7"), code=1)
        self.assertEqual((result["status"], result["consent_class"]), ("question_changed", "consent"))
        # Its text changed within the revision.
        result = self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-7"), code=1, section_hash="0" * 64)
        self.assertEqual((result["status"], result["consent_class"]), ("question_changed", "ordinary"))
        # No longer in the file: there is no class to give.
        result = self.answer(self.questions, "Q9", 1, "--text", "想法", *self.via("line-7"), code=1, section_hash="0" * 64)
        self.assertEqual((result["status"], result["consent_class"]), ("question_changed", None))
        # Another caller's refusal says nothing of a class.
        result = self.answer(self.questions, "Q1", 1, "--select", "1", "--via=morari", "--request-id=m-7", code=1)
        self.assertNotIn("consent_class", result)
        self.assert_nothing_written(before)

    def test_an_answer_is_found_only_by_the_service_that_sent_it(self):
        self.answer(self.questions, "Q1", 2, "--select", "2", *self.via("same-id"))
        self.answer(self.questions, "Q2", 1, "--select", "1", "--via=morari", "--request-id=same-id")
        self.assertEqual(self.board("find-answer", "--request-id=same-id", "--via=line")["id"], "Q1")
        self.assertEqual(self.board("find-answer", "--request-id=same-id", "--via=morari")["id"], "Q2")
        self.answer(self.questions, "Q3", 1, "--text", "想法", *self.via("line-only"))
        self.assertEqual(self.board("find-answer", "--request-id=line-only", "--via=morari"),
                         {"status": "not_found", "unreadable": []})
        self.assertEqual(self.board("find-answer", "--request-id=line-only", "--via=line")["source"], "經 LINE agent")

    def test_the_line_agent_cannot_answer_without_saying_the_class_it_was_shown(self):
        before = self.questions.read_text()
        result = self.answer(self.questions, "Q3", 1, "--text", "想法", "--via=line", "--request-id=line-6", code=1)
        self.assertEqual(result["status"], "error")
        self.assertIn("class", result["reason"])
        self.assert_nothing_written(before)

    def test_other_callers_are_not_asked_for_a_class(self):
        self.decision("Q3").write_text(PENDING.format(id="Q3", revision=1) + "- subject: spend\n")
        self.assertTrue(self.answer(self.questions, "Q3", 1, "--text", "買", "--via=morari", "--request-id=m-1")["recorded"])
        self.assertTrue(self.answer(self.questions, "Q2", 1, "--select", "1")["recorded"])


if __name__ == "__main__":
    unittest.main()
