"""Offline tests of the round boundary. No provider or Docker required."""
import json
from pathlib import Path
import sys
import unittest
import tempfile
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from transport import Budget, allowed


class Transport(unittest.TestCase):
    def test_transport_restricts_path_and_model(self):
        body = json.dumps({"model": "gpt-6.2-sol"}).encode()
        self.assertTrue(allowed("/v1/responses", body))
        self.assertFalse(allowed("/v8/management/credentials", body))
        self.assertFalse(allowed("/v1/responses", b'{"model":"unknown"}'))

    def test_stop_after_warning_or_at_explicit_cap(self):
        for reason, line in [
            ("quota", b'data: {"type":"error","code":"usage_limit_reached"}'),
            ("tokens", b'data: {"type":"response.completed","response":{"usage":{"total_tokens":10}}}'),
        ]:
            budget = Budget(10)
            budget.observe(line, budget.request("gpt-6.2-sol"))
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

from driver import dispatched
from telemetry import rule_read, verified, export


class Checklist(unittest.TestCase):
    def test_mentions_do_not_prove_testing(self):
        self.assertFalse(verified("hcom 1 codex --hcom-prompt 'run pytest'"))
        self.assertFalse(verified("cat tests/pytest.ini"))
        self.assertFalse(verified("pytest --version"))
        self.assertFalse(verified("pytest tests || true"))
        self.assertTrue(verified('/bin/sh -lc "uv run --no-project python -m pytest tests/unit"'))

    def test_claude_dispatch_and_interrupted_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "projects").mkdir()
            (root / "sessions").mkdir()
            self.assertFalse(dispatched(root, "main"))
            (root / "projects/worker.jsonl").write_text("{}\n")
            self.assertTrue(dispatched(root, "main"))
            (root / "commit-observed").touch()
            (root / "compact-time").write_text("2026-01-01T00:00:00Z")
            items = [dict(type="contextCompaction"), dict(type="commandExecution", command="pytest", exitCode=0)]
            (root / "rpc.jsonl").write_text("".join(json.dumps(dict(method="item/completed",
                params=dict(item=item))) + "\n" for item in items) + "{")
            check = dict(review=False, verification=False, committed=False, done=False)
            path = root / "sessions/rollout-astra.jsonl"
            for prompt, credit in (("Implement then send for review", False), ("[LAT-REVIEW] Check changes", True)):
                events = [dict(type="turn_context", payload=dict(model="gpt-6.3-astra")),
                          dict(type="response_item", payload=dict(type="message", role="user", content=[dict(text=prompt)])),
                          dict(type="response_item", payload=dict(type="message", role="assistant", content=[])),
                          dict(type="event_msg", payload=dict(type="token_count", info={"total_token_usage":{"total_tokens":2}}))]
                path.write_text("".join(json.dumps(dict(timestamp="2025-12-31T00:00:00Z", **e)) + "\n" for e in events))
                export(root, "main", check, 0)
                self.assertEqual(check, dict(review=credit, verification=True, committed=True, done=False))

    def test_registered_parent_does_not_lock_out_its_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = root / "lock"
            lock.touch()
            script = root / "suite-gate.py"
            source = (Path(__file__).resolve().parents[1] / "gate.py").read_text()
            script.write_text(source.replace("/run/suite.lock", str(lock)))
            (root / "suite-gate-core.py").write_text(
                'import subprocess\nif "--registered" in sys.argv:\n'
                '    subprocess.run([sys.executable, __file__, "run", "--", "suite"], check=True, timeout=3)\n'
                'else:\n    assert not admission.closed\n')
            subprocess.run([sys.executable, script, "run", "--registered"], check=True, timeout=5)

    def test_mixed_output_is_excluded(self):
        self.assertTrue(rule_read('{"cmd":"nl -ba SKILL.md | head -100"}'))
        self.assertFalse(rule_read('{"cmd":"cat SKILL.md app.py"}'))
        self.assertFalse(rule_read('{"cmd":"cat SKILL.md && git status"}'))
        self.assertTrue(rule_read('{"cmd":"cat ~/skills/lat/SKILL.md"}'))

    def test_claude_messages_only_and_stream_usage(self):
        body = b'{"model":"claude-sonnet-5-5"}'
        self.assertTrue(allowed("/v1/messages?beta=true", body))
        self.assertFalse(allowed("/v1/responses", body))
        budget = Budget(100)
        req = budget.request("claude-sonnet-5-5")
        budget.observe(b'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":2}}}', req)
        budget.observe(b'data: {"type":"message_delta","usage":{"output_tokens":4}}', req)
        self.assertEqual(budget.tokens, 9)

        budget.observe(b'data: {"type":"message_delta","usage":{"output_tokens":5}}', req)
        self.assertEqual(budget.tokens, 10)
        self.assertEqual(req["input_tokens"], 5)
        self.assertEqual(req["cached_input_tokens"], 2)
        self.assertEqual(req["output_tokens"], 5)

    def test_request_breakdown_separates_interleaved_calls(self):
        budget = Budget(100)
        a = budget.request("gpt-6.2-sol")
        b = budget.request("claude-opus-5-5")
        budget.observe(b'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_creation_input_tokens":7,"cache_read_input_tokens":5}}}', b)
        budget.observe(b'data: {"type":"response.completed","response":{"usage":{"input_tokens":40,"input_tokens_details":{"cached_tokens":30},"output_tokens":5,"total_tokens":45}}}', a)
        budget.observe(b'data: {"type":"message_delta","usage":{"output_tokens":10}}', b)
        result = budget.record()
        self.assertEqual(result["tokens"], 70)
        self.assertEqual(result["limit"], 100)
        self.assertEqual([(r["input_tokens"], r["cached_input_tokens"], r["output_tokens"])
                          for r in result["requests"]], [(40, 30, 5), (15, 5, 10)])
        self.assertFalse(budget.stop.is_set())
