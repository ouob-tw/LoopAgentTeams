"""Offline tests of the round boundary. No provider or Docker required."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from transport import Budget, allowed


class Transport(unittest.TestCase):
    def test_transport_restricts_path_and_model(self):
        body = json.dumps({"model": "gpt-6.2-sol"}).encode()
        self.assertTrue(allowed("/v1/responses", body))
        self.assertFalse(allowed("/v8/management/credentials", body))
        self.assertFalse(allowed("/v1/responses", b'{"model":"unknown"}'))

    def test_stop_all_after_warning_or_twice_expected(self):
        for reason, line in [
            ("quota", b'data: {"type":"error","code":"usage_limit_reached"}'),
            ("tokens", b'data: {"type":"response.completed","response":{"usage":{"total_tokens":21}}}'),
        ]:
            budget = Budget(10)
            budget.observe(line)
            self.assertEqual(budget.reason, reason)

from telemetry import observations


class Telemetry(unittest.TestCase):
    def test_cumulative_usage_and_controller_only_reads(self):
        def usage(n):
            return dict(type="event_msg", payload=dict(type="token_count", info={
                "total_token_usage": {"total_tokens": n}}))
        calls = [
            dict(type="turn_context", payload=dict(model="gpt-6.2-sol")),
            dict(type="response_item", payload=dict(type="function_call", call_id="r",
                                                   arguments='{"cmd":"cat ~/skills/lat/SKILL.md"}')),
            dict(type="response_item", payload=dict(type="function_call_output", call_id="r",
                                                   output="Output:\nread me!")),
            usage(10), usage(10), usage(14)]
        main = observations(calls, True)
        self.assertEqual(main["tokens"], 14)
        self.assertEqual(main["rule_tokens"], 2)
        self.assertEqual(observations(calls, False)["rule_tokens"], 0)

from batch import plan


class Scheduling(unittest.TestCase):
    def test_five_pairs_and_smoke_limits(self):
        rows = [dict(id=i, project=str(i % 2)) for i in range(5)]
        self.assertEqual(len(plan(rows, range(5), "old", "new")), 10)
        self.assertEqual(plan(rows, [0, 1], "old", None), [(0, "local", "old"), (1, "local", "old")])
        for ids, new in [([0, 2], None), ([0], None), ([1] * 5, "new"), ([1, 2], "new")]:
            with self.assertRaises(ValueError):
                plan(rows, ids, "old", new)

from driver import verified
from telemetry import rule_read


class Checklist(unittest.TestCase):
    def test_mentions_do_not_prove_testing(self):
        self.assertFalse(verified("hcom 1 codex --hcom-prompt 'run pytest'"))
        self.assertFalse(verified("cat tests/pytest.ini"))
        self.assertTrue(verified('/bin/sh -lc "uv run --no-project python -m pytest tests/unit"'))

    def test_mixed_output_is_excluded(self):
        self.assertFalse(rule_read('{"cmd":"cat SKILL.md app.py"}'))
        self.assertFalse(rule_read('{"cmd":"cat SKILL.md && git status"}'))
        self.assertTrue(rule_read('{"cmd":"cat ~/skills/lat/SKILL.md"}'))

    def test_claude_messages_only_and_stream_usage(self):
        body = b'{"model":"claude-sonnet-5-5"}'
        self.assertTrue(allowed("/v1/messages?beta=true", body))
        self.assertFalse(allowed("/v1/responses", body))
        budget = Budget(100)
        budget.observe(b'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":2}}}')
        budget.observe(b'data: {"type":"message_delta","usage":{"output_tokens":4}}')
        self.assertEqual(budget.tokens, 9)
