"""`board transcript` current settings, usage and permission mode, `board launch-args` and
`board tracked-pid`: what the LAT board shows as a controller's model and effort, its context use,
quota and prompt cache, its permission mode, whether a Codex controller was started with a fixed
model, and whether hcom has a PID for an agent.

Records keep the shapes of real Claude session and Codex rollout lines, cut down to the fields
these commands read.
"""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


MODULE = Path(__file__).resolve().parents[2] / "herdr-panel/lat_panel.py"
CLAUDE_SESSION = "5e1c0b7a-0000-4000-8000-00000000c1a1"
CODEX_SESSION = "01a13a73-0000-7000-8000-00000000c0df"
AGY_SESSION = "5679fef5-0000-4000-8000-0000000000af"


def claude_user(time, text):
    return {"type": "user", "timestamp": time, "uuid": f"u-{time}", "origin": {"kind": "human"},
            "message": {"role": "user", "content": text}}


def claude_tool_result(time):
    return {"type": "user", "timestamp": time, "uuid": f"r-{time}",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}}


def claude_reply(time, model, effort=None, **extra):
    record = {"type": "assistant", "timestamp": time, "uuid": f"a-{time}",
              "message": {"role": "assistant", "model": model,
                          "content": [{"type": "text", "text": f"reply at {time}"}]}, **extra}
    if effort is not None:
        record["effort"] = effort
    return record


def codex_turn(time, model, effort):
    return {"type": "turn_context", "timestamp": time,
            "payload": {"turn_id": f"turn-{time}", "model": model, "effort": effort,
                        "collaboration_mode": {"mode": "default", "settings": {
                            "model": model, "reasoning_effort": effort}}}}


class ModelTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.env = dict(
            os.environ, HOME=str(self.root / "home"),
            CLAUDE_CONFIG_DIR=str(self.root / "claude-config"),
            CODEX_HOME=str(self.root / "codex-home"),
            HCOM_DIR=str(self.root / "hcom"),
        )

    def board(self, *args, code=0):
        result = subprocess.run(
            [sys.executable, str(MODULE), "board", *args],
            text=True, capture_output=True, env=self.env,
        )
        self.assertEqual(result.returncode, code, result.stderr + result.stdout)
        return json.loads(result.stdout)

    def write(self, path, records, tail=""):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(record) + "\n" for record in records) + tail)

    def claude(self, records, tail=""):
        self.write(self.root / "claude-config/projects/-work-demo" / f"{CLAUDE_SESSION}.jsonl", records, tail)
        return self.board("transcript", "--client", "claude", "--session-id", CLAUDE_SESSION)["current"]

    def codex(self, records, tail="", field="current"):
        path = self.root / "codex-home/sessions/2026/10/14" / f"rollout-2026-10-14T09-00-00-{CODEX_SESSION}.jsonl"
        self.write(path, records, tail)
        return self.board("transcript", "--client", "codex", "--session-id", CODEX_SESSION)[field]


def codex_meta(provider):
    return {"timestamp": "2026-10-14T09:00:00Z", "ordinal": 0, "type": "session_meta",
            "payload": {"session_id": CODEX_SESSION, "id": CODEX_SESSION, "cwd": "/work", "originator": "codex_cli_rs",
                        "source": "cli", "model_provider": provider,
                        "base_instructions": {"text": "x"}, "history_mode": "full"}}


def codex_applied(provider):
    settings = {"model": "gpt-6.1-terra", "cwd": "/work"}
    if provider is not None:
        settings["model_provider_id"] = provider
    return {"timestamp": "2026-10-14T10:00:00Z", "ordinal": 5, "type": "event_msg",
            "payload": {"type": "thread_settings_applied", "thread_id": CODEX_SESSION, "thread_settings": settings}}


