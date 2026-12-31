"""The helper's board commands: listing, answering and notifying. HCOM is stubbed, files are disposable."""
import asyncio
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from agent_writes import mark_recorded, questions as questions_module, write_question, write_session


MODULE = Path(__file__).resolve().parents[2] / "herdr-panel/lat_panel.py"
HAS_TEXTUAL = importlib.util.find_spec("textual") is not None

HCOM_SHIM = """#!/usr/bin/env python3
import json, os, pathlib, sys
root = pathlib.Path(os.environ["LAT_TEST_HCOM_DIR"])
if sys.argv[1] == "list":
    if sys.argv[2:] != ["--json"]:
        sys.exit("unexpected list arguments")
    print((root / "agents.json").read_text())
    sys.exit()
with (root / "calls.jsonl").open("a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
target = sys.argv[2].removeprefix("@")
listed = {agent["name"] for agent in json.loads((root / "agents.json").read_text())}
if (root / "mode").read_text().strip() == "deliver" and target in listed:
    print(json.dumps({"delivered_to": [target]}))
else:
    print(f"Error: No active agent for @{target}", file=sys.stderr)
    sys.exit(1)
"""

SINGLE = (
    "## 正式版要怎麼併入？\nQ1 · r2 · 待答\n\n"
    "審查和驗收都通過了。\n\n"
    "A. 合併到 dev，不推送（建議）\n   本機會與 dev 一致。\n"
    "C. 先不合併\n\n"
    "➡️ A：先讓本機版本一致。\n\n"
    "答覆：\n\n- [ ] 送出\n"
)
MULTI = (
    "## 要開哪些功能？\nQ2 · r1 · 待答\n\n選所有需要的。\n\n"
    "- [ ] 主控綁定\n  綁定 tab。\n- [ ] 封存\n- [ ] 通知（建議）\n\n"
    "答覆：\n\n- [ ] 送出\n"
)
TEXT = "## 還有什麼想法？\nQ3 · r1 · 待答\n\n請自由回答。\n\n答覆：\n\n- [ ] 送出\n"
OTHER = (
    "## 要用哪個名稱？\nQ4 · r1 · 待答\n\n"
    "A. 看板\n   沿用草稿的名稱。\nB. 儀表板\n\n"
    "答覆：\n\n- [ ] 送出\n"
)
RECORDED = (
    "## 舊題目\nQ0 · r1 · 已記錄 · 2026-10-02T09:00:00+00:00\n\n"
    "A. Done\n\n答覆：A. Done\n\n- [x] 送出\n"
)
FOUR_KINDS = "\n".join((SINGLE, MULTI, TEXT, OTHER))
# One answer per question kind, as the board passes them.
FOUR_ANSWERS = (
    ("Q1", 2, ("--select", "2")),
    ("Q2", 1, ("--select", "3", "--select", "1")),
    ("Q3", 1, ("--text", "想法")),
    ("Q4", 1, ("--text", "ab\ncd", "--note", "why\nmore")),
)
FOUR_ANSWERED = (
    FOUR_KINDS
    .replace("答覆：\n\n- [ ] 送出", "答覆：C. 先不合併\n\n- [x] 送出", 1)
    .replace("答覆：\n\n- [ ] 送出", "答覆：通知；主控綁定\n\n- [x] 送出", 1)
    .replace("答覆：\n\n- [ ] 送出", "答覆：想法\n\n- [x] 送出", 1)
    .replace("答覆：\n\n- [ ] 送出", "答覆：其他：ab\ncd\n備註：why\nmore\n\n- [x] 送出", 1)
)


def load_module():
    spec = importlib.util.spec_from_file_location("lat_panel_board", MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class BoardCli:
    """Run the helper's commands the way the board does and read their JSON."""

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(MODULE), *map(str, args)],
            text=True, capture_output=True, env=self.env, cwd=self.root,
        )

    def board(self, *args, code=0):
        result = self.run_cli("board", *args)
        self.assertEqual(result.returncode, code, result.stderr + result.stdout)
        return json.loads(result.stdout)

    def section_hash(self, questions, question_id):
        document = Path(questions).read_text()
        return next(questions_module.question_section_sha256(item)
                    for item in questions_module.parse_questions(document) if item["id"] == question_id)

    def answer(self, questions, question_id, revision, *answer, code=0, section_hash=None):
        return self.board(
            "answer", "--questions", questions, "--id", question_id, "--revision", revision,
            "--expected-section-sha256", section_hash or self.section_hash(questions, question_id),
            *answer, code=code,
        )


def listed_questions(controller):
    """A listed controller's questions without the class `board list` alone adds (test_autorecord.py)."""
    return [{key: value for key, value in item.items() if key != "consent_class"} for item in controller["questions"]]


