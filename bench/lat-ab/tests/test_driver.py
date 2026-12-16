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
    def test_full_launcher_uses_named_host_loaders_before_detaching(self):
        with tempfile.TemporaryDirectory() as tmp:
            uv = Path(tmp) / "uv"
            uv.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            uv.chmod(0o700)
            launcher = Path(__file__).resolve().parents[1] / "launch.sh"
            env = dict(HOME=tmp, PATH=tmp, CPA_KEY_FILE="fake key path")
            args = subprocess.check_output(["/bin/sh", launcher, "run log", "batch.py", "--new", "ref"],
                                           env=env, text=True).splitlines()
            loader = f"{tmp}/.agents/skills/host-guard/scripts/load-env.py"
            command = ["run", "--no-project", "python", loader, "--file"]
            self.assertEqual(args, [
                *command, f"{tmp}/LoopAgentTeams/.env", "CLAUDE_CODE_OAUTH_TOKEN", "--", "uv",
                *command, f"{tmp}/cliproxyapi/secrets.txt", "local", "--", "uv",
                *command, "fake key path", "--raw", "CPA_MANAGEMENT_KEY", "--", "uv",
                "run", "--no-project", "python", "detached.py", "run log", "batch.py", "--new", "ref"])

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

    def test_normal_content_and_counts_are_not_provider_errors(self):
        budget = Budget(10000)
        req = budget.request("gpt-6.2-sol")
        for obj in [
            dict(error=None, output="quota usage_limit login authentication 429"),
            dict(type="response.completed", response=dict(error=None, output="quota")),
            dict(type="rate_limits.updated", rate_limits=[dict(remaining=429)]),
            dict(type="error", message="quota", code="other"),
            dict(type="error", error=dict(message="429", type="other")),
        ]:
            budget.observe(json.dumps(obj).encode(), req)
        self.assertIsNone(budget.reason)
        self.assertIsNone(budget.record()["trigger"])

    def test_structured_signals_keep_only_known_fields(self):
        for reason, obj in [
            ("quota", dict(type="error", error=dict(type="rate_limit_error", message="private"))),
            ("quota", dict(type="response.failed", response=dict(error=dict(code="insufficient_quota")))),
            ("authentication", dict(error=dict(code="invalid_api_key", message="private"))),
        ]:
            budget = Budget(10000)
            budget.request("gpt-6.2-sol")
            req = budget.request("gpt-6.2-sol")
            req["status"] = 200
            budget.observe(b"data: " + json.dumps(obj).encode(), req)
            self.assertEqual(budget.reason, reason)
            trigger = budget.record()["trigger"]
            self.assertEqual((trigger["request"], trigger["status"]), (2, 200))
            self.assertNotIn("private", json.dumps(budget.record()))
            self.assertTrue(budget.stop.is_set())

    def test_weekly_threshold_and_rejections(self):
        from unittest.mock import Mock
        claude, codex = "claude-sonnet-5-5", "gpt-6.2-sol"
        key = "anthropic-ratelimit-unified-7d-utilization"
        warning = {"anthropic-ratelimit-unified-status": "allowed_warning",
                   "anthropic-ratelimit-unified-7d-status": "allowed_warning",
                   "anthropic-ratelimit-unified-overage-status": "rejected"}
        for model, status, headers, used, source in [
            (claude, 200, warning, None, None),
            (claude, 200, {**warning, key: "0.76"}, .76, None),
            (claude, 200, {key: "0.90"}, .90, key),
            (claude, 200, {key: "private"}, None, None),
            (claude, 200, {"anthropic-ratelimit-unified-status": "rejected"}, None,
             "anthropic-ratelimit-unified-status"),
            (codex, 200, {"x-codex-primary-window-minutes": "300",
                          "x-codex-primary-used-percent": "95"}, None, None),
            (codex, 200, {"x-codex-secondary-window-minutes": "10080",
                          "x-codex-secondary-used-percent": "91"}, None, None),
            (codex, 429, {}, None, "http"), (claude, 403, {}, None, "http"),
            (codex, 401, {}, None, "http"),
        ]:
            budget = Budget(10000)
            req = budget.request(model)
            budget.headers(Mock(status=status, getheader=headers.get), req)
            report = budget.record()
            self.assertNotIn("private", json.dumps(report))
            self.assertEqual(report["requests"][0]["weekly_used"], used)
            if source:
                self.assertEqual(report["trigger"]["source"], source)
                self.assertEqual(report["reason"], "authentication" if status in (401, 403) else "quota")
            else:
                self.assertIsNone(report["trigger"])
                self.assertFalse(budget.stopped())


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