class ProviderTests(ModelTestCase):
    """`board provider`: the provider a Codex session goes through now."""

    def provider(self, records, tail=""):
        path = self.root / "codex-home/sessions/2026/10/14" / f"rollout-2026-10-14T09-00-00-{CODEX_SESSION}.jsonl"
        self.write(path, records, tail)
        return self.board("provider", "--client", "codex", "--session-id", CODEX_SESSION)

    def test_session_meta_alone_gives_its_provider(self):
        self.assertEqual(self.provider([codex_meta("cpa")]), {"status": "ok", "provider": "cpa"})

    def test_the_latest_applied_settings_override_session_meta(self):
        records = [codex_meta("openai"), codex_applied("cpa")]
        self.assertEqual(self.provider(records)["provider"], "cpa")
        self.assertEqual(self.provider([codex_meta("cpa"), codex_applied("openai"), codex_applied("cpa"), codex_applied("openai")])["provider"], "openai")

    def test_an_applied_record_without_a_provider_falls_back_and_nothing_is_unknown(self):
        self.assertEqual(self.provider([codex_meta("cpa"), codex_applied(None)])["provider"], "cpa")
        self.assertIsNone(self.provider([{"type": "event_msg", "payload": {"type": "task_started"}}])["provider"])

    def test_a_line_still_being_written_is_not_used(self):
        tail = json.dumps(codex_applied("openai"))[:60]
        self.assertEqual(self.provider([codex_meta("cpa")], tail)["provider"], "cpa")

    def test_a_missing_record_is_not_found_and_claude_has_no_provider(self):
        result = self.board("provider", "--client", "codex", "--session-id", CODEX_SESSION, code=1)
        self.assertEqual(result["status"], "not_found")
        self.write(self.root / "claude-config/projects/-work-demo" / f"{CLAUDE_SESSION}.jsonl", [claude_user("2026-10-14T09:00:00Z", "hi")])
        self.assertEqual(self.board("provider", "--client", "claude", "--session-id", CLAUDE_SESSION), {"status": "ok", "provider": None})


class ClaudeCurrentTests(ModelTestCase):
    def test_the_last_reply_gives_the_model_and_effort_and_its_turn_start(self):
        current = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5", "high"),
            claude_user("2026-10-14T09:01:00Z", "second"),
            claude_reply("2026-10-14T09:01:01Z", "claude-sonnet-5-5", "low"),
            claude_tool_result("2026-10-14T09:01:02Z"),
            claude_reply("2026-10-14T09:01:03Z", "claude-sonnet-5-5", "low"),
        ])
        self.assertEqual(current, {"model": "claude-sonnet-5-5", "effort": "low",
                                   "time": "2026-10-14T09:01:00Z"})

    def test_synthetic_and_sub_agent_replies_do_not_count(self):
        current = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5", "high"),
            claude_reply("2026-10-14T09:00:02Z", "claude-haiku-5-5", "low", isSidechain=True),
            claude_reply("2026-10-14T09:00:03Z", "<synthetic>"),
        ])
        self.assertEqual(current["model"], "claude-opus-5-5")
        self.assertEqual(current["effort"], "high")

    def test_a_reply_without_an_effort_field_has_unknown_effort(self):
        current = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5"),
        ])
        self.assertEqual(current, {"model": "claude-opus-5-5", "effort": None, "time": "2026-10-14T09:00:00Z"})

    def test_settings_typed_after_the_last_reply_do_not_move_its_turn(self):
        current = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5", "high"),
            claude_user("2026-10-14T09:02:00Z", "<command-name>/model</command-name><command-args>claude-haiku-5-5</command-args>"),
        ])
        self.assertEqual(current["time"], "2026-10-14T09:00:00Z")

    def test_no_reply_yet_is_null(self):
        self.assertIsNone(self.claude([claude_user("2026-10-14T09:00:00Z", "first")]))

    def test_a_reply_with_a_model_of_the_wrong_type_is_passed_over(self):
        current = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5", "high"),
            claude_reply("2026-10-14T09:00:02Z", ["not", "text"], "low"),
        ], tail="{broken\n")
        self.assertEqual(current["model"], "claude-opus-5-5")