class BoardTestCase(BoardCli, unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.config = self.root / "plugin-config"
        self.state = self.root / "plugin-state"
        self.hcom_dir = self.root / "hcom"
        (self.hcom_dir / "bin").mkdir(parents=True)
        shim = self.hcom_dir / "bin/hcom"
        shim.write_text(HCOM_SHIM)
        shim.chmod(0o755)
        self.set_hcom("deliver")
        self.agents = []
        self.env = dict(
            os.environ,
            PATH=f"{self.hcom_dir / 'bin'}:{os.environ['PATH']}",
            LAT_TEST_HCOM_DIR=str(self.hcom_dir),
            HERDR_PLUGIN_CONFIG_DIR=str(self.config),
            HERDR_PLUGIN_STATE_DIR=str(self.state),
            # An answer refreshes the bound pane's sidebar; outside Herdr it skips it.
            HERDR_WORKSPACE_ID="",
            XDG_CONFIG_HOME=str(self.root / "xdg-config"), XDG_STATE_HOME=str(self.root / "xdg-state"),
        )
        for name in ("XDG_STATE_HOME", "XDG_CONFIG_HOME"):
            patcher = patch.dict(os.environ, {name: self.env[name]})
            patcher.start()
            self.addCleanup(patcher.stop)
        self.core = load_module()
        self.questions = self.bind("ctl-a", "s-a", "project-a")
        self.questions.write_text(FOUR_KINDS)

    def bind(self, name, session, project):
        workspace = self.root / project
        (workspace / ".lat").mkdir(parents=True, exist_ok=True)
        binding, _ = self.core.bind_controller(
            name, "claude", session, workspace, "ws-1", f"tab-{session}", f"pane-{session}",
            config_dir=self.config,
        )
        questions = Path(binding["questions_path"])
        questions.parent.mkdir(exist_ok=True)
        write_session(self.env["XDG_STATE_HOME"], workspace, session, name)
        # Old-format records: no session, and no status, so an answer stays submitted.
        decisions = workspace / ".lat/decisions"
        decisions.mkdir(exist_ok=True)
        for question_id in ("Q1", "Q2", "Q3", "Q4"):
            if not (decisions / f"{question_id}.md").exists():
                (decisions / f"{question_id}.md").write_text(f"# {question_id}\n")
        self.list_agents(*self.agents, dict(name=name, tool="claude", session_id=session, status="listening"))
        return questions

    def list_agents(self, *agents):
        """What hcom lists now."""
        self.agents = list(agents)
        (self.hcom_dir / "agents.json").write_text(json.dumps(self.agents))

    def set_hcom(self, mode):
        (self.hcom_dir / "mode").write_text(mode)

    def calls(self):
        log = self.hcom_dir / "calls.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def journal(self):
        path = self.questions.parents[1] / "panel-journal.jsonl"
        return path.read_text() if path.exists() else ""

    def pending(self, questions=None):
        return self.core.notification_is_pending(questions or self.questions, state_dir=self.state)


class ListTests(BoardTestCase):
    def test_list_gives_every_bound_controller_with_each_current_question(self):
        self.questions.write_text("\n".join((
            SINGLE,
            MULTI.replace("答覆：\n", "答覆：主控綁定；其他：再加一項\n備註：先這樣\n第二行\n"),
            TEXT.replace("答覆：\n\n- [ ]", "答覆：沒有\n\n- [x]"),
            RECORDED,
        )))
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(OTHER)
        self.core.mark_notification_pending(other, state_dir=self.state)

        first, second = self.board("list")["controllers"]

        self.assertEqual({key: value for key, value in first.items() if key != "questions"}, {
            "hcom_name": "ctl-a",
            "client": "claude",
            "session_id": "s-a",
            "workspace": str(self.root / "project-a"),
            "questions_path": str(self.root / "project-a/.lat/questions/ctl-a.md"),
            "herdr_workspace": "ws-1",
            "herdr_tab": "tab-s-a",
            "herdr_pane": "pane-s-a",
            "notification_pending": False,
            "error": None,
        })
        self.assertEqual({item["consent_class"] for item in first["questions"]}, {"unclassified"})
        self.assertEqual(listed_questions(first), [
            {
                "id": "Q1",
                "revision": 2,
                "status": "pending",
                "title": "正式版要怎麼併入？",
                "context": "審查和驗收都通過了。",
                "details": None,
                "kind": "single",
                "options": [
                    {
                        "letter": "A", "label": "合併到 dev，不推送",
                        "impact": "本機會與 dev 一致。", "recommended": True,
                    },
                    {"letter": "C", "label": "先不合併", "impact": "", "recommended": False},
                ],
                "recommendation": "➡️ A：先讓本機版本一致。",
                "answer": "",
                "note": "",
                "asked_at": None,
                "recorded_at": None,
                "section_sha256": self.section_hash(self.questions, "Q1"),
            },
            {
                "id": "Q2",
                "revision": 1,
                "status": "pending",
                "title": "要開哪些功能？",
                "context": "選所有需要的。",
                "details": None,
                "kind": "multi",
                "options": [
                    {"letter": "A", "label": "主控綁定", "impact": "綁定 tab。", "recommended": False},
                    {"letter": "B", "label": "封存", "impact": "", "recommended": False},
                    {"letter": "C", "label": "通知", "impact": "", "recommended": True},
                ],
                "recommendation": "",
                "answer": "主控綁定；其他：再加一項",
                "note": "先這樣\n第二行",
                "asked_at": None,
                "recorded_at": None,
                "section_sha256": self.section_hash(self.questions, "Q2"),
            },
            {
                "id": "Q3",
                "revision": 1,
                "status": "submitted",
                "title": "還有什麼想法？",
                "context": "請自由回答。",
                "details": None,
                "kind": "text",
                "options": [],
                "recommendation": "",
                "answer": "沒有",
                "note": "",
                "asked_at": None,
                "recorded_at": None,
                "section_sha256": self.section_hash(self.questions, "Q3"),
            },
            {
                "id": "Q0",
                "revision": 1,
                "status": "recorded",
                "title": "舊題目",
                "context": "",
                "details": None,
                "kind": "single",
                "options": [{"letter": "A", "label": "Done", "impact": "", "recommended": False}],
                "recommendation": "",
                "answer": "A. Done",
                "note": "",
                "asked_at": None,
                "recorded_at": "2026-10-02T09:00:00+00:00",
                "section_sha256": self.section_hash(self.questions, "Q0"),
            },
        ])
        self.assertEqual(second["hcom_name"], "ctl-b")
        self.assertTrue(second["notification_pending"])
        self.assertEqual([item["id"] for item in second["questions"]], ["Q4"])

    def test_unreadable_questions_file_marks_only_its_own_controller(self):
        self.questions.write_bytes(b"## Broken\nQ1 \xff\xfe")
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(TEXT)
        self.bind("ctl-c", "s-c", "project-c")  # bound, nothing asked yet

        broken, healthy, silent = self.board("list")["controllers"]

        self.assertEqual(broken["hcom_name"], "ctl-a")
        self.assertIn("utf-8", broken["error"])
        self.assertEqual(broken["questions"], [])
        self.assertIsNone(healthy["error"])
        self.assertEqual([item["id"] for item in healthy["questions"]], ["Q3"])
        self.assertIsNone(silent["error"])
        self.assertEqual(silent["questions"], [])


    def test_duplicate_question_ids_mark_only_their_own_controller(self):
        self.questions.write_text("\n".join((TEXT, TEXT)))
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(TEXT)
        broken, healthy = self.board("list")["controllers"]
        self.assertIn("duplicate question ID: Q3", broken["error"])
        self.assertEqual(broken["questions"], [])
        self.assertEqual([item["id"] for item in healthy["questions"]], ["Q3"])

    def test_multi_options_past_z_have_no_letter(self):
        options = "".join(f"- [ ] 選項{number}\n" for number in range(1, 28))
        self.questions.write_text(
            f"## 很多選項？\nQ5 · r1 · 待答\n\n{options}\n答覆：\n\n- [ ] 送出\n"
        )
        [controller] = self.board("list")["controllers"]
        letters = [option["letter"] for option in controller["questions"][0]["options"]]
        self.assertEqual(letters[24:], ["Y", "Z", ""])
        self.answer(self.questions, "Q5", 1, "--select", "27")
        self.assertIn("答覆：選項27\n\n- [x] 送出", self.questions.read_text())

    def test_list_item_options_give_the_board_their_whole_markdown_body(self):
        self.questions.write_text(
            "## 要怎麼做？\nQ6 · r1 · 待答\n\n背景。\n\n"
            "- A. 甲（建議）\n  第一段。\n\n  - 子項目\n    - 更深\n- B. 乙\n\n"
            "答覆：\n\n- [ ] 送出\n"
        )
        [controller] = self.board("list")["controllers"]
        [question] = controller["questions"]
        self.assertEqual(question["context"], "背景。")
        self.assertEqual(question["options"], [
            {"letter": "A", "label": "甲", "impact": "第一段。\n\n- 子項目\n  - 更深", "recommended": True},
            {"letter": "B", "label": "乙", "impact": "", "recommended": False},
        ])
        self.answer(self.questions, "Q6", 1, "--select", "2")
        self.assertIn("答覆：B. 乙\n\n- [x] 送出", self.questions.read_text())

    def test_journal_line_that_is_not_an_entry_does_not_break_the_list(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        with (self.questions.parents[1] / "panel-journal.jsonl").open("a") as journal:
            journal.write("[]\n")
        [controller] = self.board("list")["controllers"]
        self.assertIsNone(controller["error"])
        self.assertEqual(controller["questions"][2]["status"], "submitted")

    def test_unreadable_binding_registry_is_reported_as_json(self):
        (self.config / "bindings.json").write_text("not json")
        result = self.board("list", code=1)
        self.assertEqual(result["status"], "error")
        self.assertTrue(result["reason"])


class AnswerTests(BoardTestCase):
    def test_multi_select_takes_other_text_alone_or_after_selections(self):
        self.answer(self.questions, "Q2", 1, "--select", "2", "--text", "再加一項")
        self.assertIn("答覆：封存；其他：再加一項\n\n- [x] 送出", self.questions.read_text())
        self.questions.write_text(MULTI)
        self.answer(self.questions, "Q2", 1, "--text", "都不要")
        self.assertIn("答覆：其他：都不要\n\n- [x] 送出", self.questions.read_text())

    def test_each_question_kind_is_written_submitted_and_notified(self):
        for question_id, revision, answer in FOUR_ANSWERS:
            result = self.answer(self.questions, question_id, revision, *answer)
            self.assertEqual(result, {
                "status": "submitted",
                "id": question_id,
                "revision": revision,
                "section_sha256": self.section_hash(self.questions, question_id),
                # The old-format record has no status, so the answer stays submitted.
                "recorded": False,
                "record_reason": "decision record status unreadable: 沒有狀態行（- status:）",
                "notified": True,
            })
        self.assertEqual(self.questions.read_text(), FOUR_ANSWERED)
        self.assertEqual(
            [call[:7] for call in self.calls()],
            [["send", "@ctl-a", "--from", "lat-panel", "--intent", "inform", "--json"]] * 4,
        )
        self.assertFalse(self.pending())

    def assert_refused(self, status, question_id, revision, *answer, section_hash=None):
        before = self.questions.read_bytes()
        journal = self.journal()
        result = self.answer(
            self.questions, question_id, revision, *answer, code=1, section_hash=section_hash,
        )
        self.assertEqual(result["status"], status)
        self.assertTrue(result["reason"])
        self.assertEqual(self.questions.read_bytes(), before)
        self.assertEqual(self.journal(), journal)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.pending())

    def test_stale_revision_or_section_hash_is_refused_without_writing(self):
        loaded = self.section_hash(self.questions, "Q1")
        self.assert_refused("question_changed", "Q1", 1, "--select", "1")
        self.assert_refused("question_changed", "Q9", 1, "--select", "1", section_hash=loaded)
        # The controller rewrites the impact line after the board loaded the question.
        self.questions.write_text(FOUR_KINDS.replace("本機會與 dev 一致。", "本機會更新。"))
        self.assert_refused("question_changed", "Q1", 2, "--select", "1", section_hash=loaded)

    def test_question_that_is_not_waiting_for_an_answer_is_refused(self):
        self.questions.write_text("\n".join((
            TEXT.replace("答覆：\n\n- [ ]", "答覆：沒有\n\n- [x]"), RECORDED,
        )))
        self.assert_refused("not_pending", "Q3", 1, "--text", "改答案")
        self.assert_refused("not_pending", "Q0", 1, "--select", "1")

    def test_answer_that_does_not_fit_the_question_kind_is_refused(self):
        for question_id, revision, answer in (
            ("Q1", 2, ()),
            ("Q1", 2, ("--select", "1", "--select", "2")),
            ("Q1", 2, ("--select", "3")),
            ("Q1", 2, ("--select", "0")),
            ("Q1", 2, ("--select", "1", "--text", "也要這個")),
            ("Q1", 2, ("--text", "   ")),
            ("Q1", 2, ("--note", "只有備註")),
            ("Q2", 1, ()),
            ("Q2", 1, ("--select", "1", "--select", "1")),
            ("Q2", 1, ("--select", "4")),
            ("Q3", 1, ()),
            ("Q3", 1, ("--select", "1")),
            ("Q3", 1, ("--text", "\n")),
            ("Q3", 1, ("--text", "好\n- [x] 送出")),
            ("Q3", 1, ("--text", "好", "--note", "看這裡\n## Forged\nQ9 · r1 · 待答")),
            ("Q3", 1, ("--text", "備註：只有備註")),
        ):
            with self.subTest(question_id=question_id, answer=answer):
                self.assert_refused("invalid_answer", question_id, revision, *answer)

    def test_unexpected_failure_is_reported_as_json_without_writing(self):
        self.questions.write_text("## Broken?\nQ1 · r1 · 待答\n\nNo answer area.\n")
        self.assert_refused("error", "Q1", 1, "--text", "好")
        # Another question appears twice: the submit step would fail after the draft write.
        self.questions.write_text("\n".join((SINGLE, TEXT, TEXT)))
        self.assert_refused("error", "Q1", 2, "--select", "1")
        missing = self.board(
            "answer", "--questions", self.root / "missing.md", "--id", "Q1", "--revision", 1,
            "--expected-section-sha256", "0" * 64, "--text", "好", code=1,
        )
        self.assertEqual(missing["status"], "error")
        self.assertIn("missing.md", missing["reason"])

    def test_answer_replaces_a_draft_left_in_the_herdr_panel(self):
        self.questions.write_text(FOUR_KINDS.replace(
            "答覆：\n\n- [ ] 送出", "答覆：A. 合併到 dev，不推送\n備註：再想想\n\n- [ ] 送出", 1,
        ))
        self.answer(self.questions, "Q1", 2, "--select", "2")
        self.assertIn("答覆：C. 先不合併\n\n- [x] 送出", self.questions.read_text())
        self.assertNotIn("再想想", self.questions.read_text())


class NotificationTests(BoardTestCase):
    def test_failed_notification_keeps_the_answer_and_one_resend_delivers_it(self):
        self.set_hcom("offline")
        result = self.answer(self.questions, "Q3", 1, "--text", "想法")
        self.assertEqual(result["status"], "submitted")
        self.assertFalse(result["notified"])
        self.assertIn("No active agent for @ctl-a", result["reason"])
        self.assertIn("答覆：想法\n\n- [x] 送出", self.questions.read_text())
        self.assertTrue(self.pending())
        [controller] = self.board("list")["controllers"]
        self.assertTrue(controller["notification_pending"])
        self.assertEqual(controller["questions"][2]["status"], "submitted")

        written = self.questions.read_bytes()
        journal = self.journal()
        failed = self.board("notify", "--questions", self.questions, code=1)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("No active agent for @ctl-a", failed["reason"])
        self.assertTrue(self.pending())

        self.set_hcom("deliver")
        calls = len(self.calls())
        self.assertEqual(
            self.board("notify", "--questions", self.questions), {"status": "delivered"}
        )
        self.assertEqual(len(self.calls()), calls + 1)
        self.assertEqual(self.calls()[-1][:4], ["send", "@ctl-a", "--from", "lat-panel"])
        self.assertFalse(self.pending())
        self.assertEqual(
            self.board("notify", "--questions", self.questions), {"status": "no_pending"}
        )
        self.assertEqual(len(self.calls()), calls + 1)
        self.assertEqual(self.questions.read_bytes(), written)
        self.assertEqual(self.journal(), journal)

    def test_answer_reaches_the_controller_under_the_name_it_has_now(self):
        stranger = dict(name="ctl-a", tool="claude", session_id="stranger", status="listening")
        for number, agents in enumerate(([], [stranger])):
            with self.subTest(taken=bool(agents)):
                self.list_agents(*agents, dict(name="renamed", tool="claude", session_id="s-a", status="listening"))
                question = ("Q3", "Q4")[number]
                self.assertTrue(self.answer(self.questions, question, 1, "--text", "想法")["notified"])
                self.assertEqual(self.calls()[-1][1], "@renamed")

    def test_answer_reaches_an_agy_controller_hcom_lists_without_a_session(self):
        next(Path(self.env["XDG_STATE_HOME"]).glob("lat2/sessions/claude-s-a.json")).unlink()
        write_session(self.env["XDG_STATE_HOME"], self.root / "project-a", "s-a", "ctl-a", client="agy")
        self.core.bind_controller("ctl-a", "agy", "s-a", self.root / "project-a", "ws-1", "tab-1", "pane-1",
                                  config_dir=self.config)
        self.list_agents(
            dict(name="between", tool="antigravity", session_id="", status="inactive",
                 transcript_path="/h/brain/s-a/.system_generated/logs/transcript_full.jsonl"),
            dict(name="renamed", tool="antigravity", session_id=None, status="listening",
                 transcript_path="/h/brain/s-a/.system_generated/logs/transcript_full.jsonl"))
        self.assertTrue(self.answer(self.questions, "Q3", 1, "--text", "想法")["notified"])
        self.assertEqual(self.calls()[-1][1], "@renamed")

    def test_answer_is_never_sent_to_another_session_under_the_old_name(self):
        for tool, session in (("claude", "stranger"), ("codex", "s-a")):
            with self.subTest(tool=tool):
                self.list_agents(dict(name="ctl-a", tool=tool, session_id=session, status="listening"))
                self.questions.write_text(FOUR_KINDS)
                result = self.answer(self.questions, "Q3", 1, "--text", "想法")
                self.assertFalse(result["notified"])
                self.assertIn("No active agent for @ctl-a", result["reason"])
                self.assertEqual(self.calls(), [])
                self.assertTrue(self.pending())

    def test_answer_for_a_questions_file_without_a_controller_reports_the_failure(self):
        self.core.unbind_controller("s-a", config_dir=self.config)
        result = self.answer(self.questions, "Q3", 1, "--text", "想法")
        self.assertEqual(result["status"], "submitted")
        self.assertFalse(result["notified"])
        self.assertIn("no LAT controller", result["reason"])
        self.assertEqual(self.calls(), [])
        self.assertTrue(self.pending())
        failed = self.board("notify", "--questions", self.questions, code=1)
        self.assertEqual(failed["status"], "failed")

    def test_answer_is_kept_when_the_pending_notification_cannot_be_stored(self):
        self.state.write_text("")  # a file where the state directory should be
        result = self.answer(self.questions, "Q3", 1, "--text", "想法")
        self.assertEqual(result["status"], "submitted")
        self.assertFalse(result["notified"])
        self.assertTrue(result["reason"])
        self.assertIn("答覆：想法\n\n- [x] 送出", self.questions.read_text())
        self.assertEqual(self.calls(), [])

    def test_resend_reaches_only_the_controller_of_that_questions_file(self):
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(TEXT)
        self.core.mark_notification_pending(self.questions, state_dir=self.state)
        self.core.mark_notification_pending(other, state_dir=self.state)
        self.assertEqual(self.board("notify", "--questions", other), {"status": "delivered"})
        self.assertEqual([call[1] for call in self.calls()], ["@ctl-b"])
        self.assertTrue(self.pending())
        self.assertFalse(self.pending(other))


class LostNotificationTests(BoardTestCase):
    """The answer is written, but the pending notification could not be stored."""

    def setUp(self):
        super().setUp()
        self.state.write_text("")  # a file where the state directory should be
        result = self.answer(self.questions, "Q3", 1, "--text", "想法")
        self.assertEqual((result["status"], result["notified"]), ("submitted", False))
        self.assertEqual(self.calls(), [])

    def listed(self):
        [controller] = self.board("list")["controllers"]
        self.assertIsNone(controller["error"])
        return controller

    def notify(self, code=0):
        return self.board("notify", "--questions", self.questions, code=code)

    def record(self, question_id="Q3"):
        mark_recorded(self.questions, question_id)

    def test_list_says_written_and_not_notified_while_the_state_is_unusable(self):
        controller = self.listed()
        self.assertEqual(controller["questions"][2]["status"], "submitted")
        self.assertEqual(controller["questions"][2]["answer"], "想法")
        self.assertTrue(controller["notification_pending"])
        failed = self.notify(code=1)
        self.assertEqual(failed["status"], "error")
        self.assertTrue(failed["reason"])
        self.assertEqual(self.calls(), [])

    def test_resend_delivers_once_after_the_state_is_usable_again(self):
        self.state.unlink()
        written = self.questions.read_bytes()
        journal = self.journal()
        self.assertTrue(self.listed()["notification_pending"])

        self.assertEqual(self.notify(), {"status": "delivered"})

        self.assertEqual([call[:4] for call in self.calls()], [["send", "@ctl-a", "--from", "lat-panel"]])
        self.assertFalse(self.listed()["notification_pending"])
        self.assertEqual(self.notify(), {"status": "no_pending"})
        # Resending rewrote neither the answer nor the journal.
        self.assertEqual(self.questions.read_bytes(), written)
        self.assertEqual(self.journal(), journal)
        self.record()
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertFalse(self.listed()["notification_pending"])
        self.assertEqual(len(self.calls()), 1)

    def test_resend_that_failed_is_not_repeated_once_the_answer_is_recorded(self):
        self.state.unlink()
        self.set_hcom("offline")
        self.assertEqual(self.notify(code=1)["status"], "failed")
        self.set_hcom("deliver")
        self.record()
        self.assertFalse(self.listed()["notification_pending"])
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 1)

    def test_resend_that_fails_stays_pending_and_delivers_later(self):
        self.state.unlink()
        self.set_hcom("offline")
        self.assertEqual(self.notify(code=1)["status"], "failed")
        self.assertTrue(self.listed()["notification_pending"])
        self.set_hcom("deliver")
        self.assertEqual(self.notify(), {"status": "delivered"})
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 2)

    def test_answer_the_controller_already_recorded_is_not_notified(self):
        self.state.unlink()
        self.record()
        self.assertFalse(self.listed()["notification_pending"])
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertEqual(self.calls(), [])

    def test_answer_to_a_version_the_controller_replaced_is_not_notified(self):
        self.state.unlink()
        self.assertEqual(write_question(self.questions, "Q3", "## 還有什麼想法？\n\n請再想一次。\n"), 2)
        self.assertFalse(self.listed()["notification_pending"])
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertEqual(self.calls(), [])

    def test_another_controller_notified_first_does_not_hide_the_lost_notification(self):
        self.state.unlink()
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text(TEXT)
        self.assertTrue(self.answer(other, "Q3", 1, "--text", "別題")["notified"])

        first, second = self.board("list")["controllers"]
        self.assertTrue(first["notification_pending"])
        self.assertFalse(second["notification_pending"])
        self.assertEqual(self.notify(), {"status": "delivered"})
        self.assertEqual([call[1] for call in self.calls()], ["@ctl-b", "@ctl-a"])

    def test_later_answer_is_owed_its_own_notification(self):
        self.state.unlink()
        self.assertEqual(self.notify(), {"status": "delivered"})
        self.state.chmod(0o500)  # readable, but nothing new can be stored
        self.addCleanup(self.state.chmod, 0o700)
        later = self.answer(self.questions, "Q1", 2, "--select", "1")
        self.assertFalse(later["notified"])
        self.assertTrue(self.listed()["notification_pending"])
        self.state.chmod(0o700)
        self.assertTrue(self.listed()["notification_pending"])
        self.assertEqual(self.notify(), {"status": "delivered"})
        self.assertEqual(self.notify(), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 2)


