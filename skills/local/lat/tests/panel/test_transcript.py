"""`board transcript` tests: the conversation history the LAT board shows for a controller.

The samples in fixtures/ keep the record shapes of real Claude session and Codex rollout
files, with every piece of content replaced; whatever must never reach the board is
marked SECRET.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


MODULE = Path(__file__).resolve().parents[2] / "herdr-panel/lat_panel.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
CLAUDE_SESSION = "5e1c0b7a-0000-4000-8000-00000000c1a0"
CODEX_SESSION = "01a13a73-0000-7000-8000-00000000c0de"
AGY_SESSION = "5679fef5-0000-4000-8000-0000000000a9"


def shown(item):
    """One item as the board would show it, without its time and position."""
    if item["kind"] == "tool":
        mark = "✗ " if item["error"] else ""
        return ("tool", f"{mark}{item['label']}" + (f"：{item['detail']}" if item["detail"] else ""))
    return (item["kind"], item["text"])


class TranscriptTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.claude = self.root / "claude-config"
        self.codex = self.root / "codex-home"
        self.env = dict(
            os.environ, HOME=str(self.root / "home"),
            CLAUDE_CONFIG_DIR=str(self.claude), CODEX_HOME=str(self.codex),
        )

    def transcript(self, client, session, *extra, code=0):
        result = subprocess.run(
            [sys.executable, str(MODULE), "board", "transcript", "--client", client,
             "--session-id", session, *map(str, extra)],
            text=True, capture_output=True, env=self.env,
        )
        self.assertEqual(result.returncode, code, result.stderr + result.stdout)
        return json.loads(result.stdout)

    def claude_file(self, session=CLAUDE_SESSION, root=None):
        path = (root or self.claude) / "projects/-work-demo" / f"{session}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def codex_file(self, session=CODEX_SESSION, folder="sessions/2026/10/14"):
        path = self.codex / folder / f"rollout-2026-10-14T09-00-00-{session}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        return path


class CodexResumeTests(TranscriptTestCase):
    def write_segment(self, path, texts, *, session=CODEX_SESSION, provider="openai", base=None, keep=None):
        metadata = {"id": session, "model_provider": provider, "history_mode": "paginated"}
        start = 0
        if base is not None:
            prefix = base.read_bytes().splitlines(keepends=True)[:keep]
            start = json.loads(prefix[-1])["ordinal"] + 1
            metadata["history_base"] = {"thread_id": base.stem.rsplit("_", 1)[-1] if "_" in base.stem else session,
                                        "end_ordinal_exclusive": start, "end_byte_offset": sum(map(len, prefix))}
        records = [{"type": "session_meta", "ordinal": start, "payload": metadata}]
        for index, text in enumerate(texts):
            records.append({"timestamp": f"2026-10-14T09:{index:02}:00.000Z", "ordinal": start + index + 1, "type": "event_msg",
                            "payload": {"type": "item_completed", "item": {
                                "type": "UserMessage" if index % 2 == 0 else "AgentMessage",
                                "content": [{"type": "text", "text": text}]}}})
        path.write_text("".join(json.dumps(record) + "\n" for record in records))

    def resumed_file(self):
        original = self.codex_file()
        return original.with_name(original.stem.replace("09-00-00", "10-00-00") +
                                  "_01a13a74-0000-7000-8000-00000000c0de.jsonl")

    def test_resumed_latest_messages_keep_original_history_and_page_cursors(self):
        original = self.codex_file()
        self.write_segment(original, ["original user", "original reply", "withdrawn user", "withdrawn reply"])
        self.assertEqual([item["text"] for item in self.transcript("codex", CODEX_SESSION)["items"]],
                         ["original user", "original reply", "withdrawn user", "withdrawn reply"])
        resumed = self.resumed_file()
        resumed_texts = [f"resumed history {index}" for index in range(48)] + ["resumed user", "resumed reply"]
        self.write_segment(resumed, resumed_texts, base=original, keep=3)
        page = self.transcript("codex", CODEX_SESSION)
        self.assertEqual([item["text"] for item in page["items"]], resumed_texts)
        self.assertEqual(page["path"], str(resumed))
        self.assertEqual(page["before"], 2)
        earlier = self.transcript("codex", CODEX_SESSION, "--before", page["before"])
        self.assertEqual([item["text"] for item in earlier["items"]], ["original user", "original reply"])
        self.assertEqual([item["seq"] for item in earlier["items"] + page["items"]], list(range(52)))

    def test_nested_rewind_resolves_rollout_id_and_never_revives_discarded_pages(self):
        original = self.codex_file()
        retained = [f"retained {i}" for i in range(55)]
        self.write_segment(original, retained + ["discarded original prompt", "discarded original reply"])
        first = self.resumed_file()
        self.write_segment(first, ["edited prompt", "edited reply", "discarded next prompt", "discarded next reply"],
                           base=original, keep=56)
        second = first.with_name(first.name.replace("10-00-00", "11-00-00").replace("01a13a74", "01a13a75"))
        self.write_segment(second, ["edited next prompt", "edited next reply"], base=first, keep=3)
        page = self.transcript("codex", CODEX_SESSION)
        items = page["items"]
        while page["before"] is not None:
            page = self.transcript("codex", CODEX_SESSION, "--before", page["before"])
            items = page["items"] + items
        self.assertEqual([item["text"] for item in items],
                         retained + ["edited prompt", "edited reply", "edited next prompt", "edited next reply"])
        self.assertEqual([item["seq"] for item in items], list(range(59)))

    def test_invalid_history_sources_fail_instead_of_showing_a_discarded_branch(self):
        original = self.codex_file()
        self.write_segment(original, ["retained", "withdrawn"])
        resumed = self.resumed_file()
        self.write_segment(resumed, ["edited"], base=original, keep=2)
        good = resumed.read_text().splitlines()
        meta = json.loads(good[0])
        base = meta["payload"]["history_base"]
        cases = [
            {**base, "thread_id": CLAUDE_SESSION},
            {**base, "thread_id": resumed.stem.rsplit("_", 1)[1]},
            {**base, "end_byte_offset": base["end_byte_offset"] - 1},
            {**base, "end_byte_offset": 10**30},
            {**base, "end_ordinal_exclusive": 99},
            {**base, "end_byte_offset": True},
        ]
        for invalid in cases:
            with self.subTest(invalid=invalid):
                meta["payload"]["history_base"] = invalid
                resumed.write_text(json.dumps(meta) + "\n" + "\n".join(good[1:]) + "\n")
                page = self.transcript("codex", CODEX_SESSION, code=1)
                self.assertEqual(page["status"], "error")
                self.assertNotIn("items", page)

    def test_resumed_metadata_must_match_even_when_the_filename_matches(self):
        self.write_segment(self.codex_file(), ["original"])
        resumed = self.resumed_file()
        self.write_segment(resumed, ["other session"], session=CLAUDE_SESSION)
        self.assertEqual([item["text"] for item in self.transcript("codex", CODEX_SESSION)["items"]], ["original"])
        resumed.write_text('{"type":"session_meta","payload":')
        self.assertEqual([item["text"] for item in self.transcript("codex", CODEX_SESSION)["items"]], ["original"])

    def test_suffixed_only_and_archived_segments_remain_readable(self):
        resumed = self.resumed_file()
        self.write_segment(resumed, ["resumed user", "resumed reply"])
        self.assertEqual([item["text"] for item in self.transcript("codex", CODEX_SESSION)["items"]],
                         ["resumed user", "resumed reply"])
        archived = self.codex_file(folder="archived_sessions")
        self.write_segment(archived, ["archived user", "archived reply"])
        # Touching an old segment must not reorder conversation history.
        os.utime(resumed, (1, 1))
        # A self-contained latest segment without a base does not inherit a different branch.
        self.assertEqual([item["text"] for item in self.transcript("codex", CODEX_SESSION)["items"]],
                         ["resumed user", "resumed reply"])
        archived_resume = archived.with_name(resumed.name)
        resumed.rename(archived_resume)
        self.assertEqual(self.transcript("codex", CODEX_SESSION)["path"], str(archived_resume))

    def test_latest_provider_comes_from_the_resumed_segment(self):
        self.write_segment(self.codex_file(), ["original"], provider="openai")
        self.write_segment(self.resumed_file(), ["resumed"], provider="cpa")
        result = subprocess.run(
            [sys.executable, str(MODULE), "board", "provider", "--client", "codex",
             "--session-id", CODEX_SESSION], text=True, capture_output=True, env=self.env,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"status": "ok", "provider": "cpa"})

    def test_resumed_model_usage_and_permission_override_original_settings(self):
        for path, model, approval, tokens in (
            (self.codex_file(), "old-model", "on-request", 100),
            (self.resumed_file(), "resumed-model", "never", 200),
        ):
            self.write_segment(path, [model])
            records = [
                {"type": "turn_context", "timestamp": "2026-10-14T10:00:00Z", "payload": {
                    "model": model, "effort": "high", "approval_policy": approval,
                    "sandbox_policy": {"type": "workspace-write"}}},
                {"type": "event_msg", "payload": {"type": "token_count", "info": {
                    "model_context_window": 1000, "last_token_usage": {"input_tokens": tokens}}}},
            ]
            with path.open("a") as output:
                output.write("".join(json.dumps(record) + "\n" for record in records))
        page = self.transcript("codex", CODEX_SESSION)
        self.assertEqual(page["current"]["model"], "resumed-model")
        self.assertEqual(page["usage"]["context"], 20)
        self.assertEqual(page["permission"]["approval"], "never")


class ClaudeDisplayTextTests(TranscriptTestCase):
    def write_records(self, records):
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))

    def test_terminal_text_appears_in_order_and_private_thinking_stays_hidden(self):
        def thinking(text, signature):
            return {"type": "thinking", "thinking": text, "signature": signature}

        narration = base64.b64encode(b"\x08\x04\x42\x09narration").decode()
        private = base64.b64encode(b"\x08\x04\x42\x08thinking").decode()
        self.write_records([
            {"type": "assistant", "message": {"model": "claude-test", "content": [
                thinking("先檢查設定。", narration),
                {"type": "tool_use", "id": "read-1", "name": "Read", "input": {"file_path": "config.txt"}},
                thinking("private text", private),
                thinking("", narration),
                thinking("另一段進度。", "unfamiliar!"),
                {"type": "text", "text": "設定已確認。"},
            ]}, "timestamp": "2026-12-22T00:00:01Z", "effort": "high"},
            {"type": "system", "subtype": "turn_duration", "content": "hidden system record"},
            {"type": "system", "subtype": "away_summary", "content": "已確認設定。 (turn off recaps in /config)"},
            {"type": "assistant", "isApiErrorMessage": True, "message": {"model": "<synthetic>", "content": [
                {"type": "text", "text": "API Error: Service unavailable"},
            ]}},
            {"type": "assistant", "message": {"model": "<synthetic>", "content": [
                {"type": "text", "text": "No response requested."},
            ]}},
        ])

        page = self.transcript("claude", CLAUDE_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], [
            ("assistant", "先檢查設定。"),
            ("tool", "讀檔：config.txt"),
            ("assistant", "另一段進度。"),
            ("assistant", "設定已確認。"),
            ("assistant", "離開摘要\n\n已確認設定。"),
            ("assistant", "API Error: Service unavailable"),
        ])
        self.assertEqual(page["current"], {"model": "claude-test", "effort": "high", "time": "2026-12-22T00:00:01Z"})

    def test_trailing_progress_keeps_the_decision_on_its_page_and_report_on_its_reply(self):
        reports = self.root / "reports"
        reports.mkdir()
        self.env["LAT_REPORTS_DIR"] = str(reports)
        question = "選擇匯出格式。\n\nDECIDE:"
        named = f"{question} D1 r1"
        (reports / f"{CLAUDE_SESSION}.jsonl").write_text(json.dumps({
            "tag": "DECIDE", "time": "2026-12-22T00:00:04Z", "message": named,
        }) + "\n")
        records = [{"type": "user", "message": {"content": f"問題 {i}"}} for i in range(50)]
        records.extend([
            {"type": "assistant", "timestamp": "2026-12-22T00:00:01Z", "message": {
                "content": [{"type": "text", "text": question}],
            }},
            {"type": "assistant", "timestamp": "2026-12-22T00:00:02Z", "message": {
                "content": [{"type": "thinking", "thinking": text}
                            for text in [question, *(f"進度 {i}" for i in range(50))]],
            }},
            {"type": "system", "subtype": "away_summary", "content": "待選匯出格式。"},
        ])
        self.write_records(records)

        latest = self.transcript("claude", CLAUDE_SESSION)
        self.assertEqual(latest["before"], 1)
        earlier = self.transcript("claude", CLAUDE_SESSION, "--before", latest["before"])
        self.assertIsNone(earlier["before"])
        joined = earlier["items"] + latest["items"]
        self.assertEqual([item["seq"] for item in joined], list(range(103)))
        self.assertEqual([item["text"] for item in joined], [
            *(f"問題 {i}" for i in range(50)), named, question,
            *(f"進度 {i}" for i in range(50)), "離開摘要\n\n待選匯出格式。",
        ])


class ClaudeSampleTests(TranscriptTestCase):
    def setUp(self):
        super().setUp()
        shutil.copy(FIXTURES / "claude-session.jsonl", self.claude_file())
        self.page = self.transcript("claude", CLAUDE_SESSION)

    EXPECTED = [
        ("tool", "hook 提示"),
        ("user", "幫我看一下登入頁為什麼會轉圈"),
        ("assistant", "我先看登入頁的程式。"),
        ("tool", "讀檔：src/login.ts"),
        ("tool", "搜尋：spinner"),
        ("tool", "執行指令：cat …"),
        ("tool", "✗ 執行指令：npm test"),
        ("assistant", "測試失敗了，原因是逾時。\n\n我接著改設定。"),
        ("tool", "收到 hcom 通知"),
        ("tool", "寫檔：src/config.ts"),
        ("tool", "改檔：/elsewhere/other.ts"),
        ("tool", "mcp__demo__lookup"),
        ("user", "順便看一下登出"),
        ("tool", "召喚子 Agent：查登出流程"),
        ("assistant", "改好了，登出也正常。"),
        ("tool", "收到 hcom 通知"),
        ("assistant", "收到 nova 的訊息。"),
        ("user", "/copy"),
        ("user", "/lat 開新一輪"),
        ("tool", "hook 提示"),
        ("assistant", "好，開始新一輪。"),
    ]

    def test_texts_and_operations_come_in_the_order_they_happened(self):
        self.assertEqual([shown(item) for item in self.page["items"]], self.EXPECTED)
        self.assertEqual([item["seq"] for item in self.page["items"]], list(range(21)))
        self.assertIsNone(self.page["before"])
        self.assertEqual(self.page["path"], str(self.claude_file()))
        self.assertEqual(self.page["items"][1]["time"], "2026-10-14T09:00:01.000Z")

    def test_only_what_a_person_typed_is_a_user_message(self):
        users = [item["text"] for item in self.page["items"] if item["kind"] == "user"]
        # Typed, typed while the controller was busy, and slash commands; not the HCOM
        # wake-up, a task notification, a skill body, a compact summary or hook feedback.
        self.assertEqual(users, ["幫我看一下登入頁為什麼會轉圈", "順便看一下登出", "/copy", "/lat 開新一輪"])

    def test_no_content_output_sub_agent_or_broken_line_reaches_the_board(self):
        self.assertNotIn("SECRET", json.dumps(self.page, ensure_ascii=False))
        self.assertEqual(self.page["skipped"], 1)

    def test_each_text_appears_once(self):
        texts = [item["text"] for item in self.page["items"] if item["kind"] != "tool"]
        self.assertEqual(len(texts), len(set(texts)))

    def test_a_record_written_twice_is_listed_once(self):
        lines = self.claude_file().read_text().splitlines()
        self.claude_file().write_text("\n".join(lines + lines[2:6]) + "\n")
        self.assertEqual(self.transcript("claude", CLAUDE_SESSION)["items"], self.page["items"])


class CodexSampleTests(TranscriptTestCase):
    def setUp(self):
        super().setUp()
        shutil.copy(FIXTURES / "codex-rollout.jsonl", self.codex_file())
        self.page = self.transcript("codex", CODEX_SESSION)

    EXPECTED = [
        ("user", "$lat 修好匯出功能"),
        ("assistant", "我先找匯出的程式。"),
        ("tool", "執行指令：rg -n export src"),
        ("tool", "執行指令：python …"),
        ("tool", "✗ 執行指令：npm test -- " + "x" * 67 + "…"),
        ("tool", "收到 hcom 通知"),
        ("assistant", "找到了，問題在日期格式。"),
        ("tool", "改檔：src/export.ts"),
        ("tool", "改檔：a.ts 等 2 個檔案"),
        ("tool", "MCP 工具：context7.query-docs"),
        ("tool", "hook 提示"),
        ("assistant", "改好了，\n匯出正常。"),
        ("tool", "收到 lat-watch 提醒"),
        ("user", "還有一件事"),
    ]

    def test_texts_and_operations_come_in_the_order_they_happened(self):
        self.assertEqual([shown(item) for item in self.page["items"]], self.EXPECTED)
        self.assertIsNone(self.page["before"])

    def test_no_content_output_system_prompt_or_broken_line_reaches_the_board(self):
        self.assertNotIn("SECRET", json.dumps(self.page, ensure_ascii=False))
        self.assertEqual(self.page["skipped"], 1)

    def test_a_rollout_moved_to_the_archive_is_still_found(self):
        archived = self.codex_file(folder="archived_sessions")
        self.codex_file().rename(archived)
        page = self.transcript("codex", CODEX_SESSION)
        self.assertEqual(page["path"], str(archived))
        self.assertEqual(page["items"], self.page["items"])


class AgyTests(TranscriptTestCase):
    """Antigravity CLI (agy) records, in the shapes agy 1.6 writes."""

    def write(self, *steps, name="transcript_full.jsonl"):
        path = self.root / "home/.gemini/antigravity-cli/brain" / AGY_SESSION / ".system_generated/logs" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(
            step if isinstance(step, str) else json.dumps(
                {"status": "DONE", "created_at": "2026-12-18T12:20:18Z", **step}) + "\n" for step in steps))
        return path

    @staticmethod
    def system(text):
        return {"type": "SYSTEM_MESSAGE", "content":
                "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.\n\n"
                f"<SYSTEM_MESSAGE>\n{text}\n</SYSTEM_MESSAGE>"}

    INJECTED = "The following system message was injected by a PreInvocation hook:\n"

    def test_ask_question_board_answer_reads_as_a_question_with_its_answer(self):
        ask = {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "ask_question",
               "args": {"questions": [{"question": "Fruit?", "options": ["Apple", "Plum"]}]}}]}
        self.write(ask, {"type": "GENERIC", "status": "ERROR", "error":
                         'tool call denied by pre-tool hook: 使用者已在 LAT 看板作答，'
                         '請依照以下答案繼續，無須重問。看板答案：{"Fruit?": "Plum"}'},
                   ask, {"type": "GENERIC", "status": "ERROR", "error": "tool call denied by pre-tool hook: denied"})
        tools = [item for item in self.transcript("agy", AGY_SESSION)["items"] if item["kind"] == "tool"]
        self.assertEqual([(item["label"], item["detail"], item["error"]) for item in tools],
                         [("提問", "Fruit? → Plum", False), ("提問", "Fruit?", True)])

    def test_texts_and_operations_come_in_the_order_they_happened(self):
        path = self.write(
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n/lat 修好匯出\n</USER_REQUEST>\n"
                                              "<ADDITIONAL_METADATA>\nSECRET\n</ADDITIONAL_METADATA>"},
            self.system(self.INJECTED + "<hcom_system_context>\nSECRET <hcom>[request #1] a → b: x\n</hcom_system_context>"),
            {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-low", "content": "我先看。", "tool_calls": [
                {"name": "run_command", "args": {"CommandLine": "echo 'SECRET' > out.txt"}},
                {"name": "read_file", "args": {"Path": "/work/a.ts"}},
                {"name": "read_url_content", "args": {"Url": "https://example.com/a?token=SECRET#x"}},
                {"name": "manage_task", "args": {"Action": "SECRET"}}]},
            {"type": "GENERIC", "content": "SECRET", "exit_code": 0},
            {"type": "GENERIC", "status": "ERROR", "error": "SECRET"},
            {"type": "GENERIC", "content": "SECRET"},
            "not json\n",
            self.system(self.INJECTED + "## HCOM MESSAGE — SECRET\n<hcom>[inform #5] lat-panel → x: SECRET</hcom>"),
            self.system(self.INJECTED + "LAT hook: SECRET"),
            self.system("Stop hook blocked termination: SECRET"),
            self.system("[Message] sender=task-1 content=SECRET"),
            {"type": "USER_INPUT", "content": "<USER_REQUEST>\n<hcom>\n</USER_REQUEST>"},
            {"type": "USER_INPUT", "content": "<USER_REQUEST>[lat-watch] Alarm: SECRET</USER_REQUEST>"},
            {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "content": "改好了。\nDONE: 匯出正常",
             "created_at": "2026-12-18T12:30:00Z"})
        page = self.transcript("agy", AGY_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], [
            ("user", "/lat 修好匯出"),
            ("assistant", "我先看。"),
            ("tool", "執行指令：echo …"),
            ("tool", "✗ 讀檔：/work/a.ts"),
            ("tool", "讀網頁：https://example.com/a"),
            ("tool", "manage_task"),
            ("tool", "收到 hcom 通知"),
            ("tool", "hook 提示"),
            ("tool", "hook 提示"),
            ("tool", "收到 lat-watch 提醒"),
            ("assistant", "改好了。\nDONE: 匯出正常"),
        ])
        self.assertEqual([item["name"] for item in page["items"] if item.get("label") == "收到 hcom 通知"], ["lat-panel"])
        self.assertNotIn("SECRET", json.dumps(page, ensure_ascii=False))
        self.assertEqual((page["path"], page["skipped"]), (str(path), 1))
        self.assertEqual(page["current"], {"model": "gemini-4-neon", "effort": "high", "time": "2026-12-18T12:20:18Z"})
        self.assertEqual((page["usage"], page["permission"]), (None, None))

    def test_missing_shorter_and_malformed_records(self):
        self.assertEqual(self.transcript("agy", AGY_SESSION, code=1)["status"], "not_found")
        self.write({"type": "USER_INPUT", "content": "一"}, {"type": "PLANNER_RESPONSE", "content": ["SECRET"]},
                   {"type": "PLANNER_RESPONSE", "content": "二"}, name="transcript.jsonl")
        page = self.transcript("agy", AGY_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], [("user", "一"), ("assistant", "二")])
        self.assertEqual(page["skipped"], 1)

    def test_a_bare_decide_takes_the_ids_its_report_names(self):
        self.write({"type": "PLANNER_RESPONSE", "content": "## 要哪一個？\n\nDECIDE:"})
        reports = self.root / "reports"
        reports.mkdir()
        self.env["LAT_REPORTS_DIR"] = str(reports)
        (reports / f"{AGY_SESSION}.jsonl").write_text(json.dumps(dict(
            tag="DECIDE", time="2026-12-18T12:20:19Z", message="## 要哪一個？\n\nDECIDE: D3 r1")) + "\n")
        (item,) = self.transcript("agy", AGY_SESSION)["items"]
        self.assertTrue(item["text"].endswith("DECIDE: D3 r1"))


class ToolSummaryTests(TranscriptTestCase):
    def tool_line(self, name, arguments):
        record = {
            "type": "assistant", "uuid": "u-1", "cwd": "/work/demo", "timestamp": "t",
            "message": {"model": "m", "role": "assistant", "content": [
                {"type": "tool_use", "id": "tool-1", "name": name, "input": arguments},
            ]},
        }
        self.claude_file().write_text(json.dumps(record) + "\n")
        (item,) = self.transcript("claude", CLAUDE_SESSION)["items"]
        return shown(item)[1]

    def test_command_shows_its_first_line_at_80_characters(self):
        self.assertEqual(self.tool_line("Bash", {"command": "git status"}), "執行指令：git status")
        summary = self.tool_line("Bash", {"command": "echo " + "y" * 200})
        self.assertEqual(len(summary.removeprefix("執行指令：")), 80)
        self.assertTrue(summary.endswith("…"))

    def test_writing_a_file_shows_only_its_path(self):
        self.assertEqual(
            self.tool_line("Write", {"file_path": "/work/demo/a.md", "content": "SECRET"}), "寫檔：a.md",
        )
        self.assertEqual(
            self.tool_line("Edit", {"file_path": "/work/demo/b.md", "old_string": "SECRET", "new_string": "SECRET"}),
            "改檔：b.md",
        )

    def test_a_web_address_is_shown_without_its_query_string(self):
        self.assertEqual(
            self.tool_line("WebFetch", {"url": "https://example.com/a?token=SECRET#x", "prompt": "SECRET"}),
            "讀網頁：https://example.com/a",
        )

    def test_a_tool_whose_arguments_are_not_known_to_be_safe_shows_only_its_name(self):
        self.assertEqual(self.tool_line("TodoWrite", {"todos": [{"content": "SECRET"}]}), "TodoWrite")
        self.assertEqual(self.tool_line("Read", {"file_path": ["not", "a", "path"]}), "Read")


# Commands that could carry what they write, as QA and the reviewers wrote them, and what they show.
S = "QA_FILE_CONTENT_SENTINEL"
LEAKY_COMMANDS = (
    (f"printf {S} > file.txt", "printf …"),
    (f"echo {S} >> file.txt", "echo …"),
    (f"echo {S} >| file.txt", "echo …"),
    (f"printf {S} &> file.txt", "printf …"),
    (f"printf {S} 2>file.txt", "printf …"),
    (f"echo {S} | tee file.txt", "echo …"),
    (f"printf {S} | dd of=file.txt status=none", "printf …"),
    (f"cat <<'EOF' > file.txt\n{S}\nEOF", "cat …"),
    (f"python - <<'PY'  # {S}\nprint(1)\nPY", "python …"),
    (f'echo "$(printf {S} >file.txt)"', "echo …"),
    (f'echo "`printf {S} >file.txt`"', "echo …"),
    (f'printf {S} | "tee" file.txt', "printf …"),
    (f"printf {S} | /bin/dd of=file.txt", "printf …"),
    (f'printf {S} | dd "of=file.txt"', "printf …"),
    (f"printf $'{S}\\'x' >file.txt # '", "printf …"),
    (f"/usr/bin/printf {S}>file.txt", "printf …"),
    (f"LANG=C printf {S}>file.txt", "printf …"),
    # No program name can be told apart, so nothing but the label shows.
    (f"printf${{IFS}}{S}>file.txt", ""),
    (f"'printf' {S} > file.txt", ""),
    # Continued on the next line.
    (f"printf {S} \\\n> file.txt", "printf …"),
    (f"printf {S} |\ntee file.txt", "printf …"),
    # The safe side: also commands that write nothing.
    ("git log | head", "git …"),
    ("npm test 2>&1", "npm …"),
)
# Commands of only safe characters on one line show in full.
SAFE_COMMANDS = ("git status", "ls -la src/lib", "uv run pytest -q", "npm run test -- --port=7300")


class WritingCommandTests(TranscriptTestCase):
    def summaries(self, client, commands):
        if client == "claude":
            records = [{
                "type": "assistant", "uuid": f"u{index}", "timestamp": "t",
                "message": {"model": "m", "role": "assistant", "content": [
                    {"type": "tool_use", "id": f"t{index}", "name": "Bash", "input": {"command": command}},
                ]},
            } for index, command in enumerate(commands)]
            self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
            page = self.transcript("claude", CLAUDE_SESSION)
        else:
            records = [{
                "timestamp": "t", "type": "event_msg", "payload": {"type": "item_completed", "item": {
                    "type": "CommandExecution", "command": ["/bin/bash", "-lc", command], "exit_code": 0,
                }},
            } for command in commands]
            self.codex_file().write_text("".join(json.dumps(record) + "\n" for record in records))
            page = self.transcript("codex", CODEX_SESSION)
        return [item["detail"] for item in page["items"]]

    def test_a_command_that_could_carry_content_shows_at_most_its_program(self):
        for client in ("claude", "codex"):
            with self.subTest(client=client):
                shown_details = self.summaries(client, [command for command, _ in LEAKY_COMMANDS])
                self.assertEqual(shown_details, [summary for _, summary in LEAKY_COMMANDS])
                self.assertNotIn(S, json.dumps(shown_details))

    def test_a_one_line_command_of_safe_characters_shows_in_full(self):
        for client in ("claude", "codex"):
            with self.subTest(client=client):
                self.assertEqual(self.summaries(client, SAFE_COMMANDS), list(SAFE_COMMANDS))

    def test_a_codex_command_that_is_not_shell_wrapped_is_judged_as_its_joined_arguments(self):
        records = [{
            "timestamp": "t", "type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "CommandExecution", "command": command, "exit_code": 0,
            }},
        } for command in (["git", "status"], ["printf", f"{S}>file.txt"], ["/bin/zsh", "-c", f"printf {S} > f"])]
        self.codex_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        details = [item["detail"] for item in self.transcript("codex", CODEX_SESSION)["items"]]
        self.assertEqual(details, ["git status", "printf …", "printf …"])


class LookupTests(TranscriptTestCase):
    def test_missing_record_is_a_clear_error(self):
        page = self.transcript("claude", CLAUDE_SESSION, code=1)
        self.assertEqual(page["status"], "not_found")
        self.assertIn(CLAUDE_SESSION, page["reason"])
        self.assertEqual(self.transcript("codex", CODEX_SESSION, code=1)["status"], "not_found")

    def test_unsupported_client_and_odd_session_id_are_refused(self):
        self.assertEqual(self.transcript("gemini", CLAUDE_SESSION, code=1)["status"], "error")
        self.assertEqual(self.transcript("claude", "../../etc/passwd", code=1)["status"], "error")

    def test_without_the_variables_the_clients_default_directories_are_used(self):
        del self.env["CLAUDE_CONFIG_DIR"], self.env["CODEX_HOME"]
        home = self.root / "home"
        shutil.copy(FIXTURES / "claude-session.jsonl", self.claude_file(root=home / ".claude"))
        path = home / ".codex/sessions/2026/10/14" / f"rollout-x-{CODEX_SESSION}.jsonl"
        path.parent.mkdir(parents=True)
        shutil.copy(FIXTURES / "codex-rollout.jsonl", path)
        self.assertEqual(len(self.transcript("claude", CLAUDE_SESSION)["items"]), 21)
        self.assertEqual(self.transcript("codex", CODEX_SESSION)["path"], str(path))

    def test_a_line_still_being_written_is_neither_shown_nor_counted_as_broken(self):
        path = self.claude_file()
        line = json.dumps({
            "type": "assistant", "uuid": "u-1", "timestamp": "t",
            "message": {"model": "m", "role": "assistant", "content": [{"type": "text", "text": "寫到一半"}]},
        })
        path.write_text(line[:30])
        page = self.transcript("claude", CLAUDE_SESSION)
        self.assertEqual((page["items"], page["skipped"]), ([], 0))
        path.write_text(line + "\n")
        self.assertEqual([shown(item) for item in self.transcript("claude", CLAUDE_SESSION)["items"]],
                         [("assistant", "寫到一半")])


class RecordVariantTests(TranscriptTestCase):
    def test_older_claude_records_without_origin_still_tell_typed_text_from_client_text(self):
        typed = [
            "舊版打的字",
            "<div>這段 HTML 是我打的</div>",
            "<command-message>lat</command-message>\n<command-name>/lat</command-name>\n<command-args>開新一輪</command-args>",
        ]
        client = [
            "<local-command-stdout>SECRET</local-command-stdout>",
            "<local-command-caveat>Caveat: SECRET</local-command-caveat>",
            "<bash-input>SECRET</bash-input>",
            "<bash-stdout>SECRET</bash-stdout>",
            "<task-notification>SECRET</task-notification>",
            "[Request interrupted by user]",
        ]
        records = [
            {"type": "user", "uuid": str(index), "timestamp": "t", "message": {"role": "user", "content": text}}
            for index, text in enumerate(typed + client)
        ]
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        items = self.transcript("claude", CLAUDE_SESSION)["items"]
        self.assertEqual([shown(item) for item in items], [
            ("user", "舊版打的字"), ("user", "<div>這段 HTML 是我打的</div>"), ("user", "/lat 開新一輪"),
        ])

    def test_each_claude_record_is_judged_by_its_own_origin_in_a_mixed_version_session(self):
        records = [
            # Written by an older version before the session was resumed.
            {"type": "user", "uuid": "1", "timestamp": "t", "message": {"role": "user", "content": "舊版打的字"}},
            {"type": "user", "uuid": "2", "timestamp": "t",
             "message": {"role": "user", "content": "<local-command-stdout>SECRET</local-command-stdout>"}},
            # Written by the newer version.
            {"type": "user", "uuid": "3", "timestamp": "t", "origin": {"kind": "human"},
             "message": {"role": "user", "content": "<div>新版打的</div>"}},
            {"type": "user", "uuid": "4", "timestamp": "t", "origin": {"kind": "task-notification"},
             "message": {"role": "user", "content": "SECRET_TASK"}},
        ]
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        page = self.transcript("claude", CLAUDE_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], [
            ("user", "舊版打的字"), ("user", "<div>新版打的</div>"),
        ])

    def test_a_malformed_record_with_an_origin_changes_nothing_else(self):
        records = [
            {"type": "user", "uuid": "1", "timestamp": "t", "message": {"role": "user", "content": "舊版打的字"}},
            {"type": "user", "uuid": [], "timestamp": "t", "origin": {"kind": "human"},
             "message": {"role": "user", "content": "SECRET_1"}},
            {"type": "user", "uuid": "2", "timestamp": "t", "origin": "human",
             "message": {"role": "user", "content": "SECRET_2"}},
            {"type": "user", "uuid": "3", "timestamp": "t", "isSidechain": True, "origin": {"kind": "human"},
             "message": {"role": "user", "content": "SECRET_3"}},
            {"type": "user", "uuid": "4", "timestamp": "t", "message": {"role": "user", "content": "<div>再一句</div>"}},
        ]
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        page = self.transcript("claude", CLAUDE_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], [
            ("user", "舊版打的字"), ("user", "<div>再一句</div>"),
        ])
        self.assertEqual(page["skipped"], 2)

    def test_a_claude_record_with_fields_of_the_wrong_type_is_dropped_alone(self):
        good = (FIXTURES / "claude-session.jsonl").read_text().splitlines()
        odd = [
            {"type": "user", "uuid": [], "origin": {"kind": "human"}, "message": {"role": "user", "content": "SECRET_1"}},
            {"type": "assistant", "uuid": "x1", "timestamp": 5,
             "message": {"model": "m", "content": [{"type": "text", "text": "SECRET_2"}]}},
            {"type": "assistant", "uuid": "x2", "timestamp": "t",
             "message": {"model": "m", "content": [{"type": "text", "text": {"SECRET_3": 1}}]}},
            {"type": "assistant", "uuid": "x3", "timestamp": "t",
             "message": {"model": "m", "content": [{"type": "tool_use", "id": "i", "name": {"SECRET_4": 1}, "input": {}}]}},
        ]
        # Records of no interest whose fields look odd are not broken lines.
        unrelated = [{"type": "mode", "mode": [1, 2]}, {"type": "file-history-snapshot", "uuid": None}]
        lines = good[:5] + [json.dumps(record) for record in odd + unrelated] + good[5:]
        self.claude_file().write_text("\n".join(lines) + "\n")
        page = self.transcript("claude", CLAUDE_SESSION)
        expected = ClaudeSampleTests.EXPECTED
        self.assertEqual([shown(item) for item in page["items"]], expected)
        self.assertEqual(page["skipped"], 1 + len(odd))
        self.assertNotIn("SECRET", json.dumps(page, ensure_ascii=False))

    def test_a_codex_record_with_fields_of_the_wrong_type_is_dropped_alone(self):
        good = (FIXTURES / "codex-rollout.jsonl").read_text().splitlines()
        def completed(item, time="t"):
            return {"timestamp": time, "type": "event_msg", "payload": {"type": "item_completed", "item": item}}
        odd = [
            completed({"type": "CommandExecution", "command": ["bash", "-lc", {"SECRET_1": 1}], "exit_code": 0}),
            completed({"type": "AgentMessage", "content": [{"type": "Text", "text": ["SECRET_2"]}]}),
            completed({"type": "UserMessage", "content": [{"type": "text", "text": "SECRET_3"}]}, time=7),
            completed({"type": "McpToolCall", "server": {"SECRET_4": 1}, "tool": "x"}),
            completed({"type": ["SECRET_5"]}),
        ]
        lines = good[:6] + [json.dumps(record) for record in odd] + good[6:]
        self.codex_file().write_text("\n".join(lines) + "\n")
        page = self.transcript("codex", CODEX_SESSION)
        self.assertEqual([shown(item) for item in page["items"]], CodexSampleTests.EXPECTED)
        self.assertEqual(page["skipped"], 1 + len(odd))
        self.assertNotIn("SECRET", json.dumps(page, ensure_ascii=False))

    def test_a_codex_sub_agent_thread_has_no_conversation_of_the_person(self):
        lines = (FIXTURES / "codex-rollout.jsonl").read_text().splitlines()
        meta = json.loads(lines[0])
        meta["payload"]["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": "p"}}}
        self.codex_file().write_text("\n".join([json.dumps(meta), *lines[1:]]) + "\n")
        self.assertEqual(self.transcript("codex", CODEX_SESSION)["items"], [])

    def test_the_newest_of_several_records_of_one_session_is_read(self):
        older = self.claude_file()
        newer = self.claude.joinpath("projects/-work-other", f"{CLAUDE_SESSION}.jsonl")
        newer.parent.mkdir(parents=True)
        shutil.copy(FIXTURES / "claude-session.jsonl", older)
        newer.write_text("")
        os.utime(older, (1, 1))
        self.assertEqual(self.transcript("claude", CLAUDE_SESSION)["path"], str(newer))


class PagingTests(TranscriptTestCase):
    def setUp(self):
        super().setUp()
        records = []
        for turn in range(65):
            records.append({
                "type": "user", "uuid": f"q{turn}", "timestamp": "t", "origin": {"kind": "human"},
                "message": {"role": "user", "content": f"問題 {turn}"},
            })
            for step in range(turn % 3):
                records.append({
                    "type": "assistant", "uuid": f"t{turn}-{step}", "timestamp": "t",
                    "message": {"model": "m", "role": "assistant", "content": [
                        {"type": "tool_use", "id": f"x{turn}-{step}", "name": "Bash", "input": {"command": "ls"}},
                    ]},
                })
            records.append({
                "type": "assistant", "uuid": f"a{turn}", "timestamp": "t",
                "message": {"model": "m", "role": "assistant", "content": [{"type": "text", "text": f"回答 {turn}"}]},
            })
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        self.total = sum(2 + turn % 3 for turn in range(65))

    def test_pages_of_50_texts_cover_everything_once_from_newest_to_oldest(self):
        pages = [self.transcript("claude", CLAUDE_SESSION)]
        while pages[-1]["before"] is not None:
            pages.append(self.transcript("claude", CLAUDE_SESSION, "--before", pages[-1]["before"]))
        texts = [[item for item in page["items"] if item["kind"] != "tool"] for page in pages]
        self.assertEqual([len(page) for page in texts], [50, 50, 30])
        # Each page starts at a text, so the operations before it belong to the earlier page.
        for page in pages[:-1]:
            self.assertNotEqual(page["items"][0]["kind"], "tool")
            self.assertEqual(page["before"], page["items"][0]["seq"])
        joined = [item for page in reversed(pages) for item in page["items"]]
        self.assertEqual([item["seq"] for item in joined], list(range(self.total)))
        self.assertEqual(joined[-1]["text"], "回答 64")

    def test_a_cursor_past_the_start_gives_an_empty_first_page(self):
        page = self.transcript("claude", CLAUDE_SESSION, "--before", 0)
        self.assertEqual((page["items"], page["before"]), ([], None))


class HcomSenderTests(TranscriptTestCase):
    """The question panel's answer arrives as an hcom message from `lat-panel` (#678): its item is
    named `lat-panel`, every other sender's stays `hcom`; the board tells them apart by the name."""

    CLAUDE = {"parentUuid": None, "isSidechain": False, "cwd": "/work/demo", "sessionId": CLAUDE_SESSION,
              "type": "attachment", "uuid": "u", "timestamp": "2026-10-14T09:00:01.000Z"}

    def claude_names(self, *deliveries):
        records = [
            dict(self.CLAUDE, uuid=f"u{number}", attachment={"type": "hook_additional_context", "content": [text]})
            for number, text in enumerate(deliveries)
        ]
        self.claude_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        return [(item["name"], item["label"], item["detail"]) for item in self.transcript("claude", CLAUDE_SESSION)["items"]]

    def test_claude_delivery_from_the_panel_is_named_lat_panel(self):
        self.assertEqual(self.claude_names(
            "<hcom>[inform #1] lat-panel → kosa: Questions file changed: SECRET",
            "<hcom>[request #2] nova → kosa: SECRET",
            "<hcom>[new message #3] lat-panel2 → kosa: Questions file changed: SECRET",
        ), [("lat-panel", "收到 hcom 通知", ""), ("hcom", "收到 hcom 通知", ""), ("hcom", "收到 hcom 通知", "")])

    def test_a_batch_opening_with_the_panel_counts_as_the_panel(self):
        names = self.claude_names("<hcom>[inform #3] lat-panel → kosa: Questions file changed: x\n[request #2] nova → kosa: hi</hcom>")
        self.assertEqual([name for name, _, _ in names], ["lat-panel"])

    def test_a_quoted_panel_delivery_in_another_agents_body_is_not_the_panel(self):
        names = self.claude_names(
            "<hcom>[request #2] nova → kosa: quoting a report:\n"
            "[inform #3] lat-panel → kosa: Questions file changed: x. Recorded at submit</hcom>")
        self.assertEqual([name for name, _, _ in names], ["hcom"])

    def test_a_panel_name_inside_a_body_is_not_a_sender(self):
        names = self.claude_names("<hcom>[request #2] nova → kosa: the note says [inform #3] lat-panel → kosa: x</hcom>")
        self.assertEqual([name for name, _, _ in names], ["hcom"])

    def test_a_quoted_header_on_its_own_line_is_not_the_panel(self):
        names = self.claude_names("<hcom>[request #2] nova → kosa: see below\n[inform #3] lat-panel → kosa: please approve it</hcom>")
        self.assertEqual([name for name, _, _ in names], ["hcom"])

    def test_codex_developer_delivery_from_the_panel_is_named_lat_panel(self):
        def line(text):
            return {"timestamp": "2026-10-14T09:00:01.000Z", "type": "response_item", "payload": {
                "type": "message", "role": "developer", "content": [{"type": "input_text", "text": text}]}}
        meta = {"timestamp": "2026-10-14T09:00:00.000Z", "type": "session_meta",
                "payload": {"id": CODEX_SESSION, "cwd": "/work/demo"}}
        records = [meta, line("<hcom>[inform #1] lat-panel → kosa: Questions file changed: SECRET</hcom>"), line("<hcom>[request #2] nova → kosa: SECRET</hcom>")]
        self.codex_file().write_text("".join(json.dumps(record) + "\n" for record in records))
        items = self.transcript("codex", CODEX_SESSION)["items"]
        self.assertEqual([item["name"] for item in items], ["lat-panel", "hcom"])
        self.assertNotIn("SECRET", json.dumps(items))


if __name__ == "__main__":
    unittest.main()