class CodexCurrentTests(ModelTestCase):
    def test_the_last_turn_context_gives_the_model_effort_and_turn_start(self):
        current = self.codex([
            {"type": "session_meta", "timestamp": "2026-10-14T09:00:00Z", "payload": {"cwd": "/work"}},
            codex_turn("2026-10-14T09:00:01Z", "gpt-6.1-sol", "medium"),
            codex_turn("2026-10-14T09:05:00Z", "gpt-6-astra", "xhigh"),
            {"type": "event_msg", "timestamp": "2026-10-14T09:05:01Z", "payload": {"type": "task_complete"}},
        ])
        self.assertEqual(current, {"model": "gpt-6-astra", "effort": "xhigh", "time": "2026-10-14T09:05:00Z"})

    def test_no_turn_yet_is_null(self):
        current = self.codex([
            {"type": "session_meta", "timestamp": "2026-10-14T09:00:00Z", "payload": {"cwd": "/work"}},
        ])
        self.assertIsNone(current)

    def test_a_turn_without_effort_has_unknown_effort(self):
        current = self.codex([codex_turn("2026-10-14T09:00:01Z", "gpt-6-astra", None)])
        self.assertEqual(current["effort"], None)
        self.assertEqual(current["model"], "gpt-6-astra")


def token_count(info=None, primary=None, secondary=None):
    """A Codex ``token_count`` event; ``info`` is (input, cached, window), a limit is
    (used percent, window minutes)."""
    payload = {"type": "token_count", "info": None, "rate_limits": None}
    if info:
        given, cached, window = info
        payload["info"] = {
            "total_token_usage": {"input_tokens": given * 10, "cached_input_tokens": cached * 10},
            "last_token_usage": {"input_tokens": given, "cached_input_tokens": cached, "output_tokens": 5},
            "model_context_window": window,
        }
    if primary or secondary:
        limit = lambda pair: pair and {"used_percent": pair[0], "window_minutes": pair[1], "resets_at": 1792666034}
        payload["rate_limits"] = {"limit_id": "codex", "primary": limit(primary), "secondary": limit(secondary)}
    return {"type": "event_msg", "timestamp": "2026-10-14T09:05:01Z", "payload": payload}


class CodexUsageTests(ModelTestCase):
    def usage(self, records):
        return self.codex(records, field="usage")

    def test_the_last_token_count_gives_context_quota_and_cache_hit(self):
        usage = self.usage([
            token_count((10_000, 0, 400_000), (10.0, 300), (5.0, 10080)),
            token_count((200_000, 190_000, 400_000), (37.0, 300), (20.0, 10080)),
        ])
        self.assertEqual(usage, {
            "context": 50.0,
            "tokens": 200_000,
            "limits": [{"minutes": 300, "used": 37.0}, {"minutes": 10080, "used": 20.0}],
            "cache": {"warm": True, "hit": 0.95, "expires": None},
        })

    def test_a_plan_with_only_a_weekly_window_has_one_limit(self):
        usage = self.usage([token_count((46_003, 45_568, 475_000), (29.0, 10080), None)])
        self.assertEqual(usage["limits"], [{"minutes": 10080, "used": 29.0}])

    def test_quota_and_tokens_are_taken_from_their_own_last_events(self):
        usage = self.usage([
            token_count((100, 50, 1000), (40.0, 300)),
            token_count(None, (41.0, 300)),
        ])
        self.assertEqual(usage["context"], 10.0)
        self.assertEqual(usage["limits"], [{"minutes": 300, "used": 41.0}])

    def test_another_limit_after_the_plan_s_does_not_replace_its_quota(self):
        premium = token_count((100, 50, 1000))
        premium["payload"]["rate_limits"] = {"limit_id": "premium", "primary": None, "secondary": None}
        usage = self.usage([token_count((100, 50, 1000), (40.0, 300)), premium])
        self.assertEqual(usage["limits"], [{"minutes": 300, "used": 40.0}])

    def test_missing_or_mistyped_fields_leave_only_that_part_out(self):
        record = token_count((100, 50, 0), (True, 300), ("x", 10080))
        self.assertEqual(self.usage([record]), {
            "context": None, "limits": [], "cache": {"warm": True, "hit": 0.5, "expires": None},
        })

    def test_no_token_count_yet_is_null(self):
        self.assertIsNone(self.usage([codex_turn("2026-10-14T09:00:01Z", "gpt-6-astra", "low")]))

    def test_a_claude_record_has_none(self):
        page = self.claude([
            claude_user("2026-10-14T09:00:00Z", "first"),
            claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5", "high"),
        ])
        self.assertIsNotNone(page)
        self.assertIsNone(self.board("transcript", "--client", "claude", "--session-id", CLAUDE_SESSION)["usage"])