class PoolAndProxy(unittest.TestCase):
    def test_pool_only_reads_enabled_accounts_and_caches_across_rounds(self):
        from unittest.mock import patch
        from pool_usage import Pool
        rows = [dict(provider="codex", auth_index=n, disabled=n == 3) for n in (1, 2, 3)]
        def read(path, payload=None):
            if path == "/v8/management/credentials":
                return dict(files=rows)
            self.assertEqual(path, "/v8/management/requests/api-call")
            self.assertEqual(payload["method"], "GET")
            self.assertEqual(payload["url"], "https://chatgpt.com/backend-api/wham/usage")
            value = {1: 100, 2: 80}[payload["auth_index"]]
            week = dict(limit_window_seconds=604800, used_percent=value)
            short = dict(limit_window_seconds=18000, used_percent=1)
            windows = dict(primary_window=week) if value == 100 else dict(primary_window=short, secondary_window=week)
            return dict(status_code=200, body=json.dumps(dict(rate_limit=windows)))
        with patch("pool_usage.management", side_effect=read) as api, patch("transport.pool", Pool()), \
                patch("pool_usage.time.monotonic", return_value=1000) as clock:
            for t in (1000, 1299, 1300):
                clock.return_value = t
                budget = Budget(100)
                budget.check_pool(budget.request("gpt-6.2-sol"))
                self.assertEqual(budget.record()["trigger"]["source"], "cpa_weekly_pool")
                self.assertEqual(budget.record()["requests"][0]["weekly_used"], .90)
                self.assertEqual(api.call_count, 6 if t == 1300 else 3)

    def test_unknown_pool_stops_without_account_details(self):
        from unittest.mock import patch
        from pool_usage import Pool
        with patch("pool_usage.management", side_effect=ValueError("private")), patch("transport.pool", Pool()), \
                patch("pool_usage.time.sleep"), patch("pool_usage.time.monotonic", return_value=0) as now:
            budget = Budget(100)
            for t in (0, 300, 600, 899):
                now.return_value = t
                budget.check_pool(budget.request("gpt-6.2-sol"))
                self.assertFalse(budget.stopped())
            now.return_value = 900
            budget.check_pool(budget.request("gpt-6.2-sol"))
            self.assertEqual(budget.reason, "quota_unavailable")
            self.assertTrue(budget.stop.is_set())
            self.assertNotIn("private", json.dumps(budget.record()))

    def test_monitoring_errors_do_not_hide_valid_readings(self):
        from unittest.mock import patch
        from pool_usage import Pool
        rows = dict(files=[dict(provider="codex", auth_index=n) for n in range(6)])
        def ok(used):
            window = dict(limit_window_seconds=604800, used_percent=used)
            return dict(status_code=200, body=json.dumps(dict(rate_limit=dict(primary_window=window))))
        errors = [dict(status_code=status, body="private") for status in (401, 403, 429, 503)]
        for value in (20, 100):
            answers = [rows, *errors, ok(80), ok(value)]
            with patch("pool_usage.management", side_effect=answers), patch("transport.pool", Pool()):
                budget = Budget(100)
                req = budget.request("gpt-6.2-sol")
                budget.check_pool(req)
                self.assertEqual(req["weekly_used"], (80 + value) / 200)
                self.assertEqual(req["accounts"], 2)
                self.assertEqual(req["pool_errors"][0], dict(slot=1, reason="usage_http_401"))
                self.assertEqual(len(req["pool_errors"]), 4)
                self.assertEqual(budget.stopped(), value == 100)
                self.assertNotIn("private", json.dumps(req))

    def test_cached_fallback_expires_even_between_polls(self):
        from unittest.mock import patch, call
        from pool_usage import Pool
        pool = Pool()
        with patch("pool_usage.time.monotonic", return_value=0) as now, patch("pool_usage.time.sleep") as wait, \
                patch("pool_usage.read_pool", side_effect=[(.42, 3)] + [TimeoutError("private")] * 3):
            first = pool.sample()
            now.return_value = 610
            fallback = pool.sample()
            self.assertTrue(fallback["pool_fallback"])
            self.assertEqual(fallback["sampled_at"], first["sampled_at"])
            self.assertEqual(wait.call_args_list, [call(1), call(2)])
            now.return_value = 900
            self.assertEqual(pool.sample()["pool_stop"], "quota_unavailable")

    def test_late_recovery_cannot_reset_the_deadline(self):
        from unittest.mock import patch
        from pool_usage import Pool
        pool = Pool()
        with patch("pool_usage.time.monotonic", return_value=0) as now, patch("pool_usage.read_pool") as read:
            read.return_value = (.2, 2)
            pool.sample()
            now.return_value = 899
            def late(errors):
                now.return_value = 901
                return .3, 3
            read.side_effect = late
            self.assertEqual(pool.sample()["pool_stop"], "quota_unavailable")
            now.return_value = 1250
            self.assertEqual(pool.sample()["pool_stop"], "quota_unavailable")
            self.assertEqual(read.call_count, 2)

    def test_long_idle_gap_after_success_refreshes_before_reuse(self):
        from unittest.mock import patch
        from pool_usage import Pool
        with patch("pool_usage.time.monotonic", return_value=0) as now, \
                patch("pool_usage.read_pool", side_effect=[(.325, 2), (.40, 2)]):
            pool = Pool()
            self.assertEqual(pool.sample()["weekly_used"], .325)
            now.return_value = 899
            pool.begin_batch()
            now.return_value = 901
            self.assertEqual(pool.sample()["weekly_used"], .40)

    def test_outage_deadline_does_not_wait_for_slow_reader(self):
        from unittest.mock import patch
        from threading import Event
        from batch import enforce_deadline
        from pool_usage import Pool
        stop, done = Event(), Event()
        with patch("batch.usage_pool", Pool()) as pool, patch("pool_usage.time.monotonic", return_value=0) as now:
            pool.begin_batch()
            now.return_value = 901
            with pool.lock:
                enforce_deadline(stop, done, lambda *_: stop.set())
            self.assertTrue(stop.is_set())

    def test_monitor_polls_without_any_model_requests(self):
        from unittest.mock import patch
        from threading import Event
        from batch import monitor_pool
        from pool_usage import Pool
        stop, done = Event(), Event()
        with tempfile.TemporaryDirectory() as tmp, patch("batch.usage_pool", Pool()), \
                patch("pool_usage.time.monotonic", return_value=0) as now, \
                patch("pool_usage.read_pool", side_effect=[(.325, 2)] * 4 + [(.90, 2)]) as read:
            def advance(seconds):
                self.assertEqual(seconds, 300)
                now.return_value += seconds
                if now.return_value > 1200:
                    done.set()
            with patch.object(done, "wait", side_effect=advance):
                monitor_pool(Path(tmp), stop, done, lambda *_: stop.set())
            self.assertTrue(stop.is_set())
            self.assertEqual(read.call_count, 5)
            records = (Path(tmp) / "pool.jsonl").read_text().splitlines()
            self.assertEqual(json.loads(records[-1])["weekly_used"], .90)

    def test_batch_records_idle_weekly_quota_stop(self):
        self.check_batch_pool_stop(
            reading_age=0, weekly_used=.90, reason="quota", source="cpa_weekly_pool_monitor")

    def test_batch_records_idle_outage_deadline_stop(self):
        self.check_batch_pool_stop(
            reading_age=901, weekly_used=.325, reason="quota_unavailable", source="cpa_pool_deadline")

    def check_batch_pool_stop(self, reading_age, weekly_used, reason, source):
        from argparse import Namespace
        from threading import Event
        from unittest.mock import Mock, patch
        from batch import batch

        # Offline launch stands in for a round blocked in a tool call.
        round_stopped = Event()

        def launch(args):
            self.assertTrue(args.budget.stop.wait(3))
            round_stopped.set()
            raise SystemExit("batch stopped")

        def sample():
            if reading_age >= 900:
                # The management read has no result until the deadline stops the round.
                self.assertTrue(round_stopped.wait(3))
            return dict(weekly_used=weekly_used)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = root / "lock.json"
            lock.write_text(json.dumps(dict(selected=[
                dict(id=1, project="lat"), dict(id=2, project="morari")])))
            args = Namespace(lock=lock, ids=[1, 2], old="base", new=None, token_cap=1,
                             binary=lock, out=root / "batch", tracker=root)
            pool = Mock(last_reading=-reading_age, sample=Mock(side_effect=sample))
            with patch("batch.usage_pool", pool), patch("batch.time.monotonic", return_value=0), \
                    patch("batch.launch", side_effect=launch), \
                    patch.dict("os.environ", {"CPA_MANAGEMENT_KEY": "offline-fixture"}, clear=True):
                with self.assertRaises(SystemExit) as exit_status:
                    batch(args)
            summary = json.loads((args.out / "batch.json").read_text())
            self.assertTrue(summary["stopped"])
            self.assertEqual(summary.get("stop_cause"), dict(reason=reason, source=source))
            self.assertIn("batch.json", str(exit_status.exception))
            self.assertIn(reason, str(exit_status.exception))

    def test_help_is_not_a_question(self):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "record").mkdir()
            (root / "issue.json").write_text(json.dumps(dict(title="demo", body="abc", comments=[])))
            ask = root / "ask"
            ask.symlink_to(Path(__file__).resolve().parents[1] / "tracker.py")
            for q in (["--help"], ["question", "--help"], ["是否確認？"], ["What time?"], ["abc"]):
                subprocess.run([sys.executable, ask, *q], env=dict(os.environ, HOME=tmp), check=True, capture_output=True)
            lines = (root / "record/questions.jsonl").read_text().splitlines()
            self.assertEqual([json.loads(line)["kind"] for line in lines], ["confirmation", "clarification", "other"])


