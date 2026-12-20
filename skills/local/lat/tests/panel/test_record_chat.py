"""`question record-chat` records a chat answer like a panel answer. Disposable files only."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[2] / "herdr-panel/lat_panel.py"


class RecordChatTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.questions = self.root / ".lat/questions/orch.md"
        self.questions.parent.mkdir(parents=True)
        self.questions.write_text("## 要合併到 dev 嗎？\nD1 · r1 · 待答\n\n- A. 合併\n- B. 先不合併\n\n"
                                  "答覆：\n\n- [ ] 送出\n")
        self.decisions = self.root / ".lat/decisions"
        self.decisions.mkdir()
        self.record = self.decisions / "D1.md"
        self.record.write_text("# D1 要合併到 dev 嗎？\n\n- status: pending\n- version: r1\n")
        self.env = dict(os.environ, HERDR_WORKSPACE_ID="", XDG_CONFIG_HOME=str(self.root / "config"),
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / "plugin-config"),
                        HERDR_PLUGIN_STATE_DIR=str(self.root / "plugin-state"))

    def cli(self, *args):
        return subprocess.run([sys.executable, str(MODULE), *map(str, args)], text=True,
                              capture_output=True, env=self.env, cwd=self.root)

    def record_chat(self, text="A，先不推送", source="session s-1 第 3 則", key="D1"):
        return self.cli("question", "record-chat", "--questions", self.questions, "--decisions",
                        self.decisions, "--id", key, "--text", text, "--source", source)

    def board_status(self):
        return json.loads(self.cli("board", "questions", "--questions", self.questions).stdout)["questions"][0]["status"]

    def test_chat_answer_is_recorded_like_a_panel_answer(self):
        result = self.record_chat(text="A，先不推送\n- status: pending")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["status"], "answered")
        text = self.record.read_text()
        self.assertIn("- status: answered\n", text)
        self.assertRegex(text, (
            r"\n\n## 答覆（r1，聊天，[0-9T:+-]+）\n\n- 題目：D1 r1\n"
            r"- 答覆：A，先不推送\n  - status: pending\n"
            r"- 來源：聊天，session s-1 第 3 則，section_sha256 [0-9a-f]{64}\n"
            r"- 記錄：由 question record-chat 記錄；答覆的意思與核准範圍由主控判斷後補寫\n\Z"))
        self.assertEqual(self.board_status(), "recorded")
        self.record.write_text(text.replace("- status: answered", "- status: pending", 1))
        self.assertIn("already recorded", self.record_chat().stderr)

    def test_delegated_decision_is_recorded_without_a_question(self):
        record = self.decisions / "D2.md"
        record.write_text("# D2 按鈕文字\n\n- status: assumed\n- version: r1\n")
        result = self.record_chat(text="推翻：改叫 SignIn", key="D2")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("- 答覆：推翻：改叫 SignIn\n- 來源：聊天，session s-1 第 3 則（回顧項目）\n", record.read_text())

    def test_refusals_change_nothing(self):
        original = self.record.read_text()
        for change, given, reason in (
                (("pending", "approved"), {}, "not pending"),
                (("version: r1", "version: r2"), {}, "decision record is at r2"),
                (("", ""), dict(text="  "), "--text"), (("", ""), dict(source=" "), "--source")):
            with self.subTest(reason):
                self.record.write_text(original.replace(*change) if change[0] else original)
                before = self.record.read_text(), self.questions.read_text()
                result = self.record_chat(**given)
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)
                self.assertEqual((self.record.read_text(), self.questions.read_text()), before)

    def test_a_failed_mark_undoes_both_files_so_a_retry_records(self):
        spec = importlib.util.spec_from_file_location("lat_panel_record_chat", MODULE)
        panel = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(panel)
        import questions
        original, before = questions._append_journal, (self.record.read_text(), self.questions.read_text())

        def refuse_mark(*args, **kwargs):
            if kwargs.get("kind") == "set-status":
                raise OSError("disk full")
            return original(*args, **kwargs)

        with patch.object(questions, "_append_journal", refuse_mark), self.assertRaises(OSError):
            panel.record_chat_answer(self.questions, self.decisions, "D1", "A", "s-1")
        self.assertEqual((self.record.read_text(), self.questions.read_text()), before)
        self.assertEqual(self.record_chat().returncode, 0)


if __name__ == "__main__":
    unittest.main()