class AgyUsageTests(ModelTestCase):
    def agy_usage(self, value):
        path = self.root / "home/.gemini/antigravity-cli/brain" / AGY_SESSION / ".system_generated/logs/transcript_full.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"type": "user", "text": "hello"}) + "\n")
        usage = self.root / "usage"
        usage.mkdir(parents=True, exist_ok=True)
        if value is not None:
            (usage / f"{AGY_SESSION}.json").write_text(value)
        self.env["LAT_USAGE_DIR"] = str(usage)
        return self.board("transcript", "--client", "agy", "--session-id", AGY_SESSION)["usage"]

    def test_context_only_usage_ignores_quota_and_cache(self):
        self.assertEqual(self.agy_usage(json.dumps({"context_window": {"used_percentage": 84, "context_window_size": 512000}, "rate_limits": {"five_hour": {"used_percentage": 1}}, "prompt_cache": {"warm": True, "hit_ratio": 0.9}})), {"context": 84, "limits": [], "cache": None})

    def test_missing_malformed_and_missing_used_percentage_files_have_no_usage(self):
        self.assertIsNone(self.agy_usage(None))
        self.assertIsNone(self.agy_usage("{"))
        self.assertIsNone(self.agy_usage(json.dumps({"context_window": {"context_window_size": 512000}})))


class PermissionTests(ModelTestCase):
    def test_a_claude_record_gives_the_last_prompt_s_mode(self):
        first, second = claude_user("2026-10-14T09:00:00Z", "first"), claude_user("2026-10-14T09:01:00Z", "second")
        first["permissionMode"], second["permissionMode"] = "bypassPermissions", "plan"
        side = claude_user("2026-10-14T09:01:01Z", "sub-agent")
        side.update(isSidechain=True, permissionMode="default")
        self.claude([first, claude_reply("2026-10-14T09:00:01Z", "claude-opus-5-5"), second, side])
        page = self.board("transcript", "--client", "claude", "--session-id", CLAUDE_SESSION)
        self.assertEqual(page["permission"], {"mode": "plan"})

    def test_a_claude_record_without_a_mode_has_none(self):
        self.claude([claude_user("2026-10-14T09:00:00Z", "first")])
        page = self.board("transcript", "--client", "claude", "--session-id", CLAUDE_SESSION)
        self.assertIsNone(page["permission"])

    def test_a_codex_record_gives_the_last_turn_s_approval_and_sandbox(self):
        early, late = codex_turn("2026-10-14T09:00:01Z", "gpt-6-astra", "low"), codex_turn("2026-10-14T09:05:00Z", "gpt-6-astra", "low")
        early["payload"].update(approval_policy="on-request", sandbox_policy={"type": "workspace-write"})
        late["payload"].update(approval_policy="never", sandbox_policy={"type": "danger-full-access"}, approvals_reviewer="user")
        self.assertEqual(self.codex([early, late], field="permission"), {"approval": "never", "sandbox": "danger-full-access", "reviewer": "user"})
        # "Approve for me" differs from "Ask for approval" only in who reviews.
        late["payload"].update(approval_policy="on-request", sandbox_policy={"type": "workspace-write"}, approvals_reviewer="auto_review")
        self.assertEqual(self.codex([early, late], field="permission"), {"approval": "on-request", "sandbox": "workspace-write", "reviewer": "auto_review"})
        self.assertEqual(self.codex([early], field="permission"), {"approval": "on-request", "sandbox": "workspace-write", "reviewer": None})
        self.assertIsNone(self.codex([codex_turn("2026-10-14T09:00:01Z", "gpt-6-astra", "low")], field="permission"))