class Supplement(unittest.TestCase):
    def test_scoped_jobs(self):
        rows = [dict(id=i, project="LAT") for i in range(3)]
        self.assertEqual(plan(rows, [1, 2], "p", "p", "questions"),
                         [(1, "next", "p"), (2, "next", "p")])
        with self.assertRaises(ValueError):
            plan(rows, [1, 2], "p", "p", "spec")
        specs = [dict(r, tickets=[1, 2]) for r in rows]
        with self.assertRaises(ValueError):
            plan([dict(r, tickets=[]) for r in rows], [1, 2], "p", "p", "spec")
        self.assertEqual(plan(specs, [1, 2], "p", "p", "spec"),
                         [(1, "local", "p"), (1, "next", "p"),
                          (2, "local", "p"), (2, "next", "p")])
        with self.assertRaises(ValueError):
            plan(specs, [1, 2], "old", "new", "spec")

    def test_compaction_requires_a_new_controller_boundary(self):
        from driver import boundaries
        with tempfile.TemporaryDirectory() as tmp:
            projects = Path(tmp)
            child = projects / "worker.jsonl"
            marker = '{"type":"system","subtype":"compact_boundary"}\n'
            child.write_text(marker)
            path = projects / "controller.jsonl"
            path.write_text('{"type":"assistant"}\n')
            self.assertEqual(boundaries(projects, "controller"), 0)
            path.write_text(marker * 2)
            self.assertEqual(boundaries(projects, "controller"), 2)

    def test_claude_summary_separates_forced_compaction_from_codex_checklist(self):
        from round import summarize
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            record = out / "record"
            record.mkdir()
            for key in ("state.json", "resources.json", "skills.json"):
                (record / key).write_text("{}")
            (record / "spec-controller").write_text("controller")
            (record / "events.jsonl").write_text('{"type":"usage","model":"claude-opus-5-5","tokens":30}\n')
            for forced in (False, True):
                if forced:
                    (record / "compact-time").touch()
                summarize(out, 10, 0)
                metrics = json.loads((out / "round.json").read_text())
                self.assertEqual(metrics["forced_compaction"], forced)
                self.assertNotIn("compression", metrics)
                from batch import compaction_result
                self.assertEqual(compaction_result(out), "observed" if forced else "workflow incomplete")

    def test_retry_only_the_ungraded_failed_arm(self):
        rows = [dict(id=1, project="LAT", tickets=[1, 2])]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            arm = root / "1-next"
            arm.mkdir()
            (arm / "attempt.json").write_text("{}")
            from batch import sample_identity
            previous = dict(stopped=False, jobs=[[1, "next", "p"], [1, "local", "p"]],
                            sample=sample_identity(rows, "spec"))
            (root / "batch.json").write_text(json.dumps(previous))
            (root / "environment.json").write_text('["1-next"]')
            self.assertEqual(plan(rows, [1], "p", "p", "spec", arm), [(1, "next", "p")])
            with self.assertRaises(ValueError):
                plan(rows, [1], "p", "p", "questions", arm)
            for tickets in ([], [3, 4]):
                with self.assertRaises(ValueError):
                    plan([dict(rows[0], tickets=tickets)], [1], "p", "p", "spec", arm)
            (arm / "verdict.json").write_text('"incorrect"')
            with self.assertRaises(ValueError):
                plan(rows, [1], "p", "p", "spec", arm)

    def test_ready_marker_with_controller_footer_or_done_prefix(self):
        from driver import tickets_ready
        for answer in ("TICKETS_READY", "NO REPLY: tickets split TICKETS_READY", "Spec ready.\nTICKETS_READY\n\nDECIDE: D2 r1",
                       "DONE: TICKETS_READY — split into three tickets"):
            self.assertTrue(tickets_ready(answer))
        for answer in ("DONE: delivered", "I will print TICKETS_READY later", "TICKETS_READYISH"):
            self.assertFalse(tickets_ready(answer))

    def test_pending_decision_reaches_resumed_session(self):
        import driver
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "issue.json").write_text("{}")
            (root / "projects").mkdir()
            prompts = []
            session_id = None

            def command(argv, *, text):
                nonlocal session_id
                if argv[0] == "ask":
                    self.assertEqual(argv, ["ask", "TICKETS_READY\nDECIDE: D2 r1"])
                    return "proxy reply"
                self.assertEqual(argv[0], "claude")
                session, prompt = argv[-2:]
                self.assertEqual(argv[:-2], ["claude", "-p", "--model", "claude-opus-5-5", "--effort", "medium",
                                              "--dangerously-skip-permissions", "--output-format", "json",
                                              "--resume" if prompts else "--session-id"])
                if not prompts:
                    session_id = session
                self.assertEqual(session, session_id)
                prompts.append(prompt)
                if len(prompts) == 1:
                    answer = "TICKETS_READY\nDECIDE: D2 r1"
                elif len(prompts) == 2:
                    self.assertEqual(prompt, "/compact")
                    (root / "projects" / (session + ".jsonl")).write_text(
                        '{"type":"system","subtype":"compact_boundary"}\n')
                    answer = ""
                else:
                    self.assertEqual(len(prompts), 3)
                    self.assertIn("proxy reply", prompt)
                    answer = "DONE: delivered"
                return json.dumps(dict(session_id=session, result=answer))

            with patch.object(driver, "HOME", root), patch.object(driver, "RECORD", root), \
                    patch.object(driver.sp, "check_output", side_effect=command):
                driver.run_spec({"reopens": 0}, {"version": "next"}, "fixture")
            self.assertEqual(len(prompts), 3)