class DeliveredNotificationTests(BoardTestCase):
    def test_answer_submitted_and_delivered_through_the_panel_api_is_not_pending(self):
        question = self.core.parse_questions(self.questions.read_text())[2]
        saved = self.core.write_question_answer(
            self.questions, "Q3", 1, self.core.question_section_sha256(question),
            self.core.QuestionAnswer("text", (), "想法", ""),
        )
        submitted = self.core.submit_question_answers(
            self.questions, {"Q3": (1, saved["section_sha256"])}
        )
        self.core.mark_submit_notification_pending(self.questions, submitted, state_dir=self.state)
        self.assertEqual(
            self.core.send_pending_notification(
                self.questions, state_dir=self.state, config_dir=self.config, env=self.env
            ),
            (True, "delivered", []),
        )

        [controller] = self.board("list")["controllers"]
        self.assertFalse(controller["notification_pending"])
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 1)

    def test_answer_delivered_before_deliveries_were_noted_is_not_notified_again(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        # As an earlier helper left it: the notification came and went, nothing noted the delivery.
        (self.state / "delivered-notifications.json").unlink()

        [controller] = self.board("list")["controllers"]
        self.assertFalse(controller["notification_pending"])
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 1)

    def test_delivery_record_that_cannot_be_used_costs_a_repeat_not_a_lost_notification(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        (self.state / "delivered-notifications.json").write_text('{"delivered": {}, "since": "garbage"}')
        [controller] = self.board("list")["controllers"]
        self.assertTrue(controller["notification_pending"])
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "delivered"})
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "no_pending"})

    def test_answer_lost_before_deliveries_were_noted_is_still_owed(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        (self.state / "delivered-notifications.json").unlink()
        self.state.chmod(0o500)  # readable, but nothing new can be stored
        self.addCleanup(self.state.chmod, 0o700)
        lost = self.answer(self.questions, "Q1", 2, "--select", "1")
        self.assertFalse(lost["notified"])
        self.state.chmod(0o700)

        [controller] = self.board("list")["controllers"]
        self.assertTrue(controller["notification_pending"])
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "delivered"})
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "no_pending"})
        self.assertEqual(len(self.calls()), 2)

    def test_submit_checked_outside_the_panel_is_owed_no_notification(self):
        self.questions.write_text(TEXT.replace("答覆：\n\n- [ ]", "答覆：沒有\n\n- [x]"))
        [controller] = self.board("list")["controllers"]
        self.assertFalse(controller["notification_pending"])
        self.assertEqual(self.board("notify", "--questions", self.questions), {"status": "no_pending"})
        self.assertEqual(self.calls(), [])