class LaunchArgsTests(ModelTestCase):
    def database(self, rows, *, columns=("name", "session_id", "launch_args")):
        path = self.root / "hcom/hcom.db"
        path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(path) as connection:
            connection.execute(f"create table instances ({', '.join(columns)})")
            connection.executemany(
                f"insert into instances values ({', '.join('?' for _ in columns)})", rows)
        connection.close()
        return path

    def test_the_stored_launch_args_of_the_session_are_printed(self):
        self.database([
            ("dova", CODEX_SESSION, '["--model","gpt-6.1-sol","-c","model_reasoning_effort=\\"medium\\""]'),
            ("seru", "other-session", '["--oss"]'),
        ])
        result = self.board("launch-args", "--session-id", CODEX_SESSION)
        self.assertEqual(result, {"status": "ok",
                                  "args": ["--model", "gpt-6.1-sol", "-c", 'model_reasoning_effort="medium"']})

    def test_an_empty_value_is_no_arguments(self):
        self.database([("dova", CODEX_SESSION, "")])
        self.assertEqual(self.board("launch-args", "--session-id", CODEX_SESSION), {"status": "ok", "args": []})

    def test_the_database_is_only_read(self):
        path = self.database([("dova", CODEX_SESSION, "[]")])
        before = path.read_bytes()
        os.chmod(path, 0o444)
        self.board("launch-args", "--session-id", CODEX_SESSION)
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse((path.parent / "hcom.db-journal").exists())

    def test_what_cannot_be_read_is_unknown_with_a_reason(self):
        cases = {
            "no database": None,
            "no such agent": [("dova", "other", "[]")],
            "not a list": [("dova", CODEX_SESSION, '{"model": 1}')],
            "not JSON": [("dova", CODEX_SESSION, "--model x")],
            "not all text": [("dova", CODEX_SESSION, '["-c", 3]')],
        }
        for case, rows in cases.items():
            with self.subTest(case):
                (self.root / "hcom/hcom.db").unlink(missing_ok=True)
                if rows is not None:
                    self.database(rows)
                result = self.board("launch-args", "--session-id", CODEX_SESSION, code=1)
                self.assertEqual(result["status"], "unknown")
                self.assertTrue(result["reason"])

    def test_a_table_without_the_column_is_unknown(self):
        self.database([("dova", CODEX_SESSION)], columns=("name", "session_id"))
        result = self.board("launch-args", "--session-id", CODEX_SESSION, code=1)
        self.assertEqual(result["status"], "unknown")

    def test_without_hcom_dir_the_default_folder_is_used(self):
        del self.env["HCOM_DIR"]
        home = self.root / "home/.hcom"
        home.mkdir(parents=True)
        with sqlite3.connect(home / "hcom.db") as connection:
            connection.execute("create table instances (name, session_id, launch_args)")
            connection.execute("insert into instances values ('dova', ?, '[\"--oss\"]')", (CODEX_SESSION,))
        connection.close()
        self.assertEqual(self.board("launch-args", "--session-id", CODEX_SESSION)["args"], ["--oss"])


