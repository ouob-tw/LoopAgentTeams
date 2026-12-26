import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from threading import Event
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/block-start-ack.py'


def load_hook():
    spec = importlib.util.spec_from_file_location('block_start_ack_under_test', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_hook(command, launcher='vude'):
    env = {k: v for k, v in os.environ.items() if k != 'HCOM_LAUNCHED_BY'}
    if launcher:
        env['HCOM_LAUNCHED_BY'] = launcher
    payload = json.dumps({'tool_name': 'Bash', 'tool_input': {'command': command}})
    with tempfile.TemporaryDirectory() as home:
        env.update(HOME=home, XDG_CONFIG_HOME=home, XDG_STATE_HOME=home)
        return subprocess.run([sys.executable, str(SCRIPT)], input=payload, env=env,
                              text=True, capture_output=True)


class BlockStartAckTests(unittest.TestCase):
    def test_subprocess_cannot_reach_parent_key_path(self):
        hook = load_hook()
        with tempfile.TemporaryDirectory() as parent:
            key_dir = Path(parent) / 'lat'
            key_dir.mkdir()
            parent_key = key_dir / 'openrouter.env'
            parent_key.touch(mode=0o600)

            def check_env(*args, env, **kwargs):
                for variable in ('HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'):
                    self.assertNotEqual(Path(env[variable]).resolve(), Path(parent))
                with patch.dict(os.environ, env, clear=True):
                    with self.assertRaises(FileNotFoundError):
                        hook.decision_key()

            with patch.dict(os.environ, HOME=parent, XDG_CONFIG_HOME=parent, XDG_STATE_HOME=parent), \
                    patch.object(subprocess, 'run', side_effect=check_env) as run:
                run_hook("hcom send @vude -- 'Understood; using the issue.'")
                run.assert_called_once()

    def test_model_checks_short_and_ack_like_messages_after_rules(self):
        hook = load_hook()
        for message in ('狀' * 249, 'Understood; ' + 'x' * 250,
                        'Starting; found ' + 'x' * 250):
            with self.subTest(message=message), patch.object(
                    hook, 'decision_probability', side_effect=[0.7999, 0.8]) as decide:
                self.assertFalse(hook.only_acknowledges(message))
                self.assertTrue(hook.only_acknowledges(message))
                self.assertEqual([call.args for call in decide.call_args_list], [(message,), (message,)])

    def test_model_skips_rule_hits_long_reports_and_empty_messages(self):
        hook = load_hook()
        with patch.object(hook, 'decision_probability') as decide:
            self.assertTrue(hook.only_acknowledges('Received, starting now.'))
            self.assertFalse(hook.only_acknowledges('狀' * 250))
            self.assertFalse(hook.only_acknowledges('狀' * 251))
            self.assertFalse(hook.only_acknowledges(''))
            decide.assert_not_called()

    def test_bypass_skips_rules_and_model(self):
        hook = load_hook()
        payload = json.dumps({'tool_input': {'command': "ACK_GUARD=off hcom send @vude -- 'ok'"}})
        with patch.dict(os.environ, HCOM_LAUNCHED_BY='vude'), \
                patch.object(hook.sys, 'stdin', io.StringIO(payload)), \
                patch.object(hook, 'only_acknowledges') as check:
            self.assertEqual(hook.main(), 0)
            check.assert_not_called()

    def test_missing_key_falls_back_and_logs_without_http(self):
        hook = load_hook()
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {
                'XDG_CONFIG_HOME': home, 'XDG_STATE_HOME': home}, clear=False):
            with patch.object(hook.urllib.request, 'build_opener') as opener:
                self.assertFalse(hook.only_acknowledges('Understood; using the issue.'))
                opener.assert_not_called()
            log = Path(home) / 'lat/noreply-decisions.jsonl'
            self.assertIn('missing_key', log.read_text())

    def test_decision_uses_fake_http_and_masks_credentials(self):
        hook = load_hook()

        class Response:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit):
                return b'{"answers":{"q":{"noul":0.85}},"usage":{"cost":0.01}}'

        class Opener:
            def __init__(self):
                self.request = None

            def open(self, request, timeout):
                if (request.full_url != 'https://openrouter.ai/api/v1/decisions'
                        or request.method != 'POST' or timeout != 2
                        or request.get_header('Authorization') != 'Bearer test-key-123'
                        or request.get_header('Content-type') != 'application/json'):
                    raise urllib.error.URLError('unexpected request envelope')
                payload = json.loads(request.data)
                question = payload['questions']['q']
                if (payload['model'] != 'liquid/d1.3-20261210'
                        or payload['provider'] != {'data_collection': 'deny'}
                        or not isinstance(payload['state'], str)
                        or question != {
                            'type': 'noul',
                            'instructions': 'The text is a message an AI agent sent to the agent that gave it a task. '
                                            'Does it only acknowledge the task or announce that work is starting '
                                            'or under way, with nothing else the receiver can use?',
                            'criteria': {
                                'true': 'It only says received, understood, starting or still working, or restates '
                                        'the task, scope, limits, plan or estimated time.',
                                'false': 'It carries any result, finding, verdict, delivered file or commit, blocker, '
                                         'question, request, correction, disagreement, decision, risk, change of '
                                         'plan, or a state change others wait for.',
                            },
                        }):
                    raise urllib.error.URLError('unexpected request body')
                self.request = request
                return Response()

        with tempfile.TemporaryDirectory() as home:
            key_dir = Path(home) / 'lat'
            key_dir.mkdir()
            key = key_dir / 'openrouter.env'
            key.write_text('OPENROUTER_API_KEY=test-key-123\n')
            key.chmod(0o600)
            opener = Opener()
            fixture_value = 'demo1234'
            with patch.dict(os.environ, {'XDG_CONFIG_HOME': home, 'XDG_STATE_HOME': home}, clear=False), \
                    patch.object(hook.urllib.request, 'build_opener', return_value=opener):
                self.assertTrue(hook.only_acknowledges(
                    f'Staging DB: postgresql://reviewer:{fixture_value}@db:5432/app\n'
                    'The temporary password is maple cabin seven.\n'
                    'Password is: apple tree eight.\n'
                    'Password is\nriver stone nine.\n'
                    'Contact user@example.com, reference test-key-123'))
            payload = json.loads(opener.request.data)
            self.assertEqual(payload['state'],
                             'Staging DB: postgresql://[MASKED]@db:5432/app\n'
                             'The temporary password is [MASKED]\n'
                             'Password is: [MASKED]\n'
                             'Password is\n[MASKED]\n'
                             'Contact [EMAIL], reference [MASKED]')
            row = json.loads((key_dir / 'noreply-decisions.jsonl').read_text())
            self.assertEqual(set(row), {'model', 'probability', 'cost', 'latency_ms'})
            self.assertEqual((row['probability'], row['cost']), (0.85, 0.01))

    def test_the_next_decision_uses_the_host_settings(self):
        hook = load_hook()
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {
                'HOME': home, 'XDG_CONFIG_HOME': home, 'XDG_STATE_HOME': f'{home}/state'}):
            settings = Path(home) / 'lat/models.toml'
            settings.parent.mkdir()
            asked = []

            def answer(request, result, timeout):
                asked.append(json.loads(request.data)['model'])
                result.put((0.9, 0, None))

            with patch.object(hook, 'decision_key', return_value='test-key-123'), \
                    patch.object(hook, 'request_decision', answer):
                hook.only_acknowledges('Understood; using the issue.')
                settings.write_text('[uses]\ndecision-model = "liquid/d9"\n')
                hook.only_acknowledges('Understood; using the issue.')
            self.assertEqual(asked, ['liquid/d1.3-20261210', 'liquid/d9'])
            log = (Path(home) / 'state/lat/noreply-decisions.jsonl').read_text().splitlines()
            self.assertEqual([json.loads(line)['model'] for line in log], asked)

    def test_http_failure_and_total_deadline_fall_back(self):
        hook = load_hook()
        release = Event()

        def stall(request, timeout):
            release.wait(5)
            raise TimeoutError

        with tempfile.TemporaryDirectory() as home, patch.dict(
                os.environ, HOME=home, XDG_CONFIG_HOME=home, XDG_STATE_HOME=home), \
                patch.object(hook, 'decision_key', return_value='fake-key'), \
                patch.object(hook.urllib.request, 'build_opener') as build:
            opener = build.return_value
            opener.open.side_effect = urllib.error.HTTPError(
                'https://openrouter.ai/api/v1/decisions', 503, 'unavailable', {}, None)
            self.assertFalse(hook.only_acknowledges('Understood; using the issue.'))
            opener.open.reset_mock()
            opener.open.side_effect = stall
            try:
                start = hook.time.monotonic()
                self.assertFalse(hook.only_acknowledges('Understood; using the issue.'))
                self.assertLess(hook.time.monotonic() - start, 4)
            finally:
                release.set()
            self.assertEqual(opener.open.call_args.kwargs['timeout'], 2)
            log = Path(home) / 'lat/noreply-decisions.jsonl'
            self.assertEqual([json.loads(line)['fallback'] for line in log.read_text().splitlines()],
                             ['http_error', 'timeout'])


    def test_acknowledgement_to_launcher_is_blocked_with_the_way_out(self):
        for command in (
            "hcom send @vude --intent ack --name bape -- 'Received, starting now.'",
            'hcom send @vude --name bape -- ok',
            "hcom send @vude --name bape -- 'Accepted #78; will implement the label store, "
            "run affected tests, then commit.'",
            "hcom send @vude --intent inform --name bape -- 'Starting #79 in the assigned "
            "worktree. I will read the issue and implement only this scope.'",
            "hcom send @vude --name bape -- 'Re-reviewing only edf2446..abcbe28, read-only.'",
            "hcom send @vude --name bape -- 'Ack. Will gather the evidence after the gate ends.'",
            "hcom send @vude --name bape -- 'Review underway against dev...HEAD, read-only.'",
            "hcom send @vude --name bape -- '收到，開始做'",
            "cd /repo && hcom send @vude --name bape -- 'I will review the pinned diff.'",
            "hcom --name bape send @vude -- 'Starting the review.'",
            "hcom send @vude --name bape -- 'I am applying the LAT QA workflow; drafting four scenarios.'",
        ):
            with self.subTest(command=command):
                result = run_hook(command)
                self.assertEqual(result.returncode, 2)
                self.assertIn('ACK_GUARD=off hcom send @vude', result.stderr)

    def test_launcher_base_name_counts_as_the_launcher(self):
        result = run_hook("hcom send @luna --name bape -- 'Starting now.'", launcher='x-luna')
        self.assertEqual(result.returncode, 2)

    def test_results_blockers_questions_and_other_recipients_pass(self):
        for command in (
            "hcom send @vude --intent ack --name bape -- 'Final QA on 09c3018: AC1-AC7 PASS.'",
            "hcom send @vude --name bape -- 'Review complete: FAIL, three reproductions.'",
            "hcom send @vude --name bape -- 'Re-review da276ae..ce01b13: no findings.'",
            "hcom send @vude --name bape -- 'Starting the deploy; I am blocked on the port.'",
            "hcom send @vude --name bape -- 'I will wait; should I use port 7100?'",
            "hcom send @vude --name bape -- 'Review underway. Found likely blocker in parse().'",
            "hcom send @vude --name bape -- 'ok: lidan line has no running process.'",
            "hcom send @vude --name bape -- 'Received the hand-over a1089651; screenshot saved.'",
            "hcom send @vude --intent request --name bape -- 'Starting now.'",
            "hcom send @vude --name bape --file /tmp/report.md",
            "hcom send @vude --thread plan --name bape -- 'Starting now.'",
            "hcom send @vude --name bape <<'EOF'\nStarting now.\nEOF",
            "hcom send @luna --name bape -- 'Starting now.'",
            "hcom send @vude @luna --name bape -- 'Starting now.'",
            "hcom send @vude-t463- --name bape -- 'Starting now.'",
            "ACK_GUARD=off hcom send @vude --name bape -- 'Starting now.'",
            "echo 'hcom send @vude -- Starting now.'",
            "hcom send @vude --name bape -- 'Starting now.",
            "hcom send @vude --intent=request --name bape -- 'Starting now.'",
            "ACK_GUARD=off; hcom send @vude --name bape -- 'Starting now.'",
            "hcom send @vude --name bape -- 'I am not sure which port to use.'",
            "hcom send @vude --name bape -- 'I will stop here, context is almost full.'",
            "hcom send @vude --name bape -- 'Working tree is clean; all 42 tests green.'",
            "hcom send @vude --name bape -- 'Checking: tests show 3 regressions.'",
            "hcom send @vude --name bape -- 'Starting over: the worktree was wiped.'",
            "hcom send @vude --name bape -- '開始前想確認一下用哪個 port'",
        ):
            with self.subTest(command=command):
                result = run_hook(command)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_agent_without_a_launcher_is_never_blocked(self):
        result = run_hook("hcom send @vude --name bape -- 'Starting now.'", launcher=None)
        self.assertEqual(result.returncode, 0)

    def test_unreadable_payload_never_blocks(self):
        with tempfile.TemporaryDirectory() as home:
            env = dict(os.environ, HOME=home, XDG_CONFIG_HOME=home, XDG_STATE_HOME=home,
                       HCOM_LAUNCHED_BY='vude')
            result = subprocess.run([sys.executable, str(SCRIPT)], input='not json',
                                    env=env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