class QuestionsTests(BoardTestCase):
    def test_questions_of_one_file_are_listed_as_board_list_gives_them(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        [controller] = self.board("list")["controllers"]
        self.assertEqual(
            self.board("questions", "--questions", self.questions),
            {"questions": listed_questions(controller)},
        )

    def test_questions_file_of_an_unbound_controller_can_still_be_read(self):
        self.answer(self.questions, "Q3", 1, "--text", "想法")
        mark_recorded(self.questions, "Q3")
        self.core.unbind_controller("s-a", config_dir=self.config)
        before = self.questions.read_bytes()

        self.assertEqual(self.board("list"), {"controllers": []})
        questions = self.board("questions", "--questions", self.questions)["questions"]

        self.assertEqual([item["id"] for item in questions], ["Q1", "Q2", "Q3", "Q4"])
        self.assertEqual(questions[2]["status"], "recorded")
        self.assertEqual(questions[2]["answer"], "想法")
        self.assertTrue(questions[2]["recorded_at"])
        self.assertEqual(self.questions.read_bytes(), before)

    def test_missing_file_has_no_questions_and_an_unreadable_one_is_an_error(self):
        self.assertEqual(
            self.board("questions", "--questions", self.root / "missing.md"), {"questions": []}
        )
        self.questions.write_text("\n".join((TEXT, TEXT)))
        result = self.board("questions", "--questions", self.questions, code=1)
        self.assertEqual(result["status"], "error")
        self.assertIn("duplicate question ID: Q3", result["reason"])


class BranchTableTests(BoardTestCase):
    """The branch switches, standing yeses and site locks of a project with [branch_targets] (#1154)."""

    SETTINGS = """# my notes
version = 1

[actions.push]
allow = true  # left over

[actions.appearance]
allow = true

[sites.shared]
url = "https://shared.example"
deploy = "true {commit}"
rollback = "true {commit}"

[sites.prod]
url = "https://prod.example"
production = true
deploy = "true {commit}"
rollback = "true {commit}"

[branch_targets.dev]
auto_merge = true  # fast lane
auto_push = false
auto_deploy = true
site = "shared"
require_full_suite = false
always = [
  {action = "push", kinds = ["allow-false"], source = "D1", at = "2026-12-24T00:00:00+00:00"},
  {action = "merge", kinds = ["no-ticket"], source = "D2", at = "2026-12-24T00:00:00+00:00"},
  {action = "push", kinds = ["allow-false"], source = "D0", at = "2026-12-20T00:00:00+00:00", closed_at = "2026-12-21T00:00:00+00:00"},
]

[branch_targets.preview]
auto_merge = true
auto_push = true
auto_deploy = false
site = "shared"
require_full_suite = true

[branch_targets.main]
auto_merge = false
auto_push = false
auto_deploy = false
"""

    def setUp(self):
        super().setUp()
        self.project = self.root / "project-a"
        subprocess.run(["git", "init", "-q", "-b", "dev", self.project], check=True)
        self.env["LAT_BOARD_STATE_DIR"] = str(self.root / "board-state")
        self.file = self.project / ".lat/preauth.toml"
        self.file.write_text(self.SETTINGS)
        self.locks = self.project / ".lat/site-locks.json"

    def read(self):
        return self.board("preauth-read", "--workspace", self.project)

    def write(self, changes, sha=None, code=0, layer="project"):
        sha = sha or self.read()["layers"][layer]["sha256"]
        return self.board("preauth-write", "--layer", layer, "--workspace", self.project,
                          "--expected-sha256", sha, "--changes", json.dumps(changes), code=code)

    def operate(self, code=0, **changes):
        """A lock operation, which names no settings file."""
        return self.board("preauth-write", "--layer=project", "--workspace", self.project,
                          "--changes", json.dumps(changes), code=code)

    def lock(self, **sites):
        entry = dict(status="locked", branch="preview", commit="a" * 40, revision=7,
                     locked_at="2026-12-30T00:00:00+00:00", locked_by="luna")
        self.locks.write_text(json.dumps({
            name: dict(entry, site=name, **value) if isinstance(value, dict) else value
            for name, value in sites.items()}))

    def test_read_gives_the_branch_table_and_leaves_other_projects_as_they_were(self):
        self.lock(shared={})
        found = self.read()
        self.assertEqual((found["schema_mode"], found["problems"]), ("branch_targets", []))
        layer = found["layers"]["project"]
        self.assertEqual(layer["sites"], {"shared": {"url": "https://shared.example", "production": False},
                                          "prod": {"url": "https://prod.example", "production": True}})
        dev, main = layer["branch_targets"]["dev"], layer["branch_targets"]["main"]
        self.assertEqual({key: dev[key] for key in ("site", "require_full_suite", "auto_merge", "auto_push",
                                                    "auto_deploy", "push_always_asks")},
                         dict(site="shared", require_full_suite=False, auto_merge=True, auto_push=False,
                              auto_deploy=True, push_always_asks=False))
        self.assertEqual([(entry["action"], entry["source"], entry["in_effect"]) for entry in dev["always"]],
                         [("push", "D1", True), ("merge", "D2", True)])
        self.assertEqual((main["site"], main["push_always_asks"]), (None, True))
        self.assertEqual(list(found["site_locks"]["sites"]), ["shared"])
        self.assertEqual(found["site_locks"]["sites"]["shared"]["revision"], 7)
        self.file.write_text("[actions.push]\nallow = true\n")
        old = self.read()
        self.assertEqual((old["schema_mode"], old["site_locks"]), ("legacy", None))
        self.assertNotIn("branch_targets", old["layers"]["project"])

    def test_a_switch_changes_only_its_line_and_off_ends_that_standing_yes(self):
        self.write({"branch_targets": {"preview": {"auto_deploy": True}}})
        text = self.file.read_text()
        rest = "\n".join(line for line in text.splitlines() if not line.startswith("source = \"board:"))
        self.assertEqual(rest + "\n", self.SETTINGS.replace(
            'auto_push = true\nauto_deploy = false', 'auto_push = true\nauto_deploy = true'))
        # Off already: pressing it again still ends the yes that let the push through.
        done = self.write({"branch_targets": {"dev": {"auto_push": False}}})
        rows = done["settings"]["layers"]["project"]["branch_targets"]
        self.assertEqual([entry["source"] for entry in rows["dev"]["always"]], ["D2"])
        self.assertIn("# my notes", self.file.read_text())
        self.write({"close_branch_always": {"branch": "dev", "action": "merge"}})
        self.assertEqual(self.read()["layers"]["project"]["branch_targets"]["dev"]["always"], [])
        self.assertTrue(self.read()["layers"]["project"]["branch_targets"]["dev"]["auto_merge"])

    def test_a_switch_the_branch_cannot_have_or_an_older_read_writes_nothing(self):
        for changes in ({"branch_targets": {"main": {"auto_push": True}}},
                        {"branch_targets": {"main": {"auto_deploy": True}}},
                        {"branch_targets": {"new": {"auto_merge": True}}},
                        {"branch_targets": {"dev": {"auto_merge": "yes"}}},
                        {"branch_targets": {"dev": {"site": "prod"}}},
                        {"branch_targets": {"dev": {"auto_merge": None}}},
                        {"branch_targets": []}, {"branch_targets": {"dev": None}},
                        {"close_branch_always": {"branch": "new", "action": "push"}},
                        {"close_branch_always": {"branch": "dev"}},
                        # One bad part refuses the whole save, the good part with it.
                        *({"branch_targets": {"preview": {"auto_deploy": True}}, **bad} for bad in (
                            {"close_branch_always": None}, {"close_branch_always": []},
                            {"close_branch_always": {"branch": "dev", "action": None}},
                            {"close_branch_always": {"branch": "dev", "action": "push", "site": "shared"}},
                            {"actions": None}, {"actions": {"appearance": None}}, {"spend": None},
                            {"advisor": None}, {"unlock_site": None}, {"surprise": 1})),
                        {"actions": {"push": {"allow": False}}},
                        {"unlock_site": {"site": "shared", "expected_revision": 1},
                         "branch_targets": {"dev": {"auto_merge": False}}}):
            with self.subTest(changes):
                self.assertEqual(self.write(changes, code=1)["status"], "invalid")
                self.assertEqual(self.file.read_text(), self.SETTINGS)
        self.assertEqual(self.write({"branch_targets": {"dev": {"auto_merge": False}}}, layer="global",
                                    code=1)["status"], "invalid")
        old = self.read()["layers"]["project"]["sha256"]
        self.write({"actions": {"appearance": {"allow": False}}})
        after = self.file.read_text()
        self.assertEqual(self.write({"branch_targets": {"dev": {"auto_merge": False}}}, sha=old,
                                    code=1)["status"], "conflict")
        self.assertEqual(self.file.read_text(), after)
        self.file.write_text("[actions.push]\nallow = true\n")
        self.assertEqual(self.write({"branch_targets": {"dev": {"auto_merge": True}}}, code=1)["status"], "invalid")

    def test_several_standing_yeses_to_one_action_are_told_apart_and_end_together(self):
        entry = 'kinds = ["allow-false"], source = "{}", at = "2026-12-25T00:00:00+00:00"}},\n  '
        more = ''.join('{action = "push", ' + entry.format(source) for source in ("D14", "D14"))
        several = self.SETTINGS.replace("always = [\n  ", "always = [\n  " + more).replace(
            "[branch_targets.preview]\n", "[branch_targets.preview]\nalways = [{action = \"push\", "
            + entry.format("D9").strip().rstrip(",") + "]\n")
        for changes in ({"close_branch_always": {"branch": "dev", "action": "push"}},
                        {"branch_targets": {"dev": {"auto_push": False}}}):
            with self.subTest(changes):
                self.file.write_text(several)
                rows = self.read()["layers"]["project"]["branch_targets"]
                self.assertEqual([entry["source"] for entry in rows["dev"]["always"]], ["D14", "D14", "D1", "D2"])
                self.assertEqual(len({entry["id"] for row in rows.values() for entry in row["always"]}), 5)
                rows = self.write(changes)["settings"]["layers"]["project"]["branch_targets"]
                self.assertEqual([entry["source"] for entry in rows["dev"]["always"]], ["D2"])
                self.assertEqual([entry["source"] for entry in rows["preview"]["always"]], ["D9"])

    def test_a_write_that_cannot_be_read_back_is_not_called_unwritten(self):
        other = Path(self.env["XDG_CONFIG_HOME"]) / "lat/preauth.toml"
        other.parent.mkdir(parents=True)
        other.write_text("")
        sha = self.read()["layers"]["project"]["sha256"]
        other.chmod(0)
        self.addCleanup(other.chmod, 0o600)
        done = self.write({"branch_targets": {"dev": {"auto_push": True}}}, sha=sha, code=1)
        self.assertEqual(done["status"], "unread")
        self.assertIn("已寫入", done["reason"])
        self.assertNotIn("沒有寫入", done["reason"])
        self.assertIn("auto_push = true\nauto_deploy = true", self.file.read_text())
        # Refused before the write, it is still said to be unwritten.
        self.assertEqual(self.write({"branch_targets": {"main": {"auto_push": True}}}, code=1,
                                    sha=hashlib.sha256(self.file.read_bytes()).hexdigest())["status"], "invalid")

    def test_the_old_branch_settings_of_a_project_are_only_to_look_at(self):
        old = """[actions.merge]
allow = true
branches = ["dev"]
always = [{branch = "dev", kinds = ["no-ticket"], source = "D1", at = "2026-12-24T00:00:00+00:00"}]
"""
        self.file.write_text(old)
        for action in ("merge", "push", "deploy-test", "deploy-preview", "deploy-prod"):
            for wanted in ({"allow": False}, {"allow": None}, {"close": ["dev"]}, {"branches": ["main"]},
                           {"target": "x"}, {}):
                with self.subTest(action=action, wanted=wanted):
                    refused = self.write({"actions": {action: wanted, "appearance": {"allow": True}}}, code=1)
                    self.assertEqual(refused["status"], "invalid")
                    self.assertEqual(self.file.read_text(), old)
        self.write({"actions": {"install-host": {"allow": True}, "appearance": {"allow": False}}})
        self.assertTrue(self.file.read_text().startswith(old))
        # The defaults for such projects stay the user's to set.
        self.write({"actions": {"merge": {"allow": True, "branches": ["dev"]}}}, layer="global")

    def test_unlocking_needs_the_revision_that_is_there(self):
        self.lock(shared={}, other={})
        before = self.locks.read_bytes()
        stale = self.operate(unlock_site={"site": "shared", "expected_revision": 6}, code=1)
        self.assertEqual((stale["status"], stale["site_locks"]["sites"]["shared"]["revision"]), ("conflict", 7))
        for given in ({"site": "shared"}, {"site": "shared", "expected_revision": True},
                      {"site": "shared", "expected_revision": "7"}, None):
            self.assertEqual(self.operate(unlock_site=given, code=1)["status"], "invalid")
        self.assertEqual(self.operate(unlock_site={"site": "../x", "expected_revision": 7}, code=1)["status"],
                         "invalid")
        self.assertEqual(self.locks.read_bytes(), before)
        done = self.operate(unlock_site={"site": "shared", "expected_revision": 7})
        self.assertIsNone(done["settings"]["site_locks"]["sites"]["shared"]["status"])
        self.assertEqual(list(json.loads(self.locks.read_text())), ["other"])
        again = self.operate(unlock_site={"site": "shared", "expected_revision": 7}, code=1)
        self.assertEqual(again["status"], "conflict")
        self.assertEqual(self.file.read_text(), self.SETTINGS)

    def test_repair_and_reset_need_the_fingerprint_of_the_damaged_file(self):
        self.lock(shared="damaged", other={})
        sha = self.read()["site_locks"]["file_sha256"]
        self.assertTrue(self.read()["site_locks"]["sites"]["shared"]["corrupt"])
        self.lock(shared="damaged", other={"revision": 8})
        kept = self.locks.read_bytes()
        stale = self.operate(repair_site_lock={"site": "shared", "expected_file_sha256": sha}, code=1)
        self.assertEqual(stale["status"], "conflict")
        self.assertEqual(self.locks.read_bytes(), kept)
        self.operate(repair_site_lock={"site": "shared", "expected_file_sha256": stale["site_locks"]["file_sha256"]})
        self.assertEqual({name: entry["revision"] for name, entry in json.loads(self.locks.read_text()).items()},
                         {"other": 8})
        sound = self.read()["site_locks"]["file_sha256"]
        reset = dict(confirm=True, expected_file_sha256=sound)
        self.assertEqual(self.operate(reset_corrupt_locks=reset, code=1)["status"], "conflict")
        self.locks.write_text("{broken")
        stale = self.operate(reset_corrupt_locks=reset, code=1)
        self.assertEqual((stale["status"], stale["site_locks"]["file_corrupt"]), ("conflict", True))
        self.assertEqual(self.locks.read_text(), "{broken")
        reset["expected_file_sha256"] = stale["site_locks"]["file_sha256"]
        self.assertEqual(self.operate(reset_corrupt_locks=dict(reset, confirm=False), code=1)["status"], "invalid")
        done = self.operate(reset_corrupt_locks=reset)
        self.assertFalse(done["settings"]["site_locks"]["file_corrupt"])
        [backup] = self.locks.parent.glob("site-locks.json.corrupt.*")
        self.assertEqual(backup.read_text(), "{broken")


class AnsweredTests(BoardTestCase):
    def archive(self, questions=None):
        questions = questions or self.questions
        return questions.with_name(f"{questions.stem}-archive.md")

    def test_answered_questions_come_from_the_file_and_its_archive(self):
        self.questions.write_text("\n".join((RECORDED, SINGLE)))
        older = RECORDED.replace("舊題目", "封存的題目").replace("Q0", "Q8")
        self.archive().write_text(older)

        [entry] = self.board("answered", "--questions", self.questions)["files"]

        self.assertEqual(entry["questions_path"], str(self.questions))
        self.assertIsNone(entry["error"])
        self.assertEqual([item["id"] for item in entry["questions"]], ["Q8", "Q0"])
        self.assertEqual(entry["questions"][1], listed_questions(self.board("list")["controllers"][0])[0])
        self.assertEqual(entry["questions"][0]["answer"], "A. Done")
        self.assertEqual(entry["questions"][0]["recorded_at"], "2026-10-02T09:00:00+00:00")

    def test_latest_section_of_an_id_wins_and_only_an_answered_recorded_one_is_listed(self):
        unanswered = "## 沒答就記錄\nQ7 · r1 · 已記錄 · 2026-10-02T09:00:00+00:00\n\n答覆：\n\n- [x] 送出\n"
        again = RECORDED.replace("答覆：A. Done", "答覆：A. Done\n備註：第二次").replace("Q0 · r1", "Q0 · r2")
        # Q0 was archived twice; Q1 was answered, archived, then asked again and waits.
        self.archive().write_text("\n".join((RECORDED, again, RECORDED.replace("Q0", "Q1"), unanswered)))
        self.questions.write_text(SINGLE)

        [entry] = self.board("answered", "--questions", self.questions)["files"]

        self.assertEqual([(item["id"], item["revision"], item["note"]) for item in entry["questions"]], [("Q0", 2, "第二次")])

    def test_each_file_is_read_on_its_own(self):
        other = self.bind("ctl-b", "s-b", "project-b")
        other.write_text("\n".join((RECORDED, RECORDED)))
        self.questions.write_text(RECORDED)
        missing = self.root / "project-c/.lat/questions/gone.md"

        files = self.board(
            "answered", f"--questions={self.questions}", f"--questions={other}", f"--questions={missing}"
        )["files"]

        self.assertEqual([len(entry["questions"]) for entry in files], [1, 1, 0])
        self.assertEqual([entry["error"] for entry in files], [None, None, None])
        other.write_bytes(b"\xff")
        broken = self.board("answered", f"--questions={self.questions}", f"--questions={other}")["files"]
        self.assertEqual(len(broken[0]["questions"]), 1)
        self.assertTrue(broken[1]["error"])
        self.assertEqual(broken[1]["questions"], [])

    def test_an_unbound_controllers_file_is_found_from_its_workspace_and_name(self):
        other = self.bind("Ctl.B", "s-b", "project-b")
        self.archive(other).write_text(RECORDED)
        self.core.unbind_controller("s-b", config_dir=self.config)
        workspace = self.root / "project-b"

        files = self.board(
            "answered", f"--workspace={workspace}", "--hcom-name=Ctl.B",
            f"--workspace={workspace}", "--hcom-name=--",
        )["files"]

        self.assertEqual(files[0]["questions_path"], str(other))
        self.assertEqual((files[0]["workspace"], files[0]["hcom_name"]), (str(workspace), "Ctl.B"))
        self.assertEqual([item["id"] for item in files[0]["questions"]], ["Q0"])
        self.assertIsNone(files[1]["questions_path"])
        self.assertTrue(files[1]["error"])
        unpaired = self.board("answered", f"--workspace={workspace}", code=1)
        self.assertEqual(unpaired["status"], "error")


if HAS_TEXTUAL:
    from test_selector import SelectorTestCase

    class HerdrPanelComparisonTests(BoardCli, SelectorTestCase):
        async def test_board_answers_leave_the_same_file_as_the_herdr_panel(self):
            self.env = dict(os.environ)
            self.questions.write_text(FOUR_KINDS)
            app = self.make_app()
            async with app.run_test() as pilot:
                await self.press(
                    pilot, "2", "right", "3", "1", "right", *"想法", "escape", "right",
                    "3", *"ab", "enter", *"cd", "escape", "tab", *"why", "enter", *"more",
                    "escape", "right", "enter",
                )
                await self.settle(app, pilot)

            binding, _ = self.core.bind_controller(
                "ctl-b", "claude", "s-b", self.root / "board-project", "ws-b", "tab-b", "pane-b"
            )
            board_questions = Path(binding["questions_path"])
            board_questions.parent.mkdir(parents=True)
            board_questions.write_text(FOUR_KINDS)
            for question_id, revision, answer in FOUR_ANSWERS:
                await asyncio.to_thread(
                    self.answer, board_questions, question_id, revision, *answer
                )

            self.assertEqual(self.questions.read_text(), FOUR_ANSWERED)
            self.assertEqual(board_questions.read_bytes(), self.questions.read_bytes())


if __name__ == "__main__":
    unittest.main()