class TrackedPidTests(ModelTestCase):
    """The rows are in the form recorded from hcom 0.7.31 (name without its tag, session, pid,
    launch_args, launch_context): only these columns' values were recorded, not hcom's whole table,
    so these tests cannot notice a newer hcom that changed what the column means."""

    COLUMNS = ("name", "session_id", "pid", "launch_args", "launch_context")
    # `hcom start --as` registered it again: no PID, and empty launch arguments and context.
    STARTED_AS = ("hula", CLAUDE_SESSION, None, "", "")
    # Started by hcom: its PID, arguments and context.
    LAUNCHED = ("hula", CLAUDE_SESSION, 54450, '["--effort","medium"]', '{"pane_id":"w1:p2"}')

    def database(self, rows, *, columns=COLUMNS):
        path = self.root / "hcom/hcom.db"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.unlink(missing_ok=True)
        with sqlite3.connect(path) as connection:
            connection.execute(f"create table instances ({', '.join(columns)})")
            connection.executemany(
                f"insert into instances values ({', '.join('?' for _ in columns)})", rows)
        connection.close()
        return path

    def look(self, *names, code=0):
        names = names or ("lat-hula", "hula")
        args = [arg for name in names for arg in ("--name", name)]
        return self.board("tracked-pid", "--session-id", CLAUDE_SESSION, *args, code=code)

    def test_no_pid_after_start_as_and_a_pid_after_a_launch(self):
        self.database([self.STARTED_AS, ("seru", "other-session", 81003, "[]", "{}")])
        self.assertEqual(self.look(), {"status": "ok", "pid": "none"})
        self.database([self.LAUNCHED])
        self.assertEqual(self.look(), {"status": "ok", "pid": "set"})

    def test_the_pid_itself_is_never_printed(self):
        self.database([self.LAUNCHED])
        result = subprocess.run(
            [sys.executable, str(MODULE), "board", "tracked-pid", "--session-id", CLAUDE_SESSION, "--name", "hula"],
            text=True, capture_output=True, env=self.env,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("54450", result.stdout + result.stderr)

    def test_the_database_is_only_read(self):
        path = self.database([self.STARTED_AS])
        before = path.read_bytes()
        os.chmod(path, 0o444)
        self.assertEqual(self.look()["pid"], "none")
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse((path.parent / "hcom.db-journal").exists())

    def test_anything_else_is_unknown_with_a_reason(self):
        cases = {
            "no database": None,
            "no row for the session": [("hula", "other-session", None, "", "")],
            "two rows for the session": [self.STARTED_AS, ("hula", CLAUDE_SESSION, 54450, "", "")],
            "another name": [("seru", CLAUDE_SESSION, None, "", "")],
            "zero": [("hula", CLAUDE_SESSION, 0, "", "")],
            "negative": [("hula", CLAUDE_SESSION, -4, "", "")],
            "text": [("hula", CLAUDE_SESSION, "54450", "", "")],
            "a fraction": [("hula", CLAUDE_SESSION, 54450.5, "", "")],
            "bytes": [("hula", CLAUDE_SESSION, b"1", "", "")],
        }
        for case, rows in cases.items():
            with self.subTest(case):
                (self.root / "hcom/hcom.db").unlink(missing_ok=True)
                if rows is not None:
                    self.database(rows)
                result = self.look(code=1)
                self.assertEqual(result["status"], "unknown")
                self.assertTrue(result["reason"])
                self.assertNotIn("pid", result)

    def test_a_table_or_column_that_is_not_there_is_unknown(self):
        self.database([("hula", CLAUDE_SESSION, "", "")], columns=("name", "session_id", "launch_args", "launch_context"))
        self.assertEqual(self.look(code=1)["status"], "unknown")
        path = self.root / "hcom/hcom.db"
        path.unlink()
        with sqlite3.connect(path) as connection:
            connection.execute("create table other (name)")
        connection.close()
        self.assertEqual(self.look(code=1)["status"], "unknown")

    def test_a_locked_database_is_unknown_at_once(self):
        path = self.database([self.STARTED_AS])
        holder = sqlite3.connect(path, isolation_level=None)
        self.addCleanup(holder.close)
        holder.execute("begin exclusive")
        result = self.look(code=1)
        self.assertEqual(result["status"], "unknown")
        self.assertIn("locked", result["reason"])

    def test_only_the_names_given_count(self):
        self.database([self.STARTED_AS])
        self.assertEqual(self.look("hula")["pid"], "none")
        self.assertEqual(self.look("lat-hula", code=1)["status"], "unknown")


if __name__ == "__main__":
    unittest.main()
