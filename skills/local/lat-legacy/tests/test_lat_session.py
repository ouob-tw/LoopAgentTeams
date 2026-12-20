"""CLI contract tests; only disposable local files, no Codex/model calls."""
import json
import argparse
from datetime import datetime, timedelta, timezone
import importlib.util
from unittest.mock import patch
import os
from pathlib import Path
import re
import subprocess
import shutil
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/lat-session.py'
SKILL = SCRIPT.parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import leak_check  # noqa: E402
import cached_script  # noqa: E402
PANEL = SKILL / 'herdr-panel/lat_panel.py'
SESSION = '11111111-1111-4111-8111-111111111111'
OTHER = '22222222-2222-4222-8222-222222222222'
SEPARATOR = '\n\n' + '─' * 20 + '\n\n'


def setUpModule():
    # No test may run a real reap against the host; tests that check the call replace this.
    patcher = patch.dict(os.environ, LAT_REAP_COMMAND='true')
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


HCOM_TEST_NAMES = ('orch', 'next-orch', 'nifo-bind-lezo', 'upgraded-orch', 'team-task-orch',
                   'orch-two')


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        leak_check.register(self, self.root)
        self.addCleanup(self.temp.cleanup)
        self.work = self.root / 'work'
        self.work.mkdir()
        (self.work / '.git').mkdir()
        self.progress = self.work / 'progress.md'
        self.progress.write_text('Existing tracker links and progress\n')
        self.decisions = self.work / 'decisions'
        self.decisions.mkdir()
        self.tasks = self.work / '.lat/tasks'
        self.tasks.mkdir(parents=True)
        self.record = self.work / '.lat/sessions' / f'{SESSION}.json'
        self.binary = self.root / 'bin'
        self.binary.mkdir()
        self.fake_uv_log = self.root / 'fake-uv.log'
        uv = self.binary / 'uv'
        uv.write_text(
            '#!/bin/sh\n'
            'printf \'%s\\n\' "$$ $*" >> "$FAKE_UV_LOG"\n'
            "trap 'exit 0' TERM INT\n"
            'while :; do sleep 0.05; done\n'
        )
        uv.chmod(0o755)
        self.addCleanup(self.stop_fake_watchers)
        # activate resolves --hcom-name against HCOM; tests list the names they activate with.
        self.hcom_list = self.root / 'hcom-list.json'
        self.set_hcom_agents(*HCOM_TEST_NAMES)
        hcom = self.binary / 'hcom'
        hcom.write_text(
            '#!/bin/sh\n'
            'case "$*" in "list --json"|"list --json --name "*) ;;\n'
            '  "events --type life --agent "*" --action stopped --full --last 1")\n'
            '    printf \'%s\\n\' "$*" >> "$FAKE_HCOM_EVENTS.args"\n'
            '    [ -f "$FAKE_HCOM_EVENTS" ] && cat "$FAKE_HCOM_EVENTS"; exit 0;;\n'
            '  *) exit 2;; esac\n'
            'while IFS= read -r line; do printf \'%s\\n\' "$line"; done < "$FAKE_HCOM_LIST"\n'
        )
        self.hcom_events = self.root / 'hcom-events.jsonl'
        hcom.chmod(0o755)
        # The delivery tracker check reads each ledger ticket with `gh api`; by default every
        # ticket is closed and clean, with empty cleanup and triage lists by default.
        (self.work / 'docs/agents').mkdir(parents=True)
        (self.work / 'docs/agents/issue-tracker.md').write_text('always pass `-R acme/work`\n')
        self.tracker_issue = self.root / 'tracker-issue.json'
        self.tracker_issue.write_text('{"state": "closed", "labels": []}')
        self.triage_backlog = self.root / 'triage-backlog.json'
        self.triage_backlog.write_text('[[]]')
        gh = self.binary / 'gh'
        gh.write_text(
            '#!/bin/sh\n'
            'if [ "$#" = 4 ] && [ "$1" = api ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then\n'
            '  case "$2" in "repos/acme/work/issues?state=open&labels=needs-triage&sort=created&direction=asc&per_page=100")\n'
            '    cat "$FAKE_TRIAGE_BACKLOG"; exit $?;; esac\n'
            'fi\n'
            '[ $# = 2 ] && [ "$1" = api ] || { echo "unknown gh invocation: $*" >&2; exit 1; }\n'
            'case "$2" in "repos/acme/work/issues?state=open&labels="*) echo "[]"; exit 0;; esac\n'
            'case "$2" in "repos/acme/work/issues/"*[!0-9]*|"repos/acme/work/issues/") ;;\n'
            '  "repos/acme/work/issues/"*) cat "$FAKE_TRACKER_ISSUE"; exit 0;; esac\n'
            'echo "unknown gh invocation: $*" >&2; exit 1\n')
        gh.chmod(0o755)

    def set_hcom_agents(self, *names):
        self.hcom_list.write_text(json.dumps([dict(name=name) for name in names]) + '\n')

    def cli(self, *args, payload=None, session=SESSION, claude_session='', extra_env=None,
            watch_args=True, script=SCRIPT, cwd=None):
        args = list(args)
        if args and args[0] == 'activate' and watch_args:
            if '--hcom-name' not in args:
                args += ['--hcom-name', 'orch']
            if '--tasks' not in args:
                args += ['--tasks', self.tasks]
        env = self.cli_environment(session, claude_session, extra_env)
        executable, *command = cached_script.command(script, *args)
        return subprocess.run([executable, *getattr(self, 'cli_prefix', ()), *command],
                              input=json.dumps(payload) if payload is not None else '',
                              text=True, capture_output=True, env=env, cwd=cwd or self.work)

    def cli_environment(self, session=SESSION, claude_session='', extra_env=None):
        env = dict(os.environ, CODEX_THREAD_ID=session,
                   CLAUDE_CODE_SESSION_ID=claude_session,
                   XDG_CONFIG_HOME=str(self.root / '.config'),
                   XDG_STATE_HOME=str(self.root / '.local/state'))
        for variable in ('HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID',
                         'HERDR_PLUGIN_CONFIG_DIR', 'HCOM_INSTANCE_NAME'):
            env.pop(variable, None)
        env['HERDR_PLUGIN_CONFIG_DIR'] = str(self.root / 'plugin-config')
        env['FAKE_UV_LOG'] = str(self.fake_uv_log)
        env['FAKE_HCOM_LIST'] = str(self.hcom_list)
        env['FAKE_TRACKER_ISSUE'] = str(self.tracker_issue)
        env['FAKE_TRIAGE_BACKLOG'] = str(self.triage_backlog)
        env['FAKE_HCOM_EVENTS'] = str(self.hcom_events)
        env['LAT_REPORTS_DIR'] = str(self.root / 'reports')
        env['PATH'] = f'{self.binary}:{env["PATH"]}'
        # The activation check for unregistered sessions has its own tests.
        env['HCOM_LAUNCHED_BY'] = 'tester'
        env.update(extra_env or {})
        return env

    def activate(self, session=SESSION, duty=True, draft=True):
        result = self.cli('activate', '--workspace', self.work,
                          '--progress', self.progress, '--decisions', self.decisions,
                          session=session)
        self.assertEqual(result.returncode, 0, result.stderr)
        if duty:
            self.record_duty(session=session)
        if draft:
            self.seed_draft(session)

    def seed_draft(self, session=SESSION, at='2999-01-01T00:00:00+00:00'):
        """A goal draft for the current round; by default newer than any ledger row, so the
        draft check stays out of the tests about other checks."""
        record = json.loads((self.work / '.lat/sessions' / f'{session}.json').read_text())
        round_number = len(record.get('history', [])) + 1
        path = self.work / '.lat/unattended' / f'{session}-r{round_number}.draft.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(dict(goal='修好登入頁', done=['能登入'], at=at)))
        return path

    def record_duty(self, text='整理看板名冊', expected='名冊顯示職責', session=SESSION,
                    client='codex', extra_env=None):
        extra = dict(extra_env or {})
        if client == 'claude':
            extra['CLAUDE_CODE_SESSION_ID'] = session
        return self.cli('duty', '--client', client, '--workspace', self.work, '--text', text,
                        '--expected', expected, session=session, extra_env=extra)

    def duty_file(self, session=SESSION):
        return self.root / 'reports' / f'{session}.duty.json'

    def test_hook_and_deactivate_keep_ownership_after_helper_directory_changes(self):
        installed = self.root / 'installed-lat'
        shutil.copytree(SKILL, installed)
        installed_script = installed / 'scripts/lat-session.py'
        self.activate()
        pid = self.watcher_pid()
        self.addCleanup(self.stop_process_group, pid)
        self.wait_for(self.fake_uv_log.exists)
        for source in ('compact', 'resume'):
            result = self.cli('hook', script=installed_script, payload=dict(
                hook_event_name='SessionStart', source=source, cwd=str(self.work),
                session_id=SESSION))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('recovery error', result.stdout)
            self.assertEqual(self.watcher_pid(), pid)
        self.assertEqual(len(self.fake_uv_log.read_text().splitlines()), 1)
        result = self.cli('deactivate', '--workspace', self.work,
                          script=installed_script)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.wait_for(lambda: not self.process_exists(pid))
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())

    def stop_process_group(self, pid):
        try:
            os.killpg(pid, 15)
        except ProcessLookupError:
            pass

    def test_recovery_restart_uses_record_skill_directory_from_another_helper(self):
        installed = self.root / 'installed-lat'
        shutil.copytree(SKILL, installed)
        self.activate()
        pid = self.watcher_pid()
        self.stop_process_group(pid)
        self.wait_for(lambda: not self.process_exists(pid))
        self.fake_uv_log.write_text('')
        result = self.cli('hook', script=installed / 'scripts/lat-session.py', payload=dict(
            hook_event_name='SessionStart', source='resume', cwd=str(self.work),
            session_id=SESSION))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('recovery error', result.stdout)
        self.assertNotEqual(self.watcher_pid(), pid)
        self.wait_for(lambda: bool(self.fake_uv_log.read_text()))
        self.assertIn(str(SKILL / 'scripts/lat-watch.py'), self.fake_uv_log.read_text())
        self.assertNotIn(str(installed), self.fake_uv_log.read_text())

    def start_watcher_command(self, script, **overrides):
        values = dict(workspace=str(self.work), orchestrator='orch',
                      tasks=str(self.tasks), decisions=str(self.decisions))
        values.update(overrides)
        command = [str(self.binary / 'uv'), 'run', '--no-project', 'python', str(script), 'run']
        for key, value in values.items():
            command += [f'--{key}', value]
        process = subprocess.Popen(command, env=self.cli_environment(),
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=True)
        self.addCleanup(self.terminate_process, process)
        self.work.joinpath('.lat/watch', f'{SESSION}.pid').write_text(str(process.pid))
        return process

    def test_activate_keeps_existing_watcher_from_another_directory(self):
        installed = self.root / 'installed-lat'
        shutil.copytree(SKILL, installed)
        script = installed / 'scripts/lat-session.py'
        args = ('activate', '--workspace', self.work, '--progress', self.progress,
                '--decisions', self.decisions)
        result = self.cli(*args, script=script)
        self.assertEqual(result.returncode, 0, result.stderr)
        pid = self.watcher_pid()
        self.stop_process_group(pid)
        self.wait_for(lambda: not self.process_exists(pid))
        process = self.start_watcher_command(SKILL / 'scripts/lat-watch.py')
        rerun = self.cli(*args, script=script)
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        self.assertEqual(self.watcher_pid(), process.pid)
        result = self.cli('deactivate', '--workspace', self.work,
                          script=script)
        self.assertEqual(result.returncode, 0, result.stderr)
        process.wait(timeout=3)

    def test_deactivate_does_not_stop_unrelated_watcher_arguments_or_script(self):
        self.activate()
        pid = self.watcher_pid()
        self.stop_process_group(pid)
        self.wait_for(lambda: not self.process_exists(pid))
        for changed in ('workspace', 'orchestrator', 'tasks', 'decisions', 'script'):
            with self.subTest(changed=changed):
                script = SKILL / 'scripts/lat-watch.py'
                overrides = {changed: 'unrelated'} if changed != 'script' else {}
                if changed == 'script':
                    script = SKILL / 'scripts/other-watch.py'
                process = self.start_watcher_command(script, **overrides)
                result = self.cli('deactivate', '--workspace', self.work)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIsNone(process.poll())
                self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
                self.terminate_process(process)

    def stop_hook(self, message='Question\nDECIDE: LAT-A r1', client='codex', **overrides):
        payload = dict(hook_event_name='Stop', cwd=str(self.work), session_id=SESSION,
                       stop_hook_active=False, last_assistant_message=message)
        payload.update(overrides)
        return self.cli('hook', '--client', client, payload=payload, session=OTHER)

    def declare_wait(self, active=True, **extra):
        waits = self.work / '.lat/watch/waits'
        waits.mkdir(parents=True, exist_ok=True)
        declaration = dict(agent='orch', kind='agent', target='worker', active=active,
                           declared_at=0, declared_at_utc='1970-01-01T00:00:00+00:00',
                           deadline_at=3000)
        declaration.update(extra)
        (waits / 'orch.json').write_text(json.dumps(declaration))

    def setup_decision_hook(self, root):
        config = root / '.config'
        test_state = root
        key = config / 'lat/openrouter.env'
        key.parent.mkdir(parents=True, exist_ok=True)
        fake = root / 'fake-decision-http'
        fake.mkdir()
        wrapper = fake / 'fake_http.py'
        wrapper.write_text("""
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import socket
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import OpenerDirector

def no_network(*args, **kwargs):
    raise AssertionError('Network access is forbidden in this test')

def fake_open(self, request, data=None, timeout=None):
    assert request.full_url == 'https://openrouter.ai/api/v1/decisions'
    assert request.get_method() == 'POST'
    assert request.get_header('Authorization') == 'Bearer fixture-key'
    assert request.get_header('Content-type') == 'application/json'
    assert timeout == 2
    body = json.loads(request.data)
    assert set(body) == {'model', 'state', 'questions', 'provider'}
    assert body['model'] == 'liquid/d1.3-20261210'
    assert isinstance(body['state'], str) and 0 < len(body['state']) <= 4000
    assert body['provider'] == {'data_collection': 'deny'}
    # SHA-256 of the question from the final #957 report, with sorted JSON keys.
    question = json.dumps(body['questions'], sort_keys=True).encode()
    assert hashlib.sha256(question).hexdigest() == '47d3fc33cb0b61ab9af98186176a7a4ad32801bc4d6e99f11bb53e376852298a'
    root = Path(os.environ['DECISION_FIXTURE'])
    with (root / 'requests.jsonl').open('a') as stream:
        stream.write(json.dumps(body) + '\\n')
    reply = (root / 'reply').read_text()
    if reply == 'stall':
        time.sleep(10)
    if reply == 'http_error':
        raise HTTPError(request.full_url, 503, 'fixture private error', {}, io.BytesIO())
    if reply == 'socket_timeout':
        raise URLError(TimeoutError())
    response = io.BytesIO(reply.encode())
    response.status = 200
    return response

socket.socket.connect = no_network
OpenerDirector.open = fake_open
sys.argv.pop(0)
sys.path[0] = str(Path(sys.argv[0]).parent)
runpy.run_path(sys.argv[0], run_name='__main__')
""")
        self.cli_prefix = (wrapper,)
        env = dict(HOME=str(root), XDG_CONFIG_HOME=str(config), XDG_STATE_HOME=str(test_state),
                   DECISION_FIXTURE=str(fake))
        return env, key, fake, test_state / 'lat/noreply-decisions.jsonl'

    def check_decision_hook(self, key, fake, log, stop, announce, help_hint):
        requests = fake / 'requests.jsonl'
        reply = fake / 'reply'
        rule_message = 'NO REPLY: 請你確認'
        body = 'Password reset: please check your inbox\n請在手機掃碼\nNO REPLY: 處理中'

        self.assertIn(help_hint, stop(rule_message))
        self.assertEqual(stop(body), '')
        self.assertFalse(requests.exists())
        self.assertEqual([json.loads(line)['fallback'] for line in log.read_text().splitlines()],
                         ['missing_key', 'missing_key'])

        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        reply.write_text('{"answers":{"q":{"type":"noul","noul":0.5}},"usage":{"cost":0.00002}}')
        phrase = 'two private words'
        unquoted_phrase = 'open zebra gates'
        demo_value = 'Blue-Finch42!'
        multiline_value = 'Copper-Wren73?'
        bare_value = 'Amber-Owl59!'
        secret_data = (f'password="{phrase}"\n'
                       f'臨時密碼：{unquoted_phrase}\n'
                       f'請使用密碼 `{demo_value}` 登入\n'
                       f'臨時密碼：\n  `{multiline_value}`\n'
                       f'請使用密碼 {bare_value} 登入\n'
                       'Authorization: Bearer abc123\n'
                       'sk-or-v1-demonstrationtoken\n'
                       'fixture-key\n'
                       'contact@example.org\n')
        # Mask before truncating, even when the start of the key is outside the retained tail.
        message = ('discarded\n' + '前' * 600 + '\n-----BEGIN PRIVATE KEY-----\n' + 'q' * 4100
                   + '\n-----END PRIVATE KEY-----\n' + '台' * 3700 + '\n' + secret_data + body)
        self.assertIn(help_hint, stop(message))
        request = json.loads(requests.read_text())
        self.assertEqual(request['model'], 'liquid/d1.3-20261210')
        self.assertEqual(request['questions']['q']['type'], 'noul')
        self.assertEqual(request['provider'], {'data_collection': 'deny'})
        self.assertEqual(len(request['state']), 4000)
        self.assertTrue(request['state'].endswith(body))
        self.assertIn('請使用密碼 [MASKED] 登入', request['state'])
        for secret in ('discarded', phrase, 'zebra gates', demo_value, multiline_value, bare_value,
                       'abc123', 'demonstrationtoken',
                       'fixture-key', 'contact@example.org', 'q' * 20):
            self.assertNotIn(secret, request['state'])
            self.assertNotIn(secret, log.read_text())
        row = json.loads(log.read_text().splitlines()[-1])
        self.assertEqual(set(row), {'ts', 'model', 'probability', 'cost', 'latency_ms'})
        self.assertRegex(row['ts'], r'^20[0-9]{2}-[0-9]{2}-[0-9]{2}T.*Z$')
        self.assertEqual((row['probability'], row['cost']), (0.5, 0.00002))
        self.assertGreaterEqual(row['latency_ms'], 0)

        reply.write_text('{"answers":{"q":{"noul":0.4999}}}')
        self.assertEqual(stop(rule_message), '')
        for response, fallback in [('http_error', 'http_error'), ('bad json', 'invalid_response'),
                                   ('{"answers":{"q":{"noul":true}}}', 'invalid_response'),
                                   ('{"answers":{"q":{"type":"refusal"}}}', 'invalid_response'),
                                   ('socket_timeout', 'timeout'),
                                   ('stall', 'timeout')]:
            with self.subTest(response=response):
                reply.write_text(response)
                self.assertIn(help_hint, stop(rule_message))
                row = json.loads(log.read_text().splitlines()[-1])
                self.assertEqual(row['fallback'], fallback)
                if response == 'stall':
                    self.assertTrue(1900 <= row['latency_ms'] < 2500, row)
                self.assertNotIn('fixture private error', log.read_text())

        reply.write_text('http_error')
        self.assertEqual(stop(body), '')
        self.assertEqual(len(requests.read_text().splitlines()), 9)
        key.chmod(0o644)
        before = requests.read_bytes()
        self.assertIn(help_hint, stop(rule_message))
        self.assertEqual(requests.read_bytes(), before)
        self.assertEqual(json.loads(log.read_text().splitlines()[-1])['fallback'], 'invalid_key')
        key.chmod(0o600)

        announce()
        before = requests.read_bytes()
        previous_log = log.read_bytes()
        self.assertEqual(stop('NO REPLY: 請你確認 D12 r1'), '')
        self.assertEqual(requests.read_bytes(), before)
        self.assertEqual(log.read_bytes(), previous_log)

    def test_no_reply_decision_model_through_stop_hook(self):
        self.activate()
        self.declare_wait()
        env, key, fake, log = self.setup_decision_hook(self.root)

        def stop(message):
            payload = dict(hook_event_name='Stop', cwd=str(self.work), session_id=SESSION,
                           stop_hook_active=False, last_assistant_message=message)
            result = self.cli('hook', '--client', 'codex', payload=payload, session=OTHER, extra_env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

        def announce():
            (self.decisions / 'D12.md').write_text(f'- status: pending\n- session: {SESSION}\n')

        self.check_decision_hook(key, fake, log, stop, announce, '--help-question')

    def test_done_decision_model_holds_only_at_seven_tenths(self):
        self.activate()
        env, key, fake, log = self.setup_decision_hook(self.root)
        message = '請你確認\nDONE: 已更新'
        payload = dict(hook_event_name='Stop', cwd=str(self.work), session_id=SESSION,
                       stop_hook_active=False, last_assistant_message=message)

        def stop():
            result = self.cli('hook', '--client', 'codex', payload=payload, session=OTHER, extra_env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

        self.assertEqual(stop(), '')
        self.assertEqual(json.loads(log.read_text())['fallback'], 'missing_key')
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'reply').write_text('{"answers":{"q":{"noul":0.7}}}')
        held = json.loads(stop())
        self.assertEqual(held['decision'], 'block')
        self.assertIn('--help-question', held['reason'])
        self.assertEqual(json.loads((fake / 'requests.jsonl').read_text())['state'], message)
        (fake / 'reply').write_text('{"answers":{"q":{"noul":0.6999}}}')
        self.assertEqual(stop(), '')
        for response, fallback in [('http_error', 'http_error'), ('stall', 'timeout')]:
            with self.subTest(response=response):
                (fake / 'reply').write_text(response)
                self.assertEqual(stop(), '')
                self.assertEqual(json.loads(log.read_text().splitlines()[-1])['fallback'], fallback)

    def test_done_with_own_pending_question_skips_model(self):
        self.activate()
        decision = self.decisions / 'D12.md'
        decision.write_text(f'- status: pending\n- session: {SESSION}\n- version: r1\n')
        env, key, fake, log = self.setup_decision_hook(self.root)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'reply').write_text('{"answers":{"q":{"noul":1.0}}}')
        payload = dict(hook_event_name='Stop', cwd=str(self.work), session_id=SESSION,
                       stop_hook_active=False, last_assistant_message='等你回覆 D12 r1\nDONE: 已更新')
        result = self.cli('hook', '--client', 'codex', payload=payload, session=OTHER,
                          extra_env=env)
        self.assertEqual(result.stdout, '')
        self.assertFalse((fake / 'requests.jsonl').exists())
        self.assertFalse(log.exists())

    def test_no_reply_without_active_wait_is_held_once_with_the_wait_command(self):
        for client in ('codex', 'claude'):
            for setup in ('none', 'released'):
                with self.subTest(client=client, setup=setup):
                    self.activate()
                    record = json.loads(self.record.read_text())
                    record['client'] = client
                    self.record.write_text(json.dumps(record))
                    if setup == 'released':
                        self.declare_wait(active=False, released_reason='target-replied')
                    held = json.loads(self.stop_hook('Done\nNO REPLY: waiting', client).stdout)
                    self.assertEqual(held['decision'], 'block')
                    self.assertIn('LAT 等待檢查未通過', held['reason'])
                    for part in (f'{SKILL}/scripts/lat-watch.py wait', f'--workspace {self.work}',
                                 '--agent orch', '--for-pending --for-my-agents'):
                        self.assertIn(part, held['reason'])
                    self.assertEqual(self.reports(), [])
                    retry = self.stop_hook('Done\nNO REPLY: waiting', client, stop_hook_active=True)
                    self.assertIn('本回合已繼續過', json.loads(retry.stdout)['systemMessage'])
                    self.assertEqual(self.reports()[-1]['tag'], 'NO REPLY')
                    self.record.unlink()
                    (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_no_reply_asking_the_user_to_act_is_held_once_for_a_decide(self):
        self.activate()
        self.declare_wait()
        for summary in ('請核准密碼庫申請 #18', '#121 查明了，請把 Endpoint Servers 改回 2',
                        '檢閱頁已完成，請看過後告訴我要先修哪些', '兩題仍在等你回覆',
                        '現在請你核准密碼庫申請 #18', '下一步請把 Endpoint Servers 改回 2'):
            with self.subTest(summary=summary):
                message = f'Done\nNO REPLY: {summary}'
                held = json.loads(self.stop_hook(message).stdout)
                self.assertEqual(held['decision'], 'block')
                for part in ('LAT 求助檢查未通過', 'question ask', 'DECIDE:'):
                    self.assertIn(part, held['reason'])
                retry = json.loads(self.stop_hook(message, stop_hook_active=True).stdout)
                self.assertNotIn('decision', retry)
                self.assertIn('LAT 求助檢查未通過', retry['systemMessage'])

    def test_no_reply_progress_lines_are_not_held_for_a_decide(self):
        self.activate()
        self.declare_wait()
        for message in ('NO REPLY: 等 Agent，尚無新增結果', 'NO REPLY: 規格審查中，審完會請你確認',
                        'NO REPLY: 已請實作者併入 dev', 'NO REPLY: 目前沒有待你回答的題目',
                        'NO REPLY: hapi 會告訴我怎麼處理',
                        'NO REPLY: hapi 已告訴我原因，實作繼續',
                        'NO REPLY: 不需要等你確認，Agent 正在驗收',
                        '請把設定改回 2\nNO REPLY: 驗收中'):
            with self.subTest(message=message):
                self.assert_silent(self.stop_hook(message))

    def test_no_reply_naming_an_own_pending_question_is_not_held_for_a_decide(self):
        self.activate()
        self.declare_wait()
        record = self.decisions / 'D12.md'
        message = 'NO REPLY: 等你回覆（D12 r1 仍待答）'
        record.write_text(f'- status: pending\n- session: {SESSION}\n')
        self.assert_silent(self.stop_hook(message))
        for text in ('- status: answered\n', f'- status: pending\n- session: {OTHER}\n'):
            with self.subTest(text=text):
                record.write_text(text)
                self.assertIn('LAT 求助檢查未通過',
                              json.loads(self.stop_hook(message).stdout)['reason'])
        record.write_text('- status: pending\n')
        self.assertIn('LAT 求助檢查未通過',
                      json.loads(self.stop_hook('NO REPLY: 等你回覆 D120').stdout)['reason'])

    def test_no_reply_with_a_pending_alarm_is_not_told_to_run_wait(self):
        # wait refuses over a pending alarm, so the hook must not print that command then.
        self.activate()
        self.declare_wait(kind='alarm', reason='check alerts', due_at=3000)
        self.assert_silent(self.stop_hook('Done\nNO REPLY: waiting'))

    def activate_named(self, name, *agents):
        self.set_hcom_agents(*agents)
        return self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                        '--decisions', self.decisions, '--hcom-name', name)

    def test_base_name_activate_records_the_full_name_so_the_wait_check_passes(self):
        result = self.activate_named('futa', 'team-futa', 'team-worker', 'other-kela')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.record.read_text())['hcom_name'], 'team-futa')
        self.assertTrue(json.loads(self.record.read_text())['ledger_path'].endswith('-r1.json'))
        self.seed_draft()
        held = json.loads(self.stop_hook('Done\nNO REPLY: waiting').stdout)
        self.assertEqual(held['decision'], 'block')
        self.assertIn('--agent team-futa', held['reason'])
        waited = subprocess.run(
            [sys.executable, str(SKILL / 'scripts/lat-watch.py'), 'wait', '--workspace',
             str(self.work), '--agent', 'futa', '--for', 'worker', '--reason', 'testing'],
            text=True, capture_output=True, cwd=self.work, env=self.cli_environment())
        self.assertEqual(waited.returncode, 0, waited.stderr)
        self.assertTrue((self.work / '.lat/watch/waits/team-futa.json').exists())
        self.assert_silent(self.stop_hook('Done\nNO REPLY: waiting'))

    def test_rerun_with_the_base_name_upgrades_an_old_record_and_restarts_the_watcher(self):
        self.assertEqual(self.activate_named('futa', 'futa').returncode, 0)
        old_pid = self.watcher_pid()
        self.addCleanup(self.stop_process_group, old_pid)
        self.wait_for(self.fake_uv_log.exists)
        before = json.loads(self.record.read_text())
        self.assertEqual(before['hcom_name'], 'futa')

        result = self.activate_named('futa', 'team-futa')
        self.assertEqual(result.returncode, 0, result.stderr)
        after = json.loads(self.record.read_text())
        self.assertEqual(after, dict(before, hcom_name='team-futa'))
        self.wait_for(lambda: not self.process_exists(old_pid))
        self.assertNotEqual(self.watcher_pid(), old_pid)
        self.addCleanup(self.stop_process_group, self.watcher_pid())
        self.assertIn('--orchestrator team-futa', self.fake_uv_log.read_text().splitlines()[-1])

    def test_rerun_with_the_base_name_still_refuses_any_other_difference(self):
        self.assertEqual(self.activate_named('futa', 'futa').returncode, 0)
        self.addCleanup(self.stop_process_group, self.watcher_pid())
        before = self.record.read_text()
        other = self.work / 'other-progress.md'
        other.write_text('x\n')
        self.set_hcom_agents('team-futa')
        result = self.cli('activate', '--workspace', self.work, '--progress', other,
                          '--decisions', self.decisions, '--hcom-name', 'futa')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Existing session record differs', result.stderr)
        self.assertEqual(self.record.read_text(), before)

    def test_full_name_activate_records_it_unchanged(self):
        result = self.activate_named('team-futa', 'team-futa', 'other-futa')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.record.read_text())['hcom_name'], 'team-futa')

    def test_ambiguous_or_unknown_name_is_refused_with_the_usable_full_names(self):
        for name, agents, message in (
                ('futa', ('a-futa', 'b-futa'), 'Ambiguous HCOM agent futa: a-futa, b-futa'),
                ('futa', ('a-kela', 'b-mivo'), 'Unknown HCOM agent: futa; HCOM lists: a-kela, b-mivo')):
            with self.subTest(agents=agents):
                result = self.activate_named(name, *agents)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertFalse(self.record.exists())

    def record_stop(self, base, directory, ts='2026-11-04T10:00:00+00:00'):
        self.hcom_events.write_text(json.dumps(dict(
            type='life', instance=base, ts=ts,
            data=dict(action='stopped', snapshot=dict(directory=directory)))) + '\n')

    def test_activate_with_a_dropped_name_gives_the_reclaim_command(self):
        self.record_stop('futa', '/home/me/proj')
        result = self.activate_named('team-futa', 'a-kela')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Unknown HCOM agent: team-futa', result.stderr)
        self.assertIn("cd /home/me/proj && hcom start --as futa", result.stderr)
        self.assertIn('hcom events --type message --after 2026-11-04T10:00:00+00:00 --participant futa --last 200',
                      result.stderr)
        self.assertIn('--agent futa', (self.root / 'hcom-events.jsonl.args').read_text())

    def test_recovery_checks_the_controller_identity_first(self):
        self.activate()
        present = self.recovery_context()
        self.assertTrue(present.startswith('LAT recovery record:'), present)
        self.assertNotIn('hcom start --as', present)
        self.assertFalse((self.root / 'hcom-events.jsonl.args').exists())
        self.record_stop('orch', '/home/me/other dir')
        self.set_hcom_agents('a-kela')
        dropped = self.recovery_context()
        self.assertTrue(dropped.startswith('HCOM identity orch is gone'), dropped)
        self.assertIn("cd '/home/me/other dir' && hcom start --as orch", dropped)
        self.assertIn('--after 2026-11-04T10:00:00+00:00', dropped)
        self.assertIn(str(self.record), dropped)

    def test_reclaim_without_a_recorded_stop_names_no_directory(self):
        self.activate()
        self.set_hcom_agents('a-kela')
        context = self.recovery_context()
        self.assertIn('hcom start --as orch', context)
        self.assertNotIn('cd ', context.split('\n')[0])
        self.assertIn('directory', context.split('\n')[0])

    def test_no_reply_with_active_wait_or_alarm_is_not_held(self):
        self.activate()
        for extra in (dict(), dict(kind='decision', target='LAT-A'),
                      dict(kind='alarm', target='alarm', due_at=9e12),
                      dict(kind='agent', target='qa', answered=['impl'],
                           targets=[dict(target='impl', kind='agent'),
                                    dict(target='qa', kind='agent')])):
            with self.subTest(extra=extra):
                self.declare_wait(**extra)
                self.assert_silent(self.stop_hook('NO REPLY: waiting'))

    def background_transcript(self, *events):
        """A fake Claude transcript: ('start', id) / ('end', id, status) / ('raw', line)."""
        lines = []
        for event in events:
            if event[0] == 'raw':
                lines.append(event[1])
                continue
            if event[0] == 'start':
                text = (f'Command running in background with ID: {event[1]}. Output is being '
                        'written to: /tmp/x.output.')
                content = [dict(type='tool_result', tool_use_id='t', content=text)]
            else:
                content = (f'<task-notification>\n<task-id>{event[1]}</task-id>\n'
                           f'<status>{event[2]}</status>\n<summary>done</summary>\n</task-notification>')
            lines.append(json.dumps(dict(type='user', message=dict(role='user', content=content))))
        path = self.root / 'claude-transcript.jsonl'
        path.write_text('\n'.join(lines) + '\n')
        return str(path)

    def claude_no_reply(self, transcript):
        self.activate()
        record = json.loads(self.record.read_text())
        record['client'] = 'claude'
        self.record.write_text(json.dumps(record))
        return self.stop_hook('Done\nNO REPLY: waiting', 'claude', transcript_path=transcript)

    def test_no_reply_with_a_running_background_command_is_held_once_with_the_alarm_form(self):
        cases = (((('start', 'bg1'),), 'bg1', None),
                 ((('start', 'bg1'), ('start', 'bg2'), ('end', 'bg1', 'completed')), 'bg2', 'bg1'))
        for events, shown, hidden in cases:
            with self.subTest(shown=shown):
                transcript = self.background_transcript(*events)
                held = json.loads(self.claude_no_reply(transcript).stdout)
                self.assertEqual(held['decision'], 'block')
                self.assertIn('LAT 等待檢查未通過', held['reason'])
                self.assertIn(shown, held['reason'])
                if hidden:
                    self.assertNotIn(hidden, held['reason'])
                for part in (f'{SKILL}/scripts/lat-watch.py alarm', f'--workspace {self.work}',
                             '--agent orch', '--pid <pid> --timeout <minutes>'):
                    self.assertIn(part, held['reason'])
                self.assertEqual(self.reports(), [])
                retry = self.stop_hook('Done\nNO REPLY: waiting', 'claude', stop_hook_active=True,
                                       transcript_path=transcript)
                self.assertIn('本回合已繼續過', json.loads(retry.stdout)['systemMessage'])
                self.assertEqual(self.reports()[-1]['tag'], 'NO REPLY')
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_no_reply_with_a_background_command_and_an_active_alarm_is_not_held(self):
        transcript = self.background_transcript(('start', 'bg1'))
        for extra in (dict(kind='alarm', target='alarm', due_at=9e12), dict()):
            with self.subTest(extra=extra):
                self.declare_wait(**extra)
                self.assert_silent(self.claude_no_reply(transcript))
                self.record.unlink()

    def test_no_reply_is_held_when_every_background_command_has_finished(self):
        for status in ('completed', 'failed', 'killed', 'stopped'):
            with self.subTest(status=status):
                held = json.loads(self.claude_no_reply(self.background_transcript(
                    ('start', 'bg1'), ('end', 'bg1', status))).stdout)
                self.assertEqual(held['decision'], 'block')
                self.assertIn('LAT 等待檢查未通過', held['reason'])
                self.record.unlink()

    def test_no_reply_is_held_when_the_transcript_is_missing_or_unrecognised(self):
        quote = json.dumps(dict(type='assistant', message=dict(content=[dict(
            type='text', text='Command running in background with ID: fake')])))
        cases = {'missing': str(self.root / 'nope.jsonl'), 'relative': 'nope.jsonl', 'none': None,
                 'garbage': self.background_transcript(('raw', 'not json background'), ('raw', '{')),
                 'assistant quote': self.background_transcript(('raw', quote))}
        for name, path in cases.items():
            with self.subTest(case=name):
                held = json.loads(self.claude_no_reply(path).stdout)
                self.assertEqual(held['decision'], 'block')
                self.assertIn('LAT 等待檢查未通過', held['reason'])
                self.assertNotIn('例如有背景指令在跑', held['reason'])
                self.record.unlink()

    def test_codex_ignores_background_commands_in_the_transcript(self):
        self.activate()
        path = self.background_transcript(('start', 'bg1'))
        held = json.loads(self.stop_hook('Done\nNO REPLY: waiting', 'codex',
                                         transcript_path=path).stdout)
        self.assertEqual(held['decision'], 'block')

    def test_wait_check_ignores_other_tags_plain_messages_and_executors(self):
        self.activate()
        self.assert_silent(self.stop_hook('Plain message\nNO REPLY not a tag'))
        self.assert_silent(self.stop_hook('DONE: delivered'))
        self.assert_silent(self.cli('hook', '--client', 'codex', session=OTHER, payload=dict(
            hook_event_name='Stop', cwd=str(self.work), session_id=OTHER,
            stop_hook_active=False, last_assistant_message='NO REPLY: x')))

    def reports(self):
        path = self.root / 'reports' / f'{SESSION}.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_reports_all_tags_and_plain_messages_for_both_clients(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.activate()
                record = json.loads(self.record.read_text())
                record['client'] = client
                self.record.write_text(json.dumps(record))
                self.declare_wait()
                self.decisions.joinpath('LAT-A.md').write_text(
                    '- status: pending\n- advisor: exempt requirement-discussion\n')
                self.decisions.joinpath('LAT-H.md').write_text(
                    '- status: pending\n- advisor: needs-human\n- kind: help\n- tried: 看過畫面\n')
                messages = [('DECIDE', 'LAT-A r1'), ('DECIDE', 'LAT-H r1 need assistance'),
                            ('DONE', 'delivered'), ('NO REPLY', 'waiting'), ('', '')]
                for tag, summary in messages:
                    message = f'Full message\n{tag}: {summary}\n\n' if tag else 'Plain message\n'
                    before = len(self.reports())
                    result = self.stop_hook(message, client)
                    self.assert_silent(result)
                    report = self.reports()[-1]
                    self.assertEqual(len(self.reports()), before + 1)
                    self.assertEqual(report['session_id'], SESSION)
                    self.assertEqual(report['client'], client)
                    self.assertEqual(report['hcom_name'], 'orch')
                    self.assertEqual(report['workspace'], str(self.work))
                    self.assertEqual(report['round'], 1)
                    self.assertEqual(report['tag'], tag)
                    self.assertEqual(report['summary'], summary)
                    self.assertEqual(report['message'], message)
                    self.assertFalse(report['final'])
                    self.assertTrue(report['time'].endswith('Z'))
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_reports_blocked_stop_warning_release_and_append_only(self):
        self.activate()
        self.assert_stop_block(self.stop_hook(), 'LAT-A')
        self.assertEqual(self.reports(), [])
        warning = self.stop_hook(stop_hook_active=True)
        self.assertIn('systemMessage', json.loads(warning.stdout))
        self.assertEqual(len(self.reports()), 1)
        path = self.root / 'reports' / f'{SESSION}.jsonl'
        previous = path.read_bytes()
        self.assert_silent(self.stop_hook('DONE: all finished'))
        self.assertTrue(path.read_bytes().startswith(previous))
        self.assertEqual(len(self.reports()), 2)

    def test_final_report_once_after_each_finished_status_and_new_round(self):
        self.activate()
        for round_number, status in enumerate(('completed', 'cancelled'), 1):
            args = ('deactivate', '--workspace', self.work, '--status', status)
            self.assertEqual(self.cli(*args).returncode, 0)
            self.assert_silent(self.stop_hook('DONE: delivery'))
            self.assertEqual(len(self.reports()), round_number * 2 - 1)
            report = self.reports()[-1]
            self.assertTrue(report['final'])
            self.assertEqual(report['round'], round_number)
            self.assertEqual(self.cli(*args).returncode, 0)
            self.assert_silent(self.stop_hook('HELP: later conversation'))
            self.assertEqual(len(self.reports()), round_number * 2 - 1)
            self.activate()
            self.declare_wait()
            self.assert_silent(self.stop_hook('NO REPLY: working'))
            self.assertEqual(len(self.reports()), round_number * 2)
            self.assertFalse(self.reports()[-1]['final'])
            self.assertEqual(self.reports()[-1]['round'], round_number + 1)

    def test_duty_is_written_replaced_and_refused_when_invalid(self):
        self.activate(duty=False)
        result = self.record_duty('  整理看板名冊  ', '名冊顯示職責')
        self.assertEqual(result.returncode, 0, result.stderr)
        duty = json.loads(self.duty_file().read_text())
        self.assertEqual((duty['text'], duty['expected']), ('整理看板名冊', '名冊顯示職責'))
        self.assertTrue(duty['time'].endswith('Z'))
        self.assertEqual(self.duty_file().stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.record_duty('改做交付', '已推送').returncode, 0)
        self.assertEqual(json.loads(self.duty_file().read_text())['text'], '改做交付')
        before = self.duty_file().read_bytes()
        for text, expected, detail in (('職' * 41, '結果', 'at most 40'), ('兩行\n職責', '結果', 'one line'),
                                       ('   ', '結果', 'must not be empty'),
                                       ('職責', '', 'must not be empty')):
            with self.subTest(text=text, expected=expected):
                result = self.record_duty(text, expected)
                self.assertEqual(result.returncode, 1)
                self.assertIn(detail, result.stderr)
                self.assertEqual(self.duty_file().read_bytes(), before)
        self.assertEqual(self.record_duty('職' * 40, '結果').returncode, 0)

    def test_duty_limit_counts_the_text_the_board_shows_for_a_link(self):
        self.activate(duty=False)
        url = 'https://github.com/ouob-tw/LoopAgentTeams-work/issues/533'
        self.assertEqual(self.record_duty(f'修 [#533]({url}) ' + '職' * 30, '結果').returncode, 0)
        self.assertEqual(self.record_duty(f'[{"職" * 40}]({url})', '結果').returncode, 0)
        self.assertEqual(self.record_duty(f'[{"職" * 40}](HTTPS://example.com/a)', '結果').returncode, 0)
        self.assertEqual(self.record_duty(f'[{"職" * 40}](http://[::1]/a)', '結果').returncode, 0)
        before = self.duty_file().read_bytes()
        for text in (f'[{"職" * 41}]({url})', f'[#1]({url}) ' + '職' * 38,
                     'x' * 41 + f' [a]({url})', '[x](https://a:b) ' + '職' * 38,
                     '[x](https://) ' + '職' * 38, '[x](https://127.0.0.999) ' + '職' * 38,
                     '[x](http://09) ' + '職' * 38, '[x](http://1.2.3.256) ' + '職' * 38, '[x](javascript:alert(1)) ' + '職' * 20):
            with self.subTest(text=text):
                result = self.record_duty(text, '結果')
                self.assertEqual(result.returncode, 1)
                self.assertIn('at most 40', result.stderr)
                self.assertEqual(self.duty_file().read_bytes(), before)

    def test_activate_prints_the_duty_command(self):
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'lat-session.py duty --client codex --workspace {self.work} --text',
                      result.stdout)

    def test_activate_with_duty_text_registers_it_and_the_first_stop_passes(self):
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, '--duty-text', ' 整理看板名冊 ',
                          '--duty-expected', '名冊顯示職責')
        self.assertEqual(result.returncode, 0, result.stderr)
        duty = json.loads(self.duty_file().read_text())
        self.assertEqual((duty['text'], duty['expected']), ('整理看板名冊', '名冊顯示職責'))
        self.assertIn(f'看板職責已登記：{self.duty_file()}', result.stdout)
        self.assertNotIn('lat-session.py duty --client', result.stdout)
        self.seed_draft()
        self.assert_silent(self.stop_hook('Work done\nDONE: delivered'))

    def test_activate_finishes_when_the_duty_cannot_be_written(self):
        blocker = self.root / 'not-a-directory'
        blocker.write_text('')
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, '--duty-text', '職責',
                          '--duty-expected', '結果',
                          extra_env={'LAT_REPORTS_DIR': str(blocker / 'reports')})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('看板職責未登記：', result.stdout)
        self.assertIn('lat-session.py duty --client codex', result.stdout)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')

    def test_activate_refuses_invalid_or_half_given_duty_before_activating(self):
        for extra, detail in ((('--duty-text', '職責'), 'together'),
                              (('--duty-expected', '結果'), 'together'),
                              (('--duty-text', '職' * 41, '--duty-expected', '結果'), 'at most 40'),
                              (('--duty-text', ' ', '--duty-expected', '結果'), 'must not be empty')):
            with self.subTest(extra=extra):
                result = self.cli('activate', '--workspace', self.work, '--progress',
                                  self.progress, '--decisions', self.decisions, *extra)
                self.assertEqual(result.returncode, 1)
                self.assertIn(detail, result.stderr)
                self.assertFalse(self.record.exists())
                self.assertFalse(self.duty_file().exists())

    def test_duty_needs_this_sessions_active_controller(self):
        self.activate(duty=False)
        other = self.record_duty(session=OTHER)
        self.assertEqual(other.returncode, 1)
        self.assertIn('No active controller', other.stderr)
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        ended = self.record_duty()
        self.assertEqual(ended.returncode, 1)
        self.assertIn('No active controller', ended.stderr)
        self.assertFalse(self.duty_file().exists())

    def test_tagged_stop_without_duty_is_held_once_with_the_command(self):
        self.activate(duty=False)
        held = self.stop_hook('Work done\nDONE: delivered')
        output = json.loads(held.stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn('LAT 職責檢查未通過', output['reason'])
        self.assertIn(f'lat-session.py duty --client codex --workspace {self.work}', output['reason'])
        self.assertEqual(self.reports(), [])
        released = self.stop_hook('Work done\nDONE: delivered', stop_hook_active=True)
        self.assertIn('本回合已繼續過，不再攔下', json.loads(released.stdout)['systemMessage'])
        self.assertEqual(self.reports()[-1]['tag'], 'DONE')
        self.declare_wait()
        for message in ('NO REPLY: waiting', 'Plain message'):
            with self.subTest(message=message):
                self.assert_silent(self.stop_hook(message))
        self.assertEqual(self.record_duty().returncode, 0)
        self.assert_silent(self.stop_hook('DONE: delivered'))

    def test_question_stop_without_duty_lists_both_checks(self):
        self.activate(duty=False)
        held = json.loads(self.stop_hook('Question\nDECIDE: LAT-A r1').stdout)
        self.assertIn('LAT 職責檢查未通過', held['reason'])
        self.assertIn('LAT-A r1：沒有待決紀錄', held['reason'])
        self.decisions.joinpath('LAT-A.md').write_text(
            '- status: pending\n- advisor: exempt requirement-discussion\n')
        held = json.loads(self.stop_hook('Question\nDECIDE: LAT-A r1').stdout)
        self.assertTrue(held['reason'].startswith('LAT 職責檢查未通過'))
        self.assertNotIn('DECIDE 檢查未通過', held['reason'])

    def test_report_write_failure_does_not_change_stop_results(self):
        self.activate()
        destination = self.root / 'not-a-directory'
        destination.write_text('occupied')
        env = {'LAT_REPORTS_DIR': str(destination)}
        def stop(message, **values):
            return self.cli('hook', payload=dict(
                hook_event_name='Stop', session_id=SESSION, cwd=str(self.work),
                last_assistant_message=message, **values), extra_env=env)
        self.assert_stop_block(stop('DECIDE: LAT-A r1'), 'LAT-A')
        self.assertEqual(stop('DONE: complete').stdout, '')
        self.assertIn('LAT report warning:', stop('DONE: complete').stderr)
        warning = stop('DECIDE: LAT-A r1', stop_hook_active=True)
        self.assertIn('systemMessage', json.loads(warning.stdout))
        self.assertIn('LAT report warning:', warning.stderr)
        self.assertEqual(self.reports(), [])

    def test_non_controller_and_foreign_identity_do_not_write_reports(self):
        self.assert_silent(self.stop_hook('DONE: not LAT'))
        self.activate()
        original = json.loads(self.record.read_text())
        for key, value in (('role', 'worker'), ('client', 'claude'),
                           ('workspace', str(self.root)), ('session_id', OTHER)):
            record = dict(original, **{key: value})
            self.record.write_text(json.dumps(record))
            self.assert_silent(self.stop_hook('DONE: foreign'))
        self.assertEqual(self.reports(), [])

    def test_reports_use_xdg_state_and_home_fallback_outside_projects(self):
        self.activate()
        for state, directory in ((str(self.root / 'state'), self.root / 'state/lat/reports'),
                                 ('', self.root / '.local/state/lat/reports'),
                                 ('relative', self.root / '.local/state/lat/reports')):
            env = {'LAT_REPORTS_DIR': '', 'XDG_STATE_HOME': state, 'HOME': str(self.root)}
            self.assertEqual(self.record_duty(extra_env=env).returncode, 0)
            result = self.cli('hook', payload=dict(
                hook_event_name='Stop', session_id=SESSION, cwd=str(self.work),
                last_assistant_message='DONE: result'), extra_env=env)
            self.assert_silent(result)
            self.assertTrue((directory / f'{SESSION}.jsonl').is_file())
        self.assertFalse((self.work / '.lat/reports').exists())

    def test_final_report_failure_can_retry_and_concurrent_hooks_write_once(self):
        self.activate(duty=False)
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        destination = self.root / 'reports'
        # activate wrote the session's index entry there; the hook finds the record from its
        # own workspace without it.
        shutil.rmtree(destination)
        destination.write_text('blocked')
        failed = self.stop_hook('DONE: delivery')
        self.assertEqual(failed.stdout, '')
        self.assertIn('LAT report warning:', failed.stderr)
        destination.unlink()
        results = []
        threads = [threading.Thread(target=lambda: results.append(
            self.stop_hook('DONE: delivery'))) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
            self.assertFalse(thread.is_alive())
        for result in results:
            self.assert_silent(result)
        self.assertEqual(len(self.reports()), 1)
        self.assertTrue(self.reports()[0]['final'])

    def test_legacy_stop_stays_silent_until_activate_upgrades_identity(self):
        self.write_legacy_record()
        self.assert_silent(self.stop_hook('DONE: legacy'))
        self.decisions.joinpath('LAT-A.md').write_text(
            '- status: pending\n- advisor: exempt requirement-discussion\n')
        self.assert_silent(self.stop_hook())
        self.assertEqual(self.reports(), [])
        self.activate()
        self.assert_silent(self.stop_hook('DONE: upgraded'))
        self.assertEqual(len(self.reports()), 1)
        self.assertEqual(self.reports()[0]['hcom_name'], 'orch')

    def test_reports_check_error_release_and_exact_last_line_tags(self):
        self.activate()
        self.decisions.rmdir()
        released = self.stop_hook()
        self.assertIn('systemMessage', json.loads(released.stdout))
        self.assertEqual(len(self.reports()), 1)
        for message in ('DONE: earlier\nplain last line', 'DONEISH: text', '', '  HELP: indented'):
            self.assert_silent(self.stop_hook(message))
            self.assertEqual(self.reports()[-1]['tag'], '')
            self.assertEqual(self.reports()[-1]['summary'], '')
            self.assertEqual(self.reports()[-1]['message'], message)

    def test_corrupt_record_keeps_non_decide_stop_stdout_silent(self):
        self.activate()
        self.record.write_text('{broken')
        result = self.stop_hook('DONE: finished')
        self.assertEqual((result.returncode, result.stdout), (0, ''))
        self.assertEqual(self.reports(), [])
        self.assertIn('systemMessage', json.loads(self.stop_hook().stdout))

    def test_partial_report_tail_and_non_objects_do_not_block_later_rounds(self):
        self.activate()
        directory = self.root / 'reports'
        path = directory / f'{SESSION}.jsonl'
        original = b'[]\nnull\n{"time":"partial'
        path.write_bytes(original)
        self.declare_wait()
        self.assert_silent(self.stop_hook('NO REPLY: recovered active report'))
        self.assertTrue(path.read_bytes().startswith(original + b'\n'))
        active = json.loads(path.read_bytes().splitlines()[-1])
        self.assertFalse(active['final'])
        for status in ('completed', 'cancelled'):
            self.assertEqual(self.cli('deactivate', '--workspace', self.work,
                                      '--status', status).returncode, 0)
            self.assert_silent(self.stop_hook('DONE: final recovery'))
            previous = path.read_bytes()
            self.assertTrue(json.loads(previous.splitlines()[-1])['final'])
            self.assert_silent(self.stop_hook('DONE: later'))
            self.assertEqual(path.read_bytes(), previous)
            self.activate()

    def test_final_report_sync_failure_retries_sync_without_appending_duplicate(self):
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        shim = self.root / 'sync-fault.py'
        calls = self.root / 'sync-calls'
        shim.write_text(
            'import importlib.util, os\n'
            f'spec = importlib.util.spec_from_file_location("lat_session", {str(SCRIPT)!r})\n'
            'helper = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(helper)\n'
            f'calls = {str(calls)!r}\n'
            'original_sync = os.fsync\n'
            'def sync(fd):\n'
            '    existed = os.path.exists(calls)\n'
            '    with open(calls, "a") as stream: stream.write("sync\\n")\n'
            '    if not existed: raise OSError("simulated sync failure")\n'
            '    original_sync(fd)\n'
            'os.fsync = sync\n'
            'raise SystemExit(helper.main())\n')
        payload = dict(hook_event_name='Stop', session_id=SESSION, cwd=str(self.work),
                       last_assistant_message='DONE: committed')
        failed = self.cli('hook', payload=payload, script=shim)
        self.assertEqual((failed.returncode, failed.stdout), (0, ''))
        self.assertIn('LAT report warning:', failed.stderr)
        path = self.root / 'reports' / f'{SESSION}.jsonl'
        previous = path.read_bytes()
        self.assert_silent(self.cli('hook', payload=payload, script=shim))
        self.assertEqual(path.read_bytes(), previous)
        self.assertEqual(len(self.reports()), 1)
        self.assertEqual(calls.read_text().splitlines(), ['sync', 'sync'])

    def test_stop_spec_confirmation_consensus_contract_and_recovery(self):
        receipt = '- consensus: v3 ' + 'a' * 64 + '\n'
        message = ('❓ **LAT-A r1** 確認 Spec\n'
                   'Spec：https://example.test/issues/83，共識 v3。\n'
                   'Spec 審查：通過；未解決項目：無。\n'
                   'A. 照共識做\nB. 調整\nDECIDE: LAT-A r1 請選 A／B。')
        failures = [
            ('', message, '缺共識行'),
            ('- consensus: v3 wrong\n', message, '共識行格式錯'),
            (receipt + receipt, message, '共識行格式錯'),
            (receipt, message.replace('共識 v3', '共識'), '訊息沒寫共識版本'),
            (receipt, message.replace('共識 v3', '共識 v2'), '版本與檢查過的不同'),
            (receipt, message.replace('共識 v3', '共識 v3、共識 v2'), '出現多個不同共識版本'),
        ]
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            questions.write_text('## 確認 Spec\nLAT-A · r1 · 待答\n')
            binding_path = self.root / 'plugin-config/bindings.json'
            original = binding_path.read_text()
            for bound in (False, True):
                binding_path.write_text(original if bound else '{"version": 2, "bindings": {}}')
                path = self.decisions / 'LAT-A.md'
                prefix = '- status: pending\n- AdViSoR: ExEmPt SPEC-CONFIRMATION note\n'
                for record, invalid_message, reason in failures:
                    with self.subTest(client=client, bound=bound, reason=reason):
                        path.write_text(prefix + record)
                        self.assert_stop_block(self.stop_hook(invalid_message, client), reason)
                        warning = json.loads(self.stop_hook(invalid_message, client, stop_hook_active=True).stdout)
                        self.assertEqual(set(warning), {'systemMessage'})
                        self.assertIn(reason, warning['systemMessage'])
                        path.write_text(prefix + receipt)
                        self.assert_stop_pass(self.stop_hook(message, client, stop_hook_active=True),
                                              *['LAT-A r1 - 確認 Spec'][:bound])
                path.write_bytes(b'\xff')
                warning = json.loads(self.stop_hook(message, client).stdout)
                self.assertEqual(set(warning), {'systemMessage'})
                self.assertIn('檢查發生錯誤，未攔下', warning['systemMessage'])
                for advisor in ('exempt requirement-discussion', 'needs-human', 'late needs-human'):
                    path.write_text(f'- status: pending\n- advisor: {advisor}\n')
                    self.assert_stop_pass(self.stop_hook(message.replace('共識 v3', '共識'), client),
                                          *['LAT-A r1 - 確認 Spec'][:bound])
            binding_path.write_text(original)

    def test_stop_missing_advisor_blocks_then_consulted_reask_passes(self):
        self.write_legacy_record()
        path = self.decisions / 'LAT-A.md'
        path.write_text('- status: pending\n')
        result = self.stop_hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn('LAT-A r1', output['reason'])
        self.assertIn('沒有參謀行', output['reason'])
        warning = json.loads(self.stop_hook(stop_hook_active=True).stdout)
        self.assertEqual(set(warning), {'systemMessage'})
        path.write_text('- status: pending\n- advisor: needs-human\n')
        self.assert_silent(self.stop_hook(stop_hook_active=True))

    def test_stop_advisor_lines_for_both_clients_bound_and_unbound(self):
        valid = ('needs-human', 'needs-human same-family-degraded',
                 'exempt requirement-discussion',
                 'exempt account-quota', 'late needs-human', 'late resolved',
                 'late self-check', '  NEEDS-HUMAN  ',
                 '\tExEmPt\tACCOUNT-QUOTA   note', ' LATE  SELF-CHECK ')
        invalid = (('', '沒有參謀行'), ('- advisor:   ', '沒有結論'),
                   ('- advisor: resolved', '未知參謀結論'),
                   ('- advisor: exempt', '缺少第二個字'),
                   ('- advisor: exempt other', '不在清單內'),
                   ('- advisor: late', '缺少第二個字'),
                   ('- advisor: late other', '不在清單內'),
                   ('- advisor: invalid\n- advisor: needs-human', '未知參謀結論'))
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            binding_path = self.root / 'plugin-config/bindings.json'
            original = binding_path.read_text()
            for bound in (False, True):
                binding_path.write_text(original if bound else '{"version": 2, "bindings": {}}')
                questions.write_text('## Question\nLAT-A · r1 · 待答\n')
                path = self.decisions / 'LAT-A.md'
                for value in valid:
                    with self.subTest(client=client, bound=bound, advisor=value):
                        path.write_text(f'- status: pending\n- AdViSoR:{value}\n- advisor: invalid\n')
                        self.assert_stop_pass(self.stop_hook(client=client),
                                              *['LAT-A r1 - Question'][:bound])
                for line, reason in invalid:
                    with self.subTest(client=client, bound=bound, advisor=line):
                        path.write_text(f'- status: pending\n{line}\n')
                        self.assert_stop_block(self.stop_hook(client=client), 'LAT-A r1', reason)
                        warning = json.loads(self.stop_hook(client=client, stop_hook_active=True).stdout)
                        self.assertEqual(set(warning), {'systemMessage'})
                        self.assertIn(reason, warning['systemMessage'])
                path.write_text('- status: pending\n- advisor: late resolved\n')
                if bound:
                    questions.write_text('## Question\nLAT-A · r2 · 待答\n')
                    self.assert_stop_block(self.stop_hook(client=client), '同版本待答')
                path.write_text('- status: advisor-resolved\n- advisor: late resolved\n')
                self.assert_stop_block(self.stop_hook(client=client), '不是 pending')
            binding_path.write_text(original)

    def test_stop_accepts_user_account_exemption_only_on_help_records(self):
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            questions.write_text('## Question\nLAT-H · r1 · 待答\n')
            path = self.decisions / 'LAT-H.md'
            path.write_text('- status: pending\n- advisor: exempt user-account\n- kind: help\n- tried: 看過畫面\n')
            self.assert_stop_pass(self.stop_hook('DECIDE: LAT-H r1', client), 'LAT-H r1 - Question')
            for kind in ('', '- kind: decide\n'):
                with self.subTest(client=client, kind=kind):
                    path.write_text(f'- status: pending\n- advisor: exempt user-account\n{kind}')
                    self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client),
                                           'LAT-H r1：參謀 exempt user-account 只能用在求助紀錄')

    def test_stop_reports_each_advisor_gap_and_ignores_unreferenced_advisor_states(self):
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            questions.write_text('## Question\nLAT-A · r1 · 待答\n')
            self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
            for status in ('advising', 'advisor-resolved'):
                self.decisions.joinpath('LAT-B.md').write_text(f'- status: {status}\n')
                self.assert_stop_pass(self.stop_hook(client=client), 'LAT-A r1 - Question')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-A r1, LAT-B r1', client),
                                       'LAT-B r1：紀錄不是 pending', 'LAT-B r1：沒有參謀行')
            self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n')
            self.decisions.joinpath('LAT-B.md').write_text('- status: pending\n- advisor: exempt other\n')
            self.assert_stop_block(self.stop_hook('DECIDE: LAT-A r1, LAT-B r1', client),
                                   'LAT-A r1：沒有參謀行', 'LAT-B r1：參謀 exempt', '補做順序')

    def test_stop_unrecorded_decision_blocks_then_corrected_reask_passes(self):
        self.write_legacy_record()
        result = self.stop_hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn('LAT-A', output['reason'])
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        self.assert_silent(self.stop_hook(stop_hook_active=True))

    def bind_stop_panel(self, client='codex', session=SESSION, name='orch'):
        result = subprocess.run(
            [sys.executable, str(PANEL), 'bind', '--client', client,
             '--session-id', session, '--workspace', str(self.work), '--hcom-name', name],
            text=True, capture_output=True,
            env=self.cli_environment(extra_env=self.panel_env()), cwd=self.work)
        self.assertEqual(result.returncode, 0, result.stderr)
        questions = Path(json.loads(result.stdout)['binding']['questions_path'])
        questions.parent.mkdir(parents=True, exist_ok=True)
        return questions

    def assert_stop_pass(self, result, *headings):
        """A passing DECIDE Stop: silent when unbound, else only the shown question headings."""
        if not headings:
            self.assert_silent(result)
            return
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        output = json.loads(result.stdout)
        self.assertEqual(set(output), {'systemMessage'})
        self.assertEqual(output['systemMessage'],
                         SEPARATOR.join(f'❓ {heading}' for heading in headings))

    def assert_stop_block(self, result, *details):
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual(output['decision'], 'block')
        for detail in details:
            self.assertIn(detail, output['reason'])
        self.assertIn('寫待決紀錄 → 諮詢參謀或註明例外 → 寫入面板', output['reason'])
        self.assertIn('遺漏檢查 → 依聊天提問格式重新提問', output['reason'])
        self.assertNotIn('systemMessage', output)

    def test_stop_message_extraction_and_last_nonempty_line(self):
        self.write_legacy_record()
        self.decisions.joinpath('LAT-A.md').write_text('- Status: PENDING\n- advisor: needs-human\n')
        for message in ('hello', 'DECIDE: LAT-A r1\nfinished', '', '   ',
                        'Other LAT-MISSING r1\nDECIDE: LAT-A r1\n \n',
                        'DECIDE: **LAT-A r1** check-pending'):
            with self.subTest(message=message):
                self.assert_silent(self.stop_hook(message))
        for message in ('DECIDE: check-pending', 'Other LAT-A r1\nDECIDE: check-pending'):
            self.assert_stop_block(self.stop_hook(message), '沒有寫出題號')
        for message in ('❓ **LAT-A r1** title\n❓ **LAT-NEW r2** title\nDECIDE: check-pending',
                        'DECIDE: LAT-A r1, LAT-NEW r2',
                        'DECIDE: LAT-A r1, LAT-NEW r2.'):
            self.assert_stop_block(self.stop_hook(message), 'LAT-NEW r2')
        self.decisions.joinpath('A_B.2-3.md').write_text('- status: pending\n- advisor: needs-human\n')
        self.assert_silent(self.stop_hook('DECIDE: A_B.2-3 r12'))

    def test_stop_shared_status_fixtures_hold_bound_and_unbound_for_both_clients(self):
        malformed = {'NO-LINE': '# decision\n', 'EMPTY': '- status:\n',
                     'WHITESPACE': '- Status: \t \n',
                     'FREE-TEXT': '- Status: still pending overall\n'}
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            for bound in (False, True):
                binding_path = self.root / 'plugin-config/bindings.json'
                original = binding_path.read_text()
                if not bound:
                    binding_path.write_text('{"version": 2, "bindings": {}}')
                for identifier, text in malformed.items():
                    with self.subTest(client=client, bound=bound, fixture=identifier):
                        path = self.decisions / f'{identifier}.md'
                        path.write_text(text)
                        questions.write_text(f'## Question\n{identifier} · r1 · 待答\n')
                        self.assert_stop_block(self.stop_hook(f'DECIDE: {identifier} r1', client),
                                               identifier, '讀不出狀態')
                        path.unlink()
                binding_path.write_text(original)

    def test_stop_resolved_and_unrelated_unreadable_records(self):
        self.write_legacy_record()
        path = self.decisions / 'LAT-A.md'
        for status in ('approved', 'ANSWERED', 'rejected', 'resolved', 'other'):
            path.write_text(f'- Status: {status}\n')
            self.assert_stop_block(self.stop_hook(), 'LAT-A', '不是 pending')
        path.write_text('- STATUS: pending\n- advisor: needs-human\n- status: approved\n')
        self.assert_silent(self.stop_hook())
        self.decisions.joinpath('BROKEN.md').write_text('# no status\n')
        self.assert_stop_block(self.stop_hook(), 'BROKEN.md', '讀不出狀態')
        questions = self.bind_stop_panel()
        questions.write_text('## Question\nLAT-A · r1 · 待答\n')
        self.assert_stop_block(self.stop_hook(), 'BROKEN.md', '讀不出狀態')

    def test_stop_accepts_an_answer_recorded_at_submit(self):
        self.write_legacy_record()
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        # As the panel's submit leaves an answered question: record answered, question 已記錄.
        self.decisions.joinpath('LAT-B.md').write_text(
            '- status: answered\n- advisor: needs-human\n\n## 答覆（r1，面板）\n\n- 答覆：A\n')
        questions = self.bind_stop_panel()
        questions.write_text(
            '## Question\nLAT-A · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n\n'
            '## Done\nLAT-B · r1 · 已記錄 · 2026-10-19T00:00:00+00:00\n\n答覆：A\n\n- [x] 送出\n')
        self.assert_stop_pass(self.stop_hook(), 'LAT-A r1 - Question')
        self.assert_stop_block(self.stop_hook('Question\nDECIDE: LAT-B r1'), 'LAT-B', '不是 pending')

    def test_stop_reuses_reverse_panel_checks_for_both_clients(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.write_legacy_record(client=client)
                self.decisions.joinpath('LAT-A.md').write_text(
                    '- status: pending\n- advisor: needs-human\n')
                self.decisions.joinpath('OLD.md').write_text('- status: resolved\n')
                questions = self.bind_stop_panel(client)
                current = '## Question\nLAT-A · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n\n'
                questions.write_text(current +
                    '## Old?\nOLD · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n\n'
                    '## Missing?\nMISSING · r1 · 待答\n\n答覆：A\n\n- [x] 送出\n')
                self.assert_stop_block(self.stop_hook(client=client),
                    'OLD', '決策已非 pending', 'question cleanup',
                    'MISSING', '找不到決策紀錄', '處理使用者已送出的答覆')
                questions.write_text(current)
                self.assert_stop_pass(self.stop_hook(client=client), 'LAT-A r1 - Question')

    def test_stop_panel_own_question_revision_and_omission_check(self):
        self.write_legacy_record()
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        questions = self.bind_stop_panel()
        other = self.bind_stop_panel(session=OTHER, name='other')
        other.write_text('## Question\nLAT-A · r1 · 待答\n')
        self.assert_stop_block(self.stop_hook(), '自己的面板')
        for text in ('## Question\nLAT-A · r2 · 待答\n',
                     '## Question\nLAT-A · r1 · 已記錄\n'):
            questions.write_text(text)
            self.assert_stop_block(self.stop_hook(), '自己的面板')
        questions.write_text('## Question\nLAT-A · r1 · 待答\n')
        self.assert_stop_pass(self.stop_hook(), 'LAT-A r1 - Question')
        self.decisions.joinpath('LAT-B.md').write_text('- status: pending\n- advisor: needs-human\n')
        self.assert_stop_block(self.stop_hook(), 'LAT-B', '遺漏檢查')
        self.assert_stop_block(self.stop_hook('❓ **LAT-A r2** Question\nDECIDE: LAT-A r1'),
                               'LAT-A r2')
        questions.write_text(questions.read_text() + '\n## Next\nLAT-B · r1 · 待答\n')
        self.assert_stop_pass(self.stop_hook(stop_hook_active=True), 'LAT-A r1 - Question')

    def test_stop_passes_for_questions_asked_with_question_ask(self):
        self.write_legacy_record()
        questions = self.bind_stop_panel()

        def ask(identifier, section, *extra):
            path = self.root / f'{identifier}-section.md'
            path.write_text(section)
            result = subprocess.run(
                [sys.executable, str(PANEL), 'question', 'ask', '--questions', str(questions),
                 '--decisions', str(self.decisions), '--id', identifier, '--file', str(path),
                 *extra],
                text=True, capture_output=True,
                env=self.cli_environment(extra_env=self.panel_env()), cwd=self.work)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertRegex(result.stdout, rf'\A{identifier} r[0-9]+\n\Z')

        def assert_pass(message, heading):
            output = json.loads(self.stop_hook(message).stdout)
            self.assertEqual(set(output), {'systemMessage'})
            self.assertTrue(output['systemMessage'].startswith(f'❓ {heading}\n'))

        ask('LAT-A', '## 要合併嗎？\n\n背景。\n\n- A. 合併\n- B. 不合併\n', '--advisor', 'needs-human',
            '--authority-gap', '合併要真人核准', '--blocked-work', '交付')
        ask('LAT-H', '## 請登入\n\n背景。\n\n- A. 已完成\n', '--advisor', 'needs-human',
            '--authority-gap', '要使用者登入', '--blocked-work', '驗收',
            '--help-question', '--tried', '看過畫面')
        assert_pass('DECIDE: LAT-A r1', 'LAT-A r1 - 要合併嗎？')
        assert_pass('DECIDE: LAT-H r1', 'LAT-H r1 - 請登入')
        ask('LAT-A', '## 要合併嗎？\n\n背景改了。\n\n- A. 合併\n- B. 不合併\n')
        assert_pass('DECIDE: LAT-A r2', 'LAT-A r2 - 要合併嗎？')

    def test_stop_omission_check_skips_other_controllers_records(self):
        self.write_legacy_record()
        self.decisions.joinpath('LAT-A.md').write_text(
            f'- status: pending\n- advisor: needs-human\n- kind: help\n- tried: 看過畫面\n- session: {SESSION}\n')
        questions = self.bind_stop_panel()
        questions.write_text('## Question\nLAT-A · r1 · 待答\n')
        other = self.bind_stop_panel(session=OTHER, name='other')
        # Controller B's own gaps: no question, a recorded question, an archived one.
        self.decisions.joinpath('B-MISS.md').write_text(
            f'- status: pending\n- advisor: needs-human\n- session: {OTHER}\n')
        self.decisions.joinpath('B-REC.md').write_text(
            f'- status: pending\n- advisor: needs-human\n- session: {OTHER}\n')
        self.decisions.joinpath('B-ARCH.md').write_text('- status: pending\n- advisor: needs-human\n')
        other.write_text('## Done\nB-REC · r1 · 已記錄 · 2026-10-19T00:00:00+00:00\n')
        other.with_name(f'{other.stem}-archive.md').write_text('## Old\nB-ARCH · r1 · 已記錄\n')
        self.decisions.joinpath('B-BROKEN.md').write_text(f'# no status\n- session: {OTHER}\n')
        self.assert_stop_pass(self.stop_hook('Question\nDECIDE: LAT-A r1'), 'LAT-A r1 - Question')
        # A record with no owner evidence still counts as ours.
        unowned = self.decisions.joinpath('U-MISS.md')
        unowned.write_text('- status: pending\n- advisor: needs-human\n')
        self.assert_stop_block(self.stop_hook(), 'U-MISS：遺漏檢查缺少面板題目')
        unowned.unlink()
        # Controller A's own gaps still block, by session line or by its own files.
        self.decisions.joinpath('A-MISS.md').write_text(
            f'- status: pending\n- advisor: needs-human\n- session: {SESSION}\n')
        self.decisions.joinpath('A-REC.md').write_text('- status: pending\n- advisor: needs-human\n')
        self.decisions.joinpath('A-ARCH.md').write_text('- status: pending\n- advisor: needs-human\n')
        questions.write_text(questions.read_text() +
                             '\n## Done\nA-REC · r1 · 已記錄 · 2026-10-19T00:00:00+00:00\n')
        questions.with_name(f'{questions.stem}-archive.md').write_text('## Old\nA-ARCH · r1 · 已記錄\n')
        self.decisions.joinpath('A-BROKEN.md').write_text(f'# no status\n- session: {SESSION}\n')
        result = self.stop_hook('Question\nDECIDE: LAT-A r1')
        self.assert_stop_block(result, 'A-MISS：遺漏檢查缺少面板題目',
                               'A-REC：遺漏檢查不一致（問題檔已記錄）',
                               'A-ARCH：遺漏檢查不一致（問題已歸檔）',
                               'A-BROKEN.md：讀不出狀態')
        self.assertNotIn('B-', json.loads(result.stdout)['reason'])

    QUESTION_A = (
        '## **要不要**合併？\nLAT-A · r1 · 待答\n\n審查通過 ✅，見 `dev`。\n\n'
        '- A. 合併（建議）\n  第一段 **重點**。\n\n  - 子項目\n- B. 先不合併\n\n'
        '➡️ A：理由一 🚀。\n理由二。\n\n'
        '【詳細資訊】\n來由。\n\n第二段。\n【詳細資訊結束】\n\n答覆：\n\n- [ ] 送出\n')
    SHOWN_A = (
        '❓ LAT-A r1 - 要不要合併？\n\n審查通過 ✅，見 dev。\n\n'
        'A. 合併（建議）\n  第一段 重點。\n\n  - 子項目\nB. 先不合併\n\n'
        '➡️ A：理由一 🚀。\n理由二。\n\n'
        '【詳細資訊】\n來由。\n\n第二段。\n【詳細資訊結束】')
    QUESTION_B = ('## 要裝哪些？\nLAT-B · r2 · 待答\n\n背景。\n\n- [ ] Claude\n- [ ] Codex\n\n'
                  '答覆：\n\n- [ ] 送出\n')
    SHOWN_B = '❓ LAT-B r2 - 要裝哪些？\n\n背景。\n\n（複選題，可選多項）\nA. Claude\nB. Codex'

    def shown(self, result):
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        output = json.loads(result.stdout)
        self.assertEqual(set(output), {'systemMessage'})
        return output['systemMessage']

    def test_stop_shows_listed_questions_as_plain_text_without_a_chat_copy(self):
        reports = self.root / 'reports' / f'{SESSION}.jsonl'
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                def ask(message):
                    # Each ask starts with no reports, so a repeat is not held as already asked.
                    reports.unlink(missing_ok=True)
                    return self.stop_hook(message, client)
                self.activate_as(client)
                for name in ('LAT-A', 'LAT-B'):
                    self.decisions.joinpath(f'{name}.md').write_text(
                        '- status: pending\n- advisor: needs-human\n')
                questions = self.bind_stop_panel(client)
                questions.write_text(self.QUESTION_A + '\n' + self.QUESTION_B)
                # Background and the tag line are enough; the hook shows the full question.
                self.assertEqual(self.shown(ask('背景說明。\nDECIDE: LAT-A r1')), self.SHOWN_A)
                # The report keeps only the model's message.
                self.assertEqual([report['message'] for report in self.reports()],
                                 ['背景說明。\nDECIDE: LAT-A r1'])
                self.assertEqual(self.shown(ask('DECIDE: LAT-A r1')), self.SHOWN_A)
                # Several questions come in tag-line order, each once, with a separator line.
                self.assertEqual(self.shown(ask('DECIDE: LAT-B r2、LAT-A r1、LAT-B r2')),
                                 self.SHOWN_B + SEPARATOR + self.SHOWN_A)
                # Without IDs on the tag line, the `❓` headings name them in their order.
                self.assertEqual(self.shown(ask(
                    '❓ **LAT-B r2** 題\n❓ **LAT-A r1** 題\nDECIDE: 請選')),
                    self.SHOWN_B + SEPARATOR + self.SHOWN_A)
                # A help question is shown the same way.
                self.decisions.joinpath('LAT-A.md').write_text(
                    '- status: pending\n- advisor: needs-human\n- kind: help\n- tried: 看過畫面\n')
                self.assertEqual(self.shown(ask('DECIDE: LAT-A r1')), self.SHOWN_A)
                # Unbound: nothing shown and no chat copy compared, as before.
                (self.root / 'plugin-config/bindings.json').write_text(
                    '{"version": 2, "bindings": {}}')
                self.assert_silent(ask('DECIDE: LAT-A r1'))
                self.record.unlink()
                reports.unlink()

    def test_stop_held_question_is_not_shown_and_a_released_one_is(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.activate_as(client)
                path = self.decisions / 'LAT-A.md'
                path.write_text('- status: pending\n')
                self.bind_stop_panel(client).write_text(self.QUESTION_A)
                for message in ('DECIDE: LAT-A r1', 'DECIDE: LAT-A r1、LAT-B r2'):
                    # assert_stop_block also checks no systemMessage rides along with the hold.
                    self.assert_stop_block(self.stop_hook(message, client), '沒有參謀行')
                released = self.shown(self.stop_hook('DECIDE: LAT-A r1', client,
                                                     stop_hook_active=True))
                self.assertTrue(released.startswith(self.SHOWN_A + '\n\nLAT DECIDE 檢查未通過：'))
                self.assertIn('沒有參謀行', released)
                self.assertTrue(released.endswith('本回合已繼續過，不再攔下。'))
                # A released question missing from the file is named in a warning, not shown.
                released = self.shown(self.stop_hook('DECIDE: LAT-A r1、LAT-B r2', client,
                                                     stop_hook_active=True))
                self.assertTrue(released.startswith(
                    self.SHOWN_A + '\n\nLAT 題目代送失敗：自己的問題檔沒有 LAT-B r2 的待答題目，'
                    '請到面板查看。\n\nLAT DECIDE 檢查未通過：'))
                # A repeated tag line is held without delivery, then shown when released.
                path.write_text('- status: pending\n- advisor: needs-human\n')
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()
                self.assertEqual(self.shown(self.stop_hook('DECIDE: LAT-A r1', client)),
                                 self.SHOWN_A)
                self.assertEqual(set(json.loads(self.stop_hook('DECIDE: LAT-A r1', client).stdout)),
                                 {'decision', 'reason'})
                released = self.shown(self.stop_hook('DECIDE: LAT-A r1', client,
                                                     stop_hook_active=True))
                self.assertTrue(released.startswith(self.SHOWN_A + '\n\nLAT DECIDE 檢查未通過：'))
                self.assertIn('已在先前訊息', released)
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_stop_delivery_failures_only_add_a_warning(self):
        self.write_legacy_record()
        path = self.decisions / 'LAT-A.md'
        path.write_text('- status: pending\n- advisor: needs-human\n')
        questions = self.bind_stop_panel()
        questions.write_text(self.QUESTION_A)
        # A check error still releases and shows the question with the error note.
        path.write_bytes(b'\xff')
        shown = self.shown(self.stop_hook())
        self.assertTrue(shown.startswith(self.SHOWN_A + '\n\nLAT DECIDE 檢查發生錯誤，未攔下：'))
        # An unreadable question file fails both the check and the delivery: warnings only.
        path.write_text('- status: pending\n- advisor: needs-human\n')
        questions.write_bytes(b'\xff')
        shown = self.shown(self.stop_hook())
        self.assertTrue(shown.startswith('LAT 題目代送失敗，請到面板查看題目：'))
        self.assertIn('LAT DECIDE 檢查發生錯誤，未攔下', shown)
        # A binding that no longer matches the record is not used for delivery.
        questions.write_text(self.QUESTION_A)
        bindings = self.root / 'plugin-config/bindings.json'
        original = bindings.read_text()
        bindings.write_text(original.replace(str(self.work), str(self.root)))
        shown = self.shown(self.stop_hook())
        self.assertIn('LAT 題目代送失敗，請到面板查看題目：面板綁定與主控紀錄不符', shown)
        self.assertNotIn('❓', shown)
        bindings.write_text(original)
        # A renderer that throws after a passing check: the check result stays a pass.
        shim = self.root / 'render-fault.py'
        shim.write_text(
            'import importlib.util\n'
            f'spec = importlib.util.spec_from_file_location("lat_session", {str(SCRIPT)!r})\n'
            'helper = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(helper)\n'
            'questions = helper.panel_module("questions")\n'
            'def fail(question): raise RuntimeError("simulated render failure")\n'
            'questions.question_plain_text = fail\n'
            'raise SystemExit(helper.main())\n')
        result = self.cli('hook', script=shim, session=OTHER, payload=dict(
            hook_event_name='Stop', cwd=str(self.work), session_id=SESSION,
            stop_hook_active=False, last_assistant_message='DECIDE: LAT-A r1'))
        self.assertEqual(self.shown(result),
                         'LAT 題目代送失敗，請到面板查看題目：simulated render failure')

    def test_stop_once_per_turn_warning_and_error_outputs_for_both_clients(self):
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            self.assert_stop_block(self.stop_hook(client=client), 'LAT-A')
            warning = json.loads(self.stop_hook(client=client, stop_hook_active=True).stdout)
            self.assertEqual(set(warning), {'systemMessage'})
            self.assertIn('LAT-A', warning['systemMessage'])
            self.assert_stop_block(self.stop_hook(client=client), 'LAT-A')
            self.record.write_text('{broken')
            error = json.loads(self.stop_hook(client=client).stdout)
            self.assertEqual(set(error), {'systemMessage'})
            self.assertIn('發生錯誤', error['systemMessage'])
            self.write_legacy_record(client=client, decisions_path=str(self.root / 'missing'))
            self.assertIn('systemMessage', json.loads(self.stop_hook(client=client).stdout))

    def test_stop_corrupt_binding_and_failed_file_read_warn_without_hold(self):
        self.write_legacy_record()
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        self.bind_stop_panel()
        path = self.root / 'plugin-config/bindings.json'
        path.write_text('{"version": 2, "bindings": {"bad": 3}}')
        result = self.stop_hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(json.loads(result.stdout)), {'systemMessage'})
        path.write_text('{"version": 2, "bindings": {}}')
        self.decisions.joinpath('LAT-A.md').write_bytes(b'\xff')
        result = self.stop_hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(json.loads(result.stdout)), {'systemMessage'})

    def test_stop_known_identity_mismatches_and_other_sessions_are_silent(self):
        self.assert_silent(self.stop_hook())
        for key, value in (('client', 'claude'), ('session_id', OTHER), ('role', 'worker'),
                           ('workspace', str(self.root)), ('status', 'completed')):
            self.write_legacy_record(**{key: value})
            self.assert_silent(self.stop_hook())
        self.write_legacy_record()
        self.assert_silent(self.stop_hook(session_id=OTHER))
        self.assert_silent(self.stop_hook(cwd=str(self.root)))
        self.assert_silent(self.stop_hook(hook_event_name='SubagentStop'))
        child = self.work / 'child'
        child.mkdir()
        self.assert_stop_block(self.stop_hook(cwd=str(child)), 'LAT-A')
        child.joinpath('.git').mkdir()
        self.assert_silent(self.stop_hook(cwd=str(child)))

    def test_activate_records_rule_fingerprint_and_identical_rerun_succeeds(self):
        self.activate()
        first = json.loads(self.record.read_text())
        self.assertEqual(first['skill_dir'], str(SKILL))
        self.assertIn('SKILL.md', first['rule_fingerprint'])
        self.assertIn('references/recovery.md', first['rule_fingerprint'])
        self.assertTrue(all(name == 'SKILL.md' or name.startswith('references/')
                            for name in first['rule_fingerprint']))
        self.activate()
        self.assertEqual(json.loads(self.record.read_text()), first)

    def test_activate_stamps_the_round_start_and_a_rerun_keeps_it(self):
        self.activate()
        first = json.loads(self.record.read_text())['started_at_utc']
        self.assertLess(abs((datetime.now(timezone.utc) - datetime.fromisoformat(first)).total_seconds()), 300)
        record = json.loads(self.record.read_text())
        record['started_at_utc'] = '2026-01-02T03:04:05+00:00'
        self.record.write_text(json.dumps(record))
        self.activate()
        self.assertEqual(json.loads(self.record.read_text())['started_at_utc'], '2026-01-02T03:04:05+00:00')

    def test_a_new_round_gets_a_new_start_and_history_keeps_the_old_one(self):
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        record = json.loads(self.record.read_text())
        record['started_at_utc'] = '2026-01-02T03:04:05+00:00'
        self.record.write_text(json.dumps(record))
        self.activate()
        current = json.loads(self.record.read_text())
        self.assertNotEqual(current['started_at_utc'], '2026-01-02T03:04:05+00:00')
        self.assertEqual(current['history'][0]['started_at_utc'], '2026-01-02T03:04:05+00:00')

    def test_finished_session_starts_new_round_with_fresh_paths_and_fingerprint(self):
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        previous = json.loads(self.record.read_text())
        previous['rule_fingerprint'] = {'SKILL.md': 'previous-rule-content'}
        self.record.write_text(json.dumps(previous))
        progress = self.work / 'next-progress.md'
        progress.write_text('Next round tracker links\n')
        decisions = self.work / 'next-decisions'
        decisions.mkdir()
        tasks = self.work / 'next-tasks'
        tasks.mkdir()
        env, log = self.tab_env()
        result = self.cli('activate', '--workspace', self.work, '--progress', progress,
                          '--decisions', decisions, '--tasks', tasks,
                          '--hcom-name', 'next-orch', extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(self.record), result.stdout.splitlines())
        self.assertIn('已開始第 2 輪', result.stdout.splitlines())
        current = json.loads(self.record.read_text())
        self.assertEqual(current['history'], [previous])
        self.assertEqual(current['status'], 'active')
        self.assertEqual(current['progress_path'], str(progress))
        self.assertEqual(current['decisions_path'], str(decisions))
        self.assertEqual(current['tasks_path'], str(tasks))
        self.assertEqual(current['hcom_name'], 'next-orch')
        self.assertNotEqual(current['rule_fingerprint'], previous['rule_fingerprint'])
        self.assertIn('references/recovery.md', current['rule_fingerprint'])
        bindings = json.loads((self.root / 'plugin-config/bindings.json').read_text())
        self.assertEqual(bindings['bindings'][SESSION]['hcom_name'], 'next-orch')
        self.assertEqual(self.tab_calls(log),
                         ['tab get herdr-tab', 'tab rename herdr-tab lat-orch'])
        self.wait_for(self.fake_uv_log.exists)
        self.assertIn(f'--orchestrator next-orch --tasks {tasks} --decisions {decisions}',
                      self.fake_uv_log.read_text())
        self.assertTrue(self.process_exists(self.watcher_pid()))

        rerun = self.cli('activate', '--workspace', self.work, '--progress', progress,
                         '--decisions', decisions, '--tasks', tasks,
                         '--hcom-name', 'next-orch', extra_env=env)
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        self.assertEqual(json.loads(self.record.read_text()), current)
        refused = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                           '--decisions', self.decisions)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(json.loads(self.record.read_text()), current)

    def test_activate_preserves_unnotified_baseline_and_upgrades_records_without_one(self):
        self.activate()
        record = json.loads(self.record.read_text())
        record['rule_fingerprint'] = {'SKILL.md': 'previous-rule-content'}
        self.record.write_text(json.dumps(record))
        self.activate()
        self.assertEqual(json.loads(self.record.read_text())['rule_fingerprint'],
                         record['rule_fingerprint'])
        del record['rule_fingerprint']
        self.record.write_text(json.dumps(record))
        self.activate()
        self.assertIn('references/recovery.md',
                      json.loads(self.record.read_text())['rule_fingerprint'])

    def test_two_finished_rounds_preserve_order_and_shared_workspace_files(self):
        self.activate()
        shared = [self.progress, self.decisions / 'decision.md', self.tasks / 'task.md',
                  self.work / '.lat/watch/state.json', self.work / '.lat/watch/waits.json']
        for path in shared[1:]:
            path.write_text('Shared workspace content\n')
        original = {path: path.read_bytes() for path in shared}
        archived = []
        for status, number in (('completed', 2), ('cancelled', 3)):
            result = self.cli('deactivate', '--workspace', self.work, '--status', status)
            self.assertEqual(result.returncode, 0, result.stderr)
            previous = json.loads(self.record.read_text())
            archived.append({key: value for key, value in previous.items() if key != 'history'})
            result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                              '--decisions', self.decisions)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'已開始第 {number} 輪', result.stdout.splitlines())
            current = json.loads(self.record.read_text())
            self.assertEqual(current['history'], archived)
            pid = self.watcher_pid()
            rerun = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                             '--decisions', self.decisions)
            self.assertEqual(rerun.returncode, 0, rerun.stderr)
            self.assertIn(f'已開始第 {number} 輪', rerun.stdout.splitlines())
            self.assertEqual(json.loads(self.record.read_text()), current)
            self.assertEqual(self.watcher_pid(), pid)
        self.assertEqual({path: path.read_bytes() for path in shared}, original)

    def test_unrecognizable_finished_record_is_refused_without_changes(self):
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        valid = json.loads(self.record.read_text())
        broken = [dict(valid, status='unknown'), dict(valid, client='claude'),
                  dict(valid, session_id=OTHER), dict(valid, role='worker'),
                  dict(valid, workspace=str(self.root)), dict(valid, history={}),
                  dict(valid, history=[42]), dict(valid, skill_dir=None),
                  dict(valid, progress_path='relative.md'), dict(valid, hcom_name=42)]
        broken.append({key: value for key, value in valid.items() if key != 'decisions_path'})
        for record in broken:
            with self.subTest(record=record):
                self.record.write_text(json.dumps(record))
                original = self.record.read_bytes()
                result = self.cli('activate', '--workspace', self.work,
                                  '--progress', self.progress, '--decisions', self.decisions)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.record.read_bytes(), original)

    def test_new_round_partial_failure_retry_does_not_archive_twice(self):
        self.activate()
        for failure, number in (('binding', 2), ('watcher', 3)):
            with self.subTest(failure=failure):
                result = self.cli('deactivate', '--workspace', self.work)
                self.assertEqual(result.returncode, 0, result.stderr)
                env, log = self.tab_env()
                failed_env = dict(env)
                uv = self.binary / 'uv'
                launcher = uv.read_bytes()
                if failure == 'binding':
                    failed_env['HERDR_PANE_ID'] = ''
                else:
                    uv.write_text('#!/missing-test-interpreter\n')
                    failed_env['PATH'] = str(self.binary)
                args = ('activate', '--workspace', self.work, '--progress', self.progress,
                        '--decisions', self.decisions)
                failed = self.cli(*args, extra_env=failed_env)
                self.assertNotEqual(failed.returncode, 0)
                self.assertIn('自動綁定失敗' if failure == 'binding' else 'No such file',
                              failed.stderr)
                current = json.loads(self.record.read_text())
                self.assertEqual(current['status'], 'active')
                self.assertEqual(len(current['history']), number - 1)
                self.assertIn(f'已開始第 {number} 輪', failed.stdout.splitlines())
                self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
                uv.write_bytes(launcher)
                retry = self.cli(*args, extra_env=env)
                self.assertEqual(retry.returncode, 0, retry.stderr)
                self.assertIn(f'已開始第 {number} 輪', retry.stdout.splitlines())
                self.assertEqual(json.loads(self.record.read_text()), current)
                self.assertTrue(self.process_exists(self.watcher_pid()))
                binding = json.loads((self.root / 'plugin-config/bindings.json').read_text())
                self.assertEqual(binding['bindings'][SESSION]['herdr_pane'], 'herdr-pane')
                self.assertIn('tab rename herdr-tab lat-orch', self.tab_calls(log))

    def test_new_round_recovery_stop_and_deactivate_use_only_current_fields(self):
        self.activate()
        self.decisions.joinpath('LAT-A.md').write_text('- status: approved\n')
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        previous = json.loads(self.record.read_text())
        progress = self.work / 'new-progress.md'
        progress.write_text('New progress\n')
        decisions = self.work / 'new-decisions'
        decisions.mkdir()
        decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        result = self.cli('activate', '--workspace', self.work, '--progress', progress,
                          '--decisions', decisions)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.seed_draft()
        self.progress.unlink()
        for source in ('compact', 'resume'):
            recovered = self.hook(source=source)
            self.assertEqual(recovered.returncode, 0, recovered.stderr)
            pointer = json.loads(recovered.stdout)['hookSpecificOutput']['additionalContext']
            self.assertIn(f'LAT recovery record: {self.record}', pointer)
            self.assertNotIn('recovery error', pointer)
            current = json.loads(self.record.read_text())
            self.assertEqual(current['progress_path'], str(progress))
            self.assertEqual(current['decisions_path'], str(decisions))
            self.assertEqual(current['history'], [previous])
        self.assert_silent(self.stop_hook())
        decisions.joinpath('LAT-A.md').write_text('- status: approved\n')
        self.assert_stop_block(self.stop_hook(), '不是 pending')
        pid = self.watcher_pid()
        result = self.cli('deactivate', '--workspace', self.work)
        self.assertEqual(result.returncode, 0, result.stderr)
        current = json.loads(self.record.read_text())
        self.assertEqual(current['status'], 'ended')
        self.assertEqual(current['history'], [previous])
        self.assert_silent(self.hook())
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
        self.wait_for(lambda: not self.process_exists(pid))

    def test_claude_cancelled_legacy_round_uses_current_skill_and_fresh_fingerprint(self):
        previous = self.write_legacy_record(client='claude', status='cancelled',
                                           skill_dir=str(self.root / 'old-skill'),
                                           rule_fingerprint={'SKILL.md': 'old-content'})
        env, log = self.tab_env()
        args = ('activate', '--client', 'claude', '--workspace', self.work,
                '--progress', self.progress, '--decisions', self.decisions)
        result = self.cli(*args, claude_session=SESSION, extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('已開始第 2 輪', result.stdout.splitlines())
        current = json.loads(self.record.read_text())
        self.assertEqual(current['history'], [previous])
        self.assertEqual(current['skill_dir'], str(SKILL))
        self.assertEqual(current['client'], 'claude')
        self.assertEqual(current['tasks_path'], str(self.tasks))
        self.assertIn('references/recovery.md', current['rule_fingerprint'])
        self.assertTrue(self.process_exists(self.watcher_pid()))
        self.assertIn('tab rename herdr-tab lat-orch', self.tab_calls(log))
        bindings = json.loads((self.root / 'plugin-config/bindings.json').read_text())
        self.assertEqual(bindings['bindings'][SESSION]['client'], 'claude')
        rerun = self.cli(*args, claude_session=SESSION, extra_env=env)
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        self.assertEqual(json.loads(self.record.read_text()), current)

    def watcher_pid(self, session=SESSION):
        return int((self.work / '.lat/watch' / f'{session}.pid').read_text())

    def wait_for(self, predicate, timeout=3):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail('Timed out waiting for watcher process state')

    def process_exists(self, pid):
        return Path(f'/proc/{pid}').exists()

    def process_is_gone_or_zombie(self, pid):
        try:
            return Path(f'/proc/{pid}/stat').read_text().rsplit(') ', 1)[1][0] == 'Z'
        except FileNotFoundError:
            return True

    def stop_fake_watchers(self):
        for path in (self.work / '.lat/watch').glob('*.pid'):
            try:
                os.killpg(int(path.read_text()), 15)
            except (FileNotFoundError, ProcessLookupError, ValueError):
                pass
        # A watcher whose pid file is missing or not yet written is still ours: it runs
        # a fake uv inside this test's temp dir.
        leak_check.stop_under(self.root)

    def terminate_process(self, process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(1)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(1)

    def process_waits_for_lock(self, pid):
        for line in Path('/proc/locks').read_text().splitlines():
            fields = line.split()
            if len(fields) > 5 and fields[1] == '->' and fields[5] == str(pid):
                return True
        return False

    def hook(self, extra_env=None, **overrides):
        payload = dict(hook_event_name='SessionStart', source='compact',
                       cwd=str(self.work), session_id=SESSION)
        payload.update(overrides)
        return self.cli('hook', payload=payload, session=OTHER, extra_env=extra_env)

    def write_legacy_record(self, **extra):
        record = dict(
            client='codex', session_id=SESSION, role='orchestrator',
            workspace=str(self.work), status='active', skill_dir=str(SKILL),
            progress_path=str(self.progress), decisions_path=str(self.decisions),
        )
        record.update(extra)
        self.record.parent.mkdir(parents=True, exist_ok=True)
        self.record.write_text(json.dumps(record))
        return record

    def panel_env(self, herdr_body=None):
        herdr = self.binary / 'herdr'
        herdr.write_text(herdr_body or (
            '#!/bin/sh\n'
            'test "$*" = "plugin list --plugin lat.panel --json" || exit 91\n'
            'printf \'%s\\n\' \'{"result":{"plugins":[{"plugin_id":"lat.panel","enabled":true}]}}\'\n'
        ))
        herdr.chmod(0o755)
        return {
            'PATH': f'{self.binary}:{os.environ["PATH"]}',
            'HERDR_WORKSPACE_ID': 'herdr-workspace',
            'HERDR_TAB_ID': 'herdr-tab',
            'HERDR_PANE_ID': 'herdr-pane',
            'HERDR_PLUGIN_CONFIG_DIR': str(self.root / 'plugin-config'),
        }

    def test_activate_binds_enabled_panel_and_prints_questions_path(self):
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'nifo-bind-lezo',
            extra_env=self.panel_env(),
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        questions = self.work / '.lat/questions/nifo-bind-lezo.md'
        self.assertIn(str(questions), result.stdout)
        bindings = json.loads(
            (self.root / 'plugin-config/bindings.json').read_text()
        )['bindings']
        self.assertEqual(bindings[SESSION]['questions_path'], str(questions))

    def test_enabled_panel_without_explicit_hcom_name_fails_before_record_creation(self):
        env = self.panel_env()
        env['HCOM_INSTANCE_NAME'] = 'stale-name-must-not-be-used'
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--tasks', self.tasks, extra_env=env,
            watch_args=False,
        )

        self.assertNotEqual(result.returncode, 0)
        remedy = (
            f'uv run --no-project python {SCRIPT} activate --client codex '
            f'--workspace {self.work} --progress {self.progress} '
            f'--decisions {self.decisions} --tasks {self.tasks} '
            '--hcom-name \'<主控-HCOM-名稱>\''
        )
        self.assertIn(remedy, result.stderr)
        self.assertFalse(self.record.exists())
        self.assertFalse((self.root / 'plugin-config/bindings.json').exists())

    def test_activate_rejects_invalid_watcher_identity_and_task_directory(self):
        invalid_name = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--tasks', self.tasks,
            '--hcom-name', 'not/a-name', watch_args=False,
        )
        missing_tasks = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--tasks', self.work / 'missing-tasks',
            '--hcom-name', 'orch', watch_args=False,
        )

        self.assertNotEqual(invalid_name.returncode, 0)
        self.assertIn('valid explicit --hcom-name', invalid_name.stderr)
        self.assertNotEqual(missing_tasks.returncode, 0)
        self.assertIn('missing-tasks', missing_tasks.stderr)
        self.assertFalse(self.record.exists())

    def test_activate_without_enabled_panel_keeps_working_and_explains_skip(self):
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.record.exists())
        self.assertIn('面板未啟用，略過綁定', result.stdout)

    def test_missing_herdr_command_counts_as_disabled_even_inside_workspace(self):
        binary = self.root / 'empty-bin'
        binary.mkdir()
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions,
            extra_env={'PATH': f'{binary}:{self.binary}',
                       'HERDR_WORKSPACE_ID': 'herdr-workspace'},
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('面板未啟用，略過綁定', result.stdout)

    def test_disabled_panel_list_entry_keeps_activation_unbound(self):
        env = self.panel_env(
            '#!/bin/sh\n'
            'printf \'%s\\n\' \'{"plugins":[{"plugin_id":"lat.panel","enabled":false}]}\'\n'
        )
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, extra_env=env,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('面板未啟用，略過綁定', result.stdout)
        self.assertFalse((self.root / 'plugin-config/bindings.json').exists())

    def test_plugin_list_failure_is_loud_and_does_not_create_record(self):
        env = self.panel_env('#!/bin/sh\necho "socket unavailable" >&2\nexit 23\n')
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'nifo-bind-lezo',
            extra_env=env,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn('cannot check lat.panel: socket unavailable', result.stderr)
        self.assertIn('請修復 Herdr 後重新執行：uv run --no-project', result.stderr)
        self.assertFalse(self.record.exists())

    def test_unexpected_plugin_list_json_is_loud_and_does_not_create_record(self):
        env = self.panel_env('#!/bin/sh\nprintf \'%s\\n\' \'{}\'\n')
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'nifo-bind-lezo',
            extra_env=env,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn('missing plugins list', result.stderr)
        self.assertFalse(self.record.exists())

    def test_bind_failure_keeps_active_record_and_prints_manual_command(self):
        env = self.panel_env()
        env.pop('HERDR_PANE_ID')
        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'nifo-bind-lezo',
            extra_env=env,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        manual = (
            f'uv run --no-project python {PANEL} bind '
            f'--hcom-name nifo-bind-lezo --client codex --session-id {SESSION} '
            f'--workspace {self.work}'
        )
        self.assertIn(manual, result.stderr)
        self.assertNotIn("--herdr-pane ''", result.stderr)

        env['HERDR_PANE_ID'] = 'repaired-pane'
        recovered = subprocess.run(
            [sys.executable, str(PANEL), 'bind', '--hcom-name', 'nifo-bind-lezo',
             '--client', 'codex', '--session-id', SESSION, '--workspace', self.work],
            text=True, capture_output=True, env=env, cwd=self.work,
        )
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        binding = json.loads(recovered.stdout)['binding']
        self.assertEqual(binding['herdr_pane'], 'repaired-pane')

    def test_deactivate_unbinds_own_session_and_is_idempotent(self):
        env = self.panel_env()
        activated = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'nifo-bind-lezo',
            extra_env=env,
        )
        self.assertEqual(activated.returncode, 0, activated.stderr)
        deactivate_args = (
            'deactivate', '--workspace', self.work,
            '--session-id', SESSION,
        )

        first = self.cli(*deactivate_args, session=OTHER, extra_env=env)
        second = self.cli(*deactivate_args, session=OTHER, extra_env=env)

        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertIn('"removed": 1', first.stdout)
        self.assertIn('"removed": 0', second.stdout)
        bindings = json.loads(
            (self.root / 'plugin-config/bindings.json').read_text()
        )['bindings']
        self.assertEqual(bindings, {})

    def test_deactivate_deletes_only_its_own_empty_new_location_question_file(self):
        env = self.panel_env()
        legacy = self.work / '.lat/questions-orch.md'
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_text('## Old\nOLD · r1 · 已記錄 · 2026-10-01T00:00:00+00:00\n\n答覆：A\n\n- [x] 送出\n')
        original = legacy.read_bytes()
        questions = self.work / '.lat/questions/orch.md'
        for text, kept in (('# 問題\n', False),
                           ('## Q\nLAT-A · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n', True),
                           ('## Q\nLAT-A · r1 · 待答\n\n答覆：A\n\n- [x] 送出\n', True)):
            with self.subTest(text=text):
                activated = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                                     '--decisions', self.decisions, '--hcom-name', 'orch',
                                     extra_env=env)
                self.assertEqual(activated.returncode, 0, activated.stderr)
                self.assertIn(f'問題檔：{questions}', activated.stdout)
                questions.write_text(text)
                self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n')

                result = self.cli('deactivate', '--workspace', self.work, extra_env=env)

                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(questions.exists(), kept)
                self.assertEqual('已刪除空問題檔' in result.stdout, not kept)
                self.assertTrue((questions.parent / '.orch.md.lock').exists())
                self.assertEqual(legacy.read_bytes(), original)

    def test_activate_starts_one_watcher_and_deactivate_stops_it(self):
        self.activate()
        pid = self.watcher_pid()
        self.wait_for(lambda: self.fake_uv_log.exists())
        first_log = self.fake_uv_log.read_text().splitlines()
        self.assertEqual(len(first_log), 1)
        self.assertIn('lat-watch.py run', first_log[0])
        self.assertIn(f'--orchestrator orch --tasks {self.tasks}', first_log[0])

        self.activate()
        self.assertEqual(self.watcher_pid(), pid)
        self.assertEqual(self.fake_uv_log.read_text().splitlines(), first_log)

        result = self.cli('deactivate', '--workspace', self.work)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.wait_for(lambda: not self.process_exists(pid))
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())

    def fake_reaper(self, body):
        """A stand-in reap command that logs its arguments; never the real reaper."""
        calls = self.root / 'reap.log'
        reaper = self.binary / 'fake-reap'
        reaper.write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{calls}"\n{body}\n')
        reaper.chmod(0o755)
        return calls, {'LAT_REAP_COMMAND': str(reaper)}

    def test_deactivate_releases_own_keeps_then_reaps_and_prints_the_result(self):
        self.activate()
        calls, environment = self.fake_reaper(
            'case "$1" in release) echo "Released 1 keep(s) made by $3";;\n'
            '  reap) echo "PID 4242 (worker): exited after SIGTERM [keep ended]";; esac')

        result = self.cli('deactivate', '--workspace', self.work, extra_env=environment)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls.read_text().splitlines(),
                         ['release --by orch', 'reap --trigger deactivate'])
        self.assertIn('Released 1 keep(s) made by orch', result.stdout)
        self.assertIn('PID 4242 (worker): exited after SIGTERM [keep ended]', result.stdout)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'ended')

    def test_failed_reap_prints_one_line_and_does_not_block_deactivation(self):
        self.activate()
        pid = self.watcher_pid()
        self.wait_for(lambda: self.fake_uv_log.exists())
        for step in ('release', 'reap'):
            with self.subTest(step=step):
                self.record.write_text(json.dumps(
                    dict(json.loads(self.record.read_text()), status='active')))
                calls, environment = self.fake_reaper(
                    f'test "$1" = {step} || exit 0\n'
                    'echo "Waiting for the reap lock"\n'
                    'echo "Skipped: another reap holds the lock (waited too long)"; exit 1')

                result = self.cli('deactivate', '--workspace', self.work, extra_env=environment)

                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(self.record.read_text())['status'], 'ended')
                failures = [line for line in result.stdout.splitlines() if '服務回收' in line]
                self.assertEqual(len(failures), 1, result.stdout)
                self.assertIn('Skipped: another reap holds the lock', failures[0])
                self.assertNotIn('Waiting for the reap lock', result.stdout)
                calls.unlink()
        self.wait_for(lambda: not self.process_exists(pid))

    def test_deactivate_releases_only_the_controllers_own_wait(self):
        self.activate()
        waits = self.work / '.lat/watch/waits'
        waits.mkdir(parents=True, exist_ok=True)
        declaration = dict(agent='orch', kind='agent', target='worker', active=True,
                           declared_at=0, declared_at_utc='1970-01-01T00:00:00+00:00',
                           deadline_at=3000)
        (waits / 'orch.json').write_text(json.dumps(declaration))
        (waits / 'worker.json').write_text(json.dumps(dict(declaration, agent='worker',
                                                           target='orch')))

        result = self.cli('deactivate', '--workspace', self.work)

        self.assertEqual(result.returncode, 0, result.stderr)
        own = json.loads((waits / 'orch.json').read_text())
        self.assertFalse(own['active'])
        self.assertEqual(own['released_reason'], 'deactivated')
        self.assertTrue(json.loads((waits / 'worker.json').read_text())['active'])

    def test_deactivate_drops_an_expiry_nudge_still_waiting_for_delivery(self):
        self.activate()
        waits = self.work / '.lat/watch/waits'
        waits.mkdir(parents=True, exist_ok=True)
        expired = dict(agent='orch', kind='agent', target='worker', active=False,
                       declared_at=0, declared_at_utc='1970-01-01T00:00:00+00:00',
                       deadline_at=3000, released_reason='expired', expiry_nudge_pending=True,
                       expiry_count=2, expiry_declared_at=['a', 'b'],
                       expiry_notice=dict(target='worker', declared_at=['a', 'b'],
                                          conversation_delivered=False, delivered=False))
        (waits / 'orch.json').write_text(json.dumps(expired))

        result = self.cli('deactivate', '--workspace', self.work)

        self.assertEqual(result.returncode, 0, result.stderr)
        saved = json.loads((waits / 'orch.json').read_text())
        self.assertEqual(saved['released_reason'], 'deactivated')
        spec = importlib.util.spec_from_file_location('lat_watch', SCRIPT.with_name('lat-watch.py'))
        watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watch)
        ready = watch.Observation('orch', 'listening', True, False, 10, 10, 1,
                                  is_orchestrator=True)
        _, actions, events = watch.decide_wait(saved, ready, None, None, 4000)
        self.assertEqual((actions, events), ([], []))

    def test_stale_pid_for_unrelated_process_is_replaced_without_signalling_it(self):
        unrelated = subprocess.Popen(['sleep', '30'], start_new_session=True)
        self.addCleanup(self.terminate_process, unrelated)
        pid_path = self.work / '.lat/watch' / f'{SESSION}.pid'
        pid_path.parent.mkdir(parents=True)
        pid_path.write_text(f'{unrelated.pid}\n')

        self.activate()

        self.assertNotEqual(self.watcher_pid(), unrelated.pid)
        self.assertIsNone(unrelated.poll())

    def test_deactivate_refuses_matching_process_that_is_not_group_leader(self):
        command = [
            str(self.binary / 'uv'), 'run', '--no-project', 'python',
            str(SKILL / 'scripts/lat-watch.py'), 'run', '--workspace', str(self.work),
            '--orchestrator', 'orch', '--tasks', str(self.tasks),
            '--decisions', str(self.decisions),
        ]
        env = dict(os.environ, FAKE_UV_LOG=str(self.fake_uv_log))
        process = subprocess.Popen(command, cwd=self.work, env=env)
        self.addCleanup(self.terminate_process, process)
        self.wait_for(lambda: self.fake_uv_log.exists())
        record = dict(
            client='codex', session_id=SESSION, role='orchestrator',
            workspace=str(self.work), status='active', skill_dir=str(SKILL),
            progress_path=str(self.progress), decisions_path=str(self.decisions),
            tasks_path=str(self.tasks), hcom_name='orch',
        )
        self.record.parent.mkdir(parents=True)
        self.record.write_text(json.dumps(record))
        pid_path = self.work / '.lat/watch' / f'{SESSION}.pid'
        pid_path.parent.mkdir(parents=True)
        pid_path.write_text(f'{process.pid}\n')

        result = self.cli('deactivate', '--workspace', self.work)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn('process group does not match', result.stderr)
        self.assertIsNone(process.poll())
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        pid_path.unlink()

    def test_deactivate_escalates_when_watcher_ignores_term(self):
        uv = self.binary / 'uv'
        uv.write_text(
            '#!/bin/sh\n'
            'printf \'%s\\n\' "$$ $*" >> "$FAKE_UV_LOG"\n'
            'trap \'printf TERM\\n >> "$FAKE_TERM_LOG"\' TERM\n'
            'while :; do sleep 0.05; done\n'
        )
        term_log = self.root / 'term.log'
        activated = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions,
            extra_env={'FAKE_TERM_LOG': str(term_log)},
        )
        self.assertEqual(activated.returncode, 0, activated.stderr)
        pid = self.watcher_pid()

        stopped = self.cli('deactivate', '--workspace', self.work)

        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        self.wait_for(lambda: not self.process_exists(pid))
        self.assertTrue(term_log.exists())
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())

    def test_zombie_pid_is_not_considered_a_running_watcher(self):
        zombie = subprocess.Popen(['/bin/sh', '-c', 'exit 0'])
        self.addCleanup(self.terminate_process, zombie)
        stat_path = Path(f'/proc/{zombie.pid}/stat')
        self.wait_for(lambda: stat_path.exists() and
                      stat_path.read_text()[stat_path.read_text().rfind(')') + 2:].startswith('Z '))
        spec = importlib.util.spec_from_file_location('lat_session_zombie', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)

        self.assertFalse(helper.watcher_process_matches(zombie.pid, ('run',)))

    def test_hook_restarts_a_dead_active_watcher_without_extra_output(self):
        self.activate()
        old_pid = self.watcher_pid()
        os.killpg(old_pid, 15)
        self.wait_for(lambda: not self.process_exists(old_pid))

        result = self.hook()

        self.assertEqual(result.returncode, 0, result.stderr)
        context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
        self.assertEqual(context.count('LAT recovery record:'), 1)
        new_pid = self.watcher_pid()
        self.assertNotEqual(new_pid, old_pid)
        self.wait_for(lambda: len(self.fake_uv_log.read_text().splitlines()) == 2)

    def test_cleanup_stops_a_watcher_child_even_when_the_pid_file_is_gone(self):
        child_file = self.root / 'child.pid'
        (self.binary / 'uv').write_text(
            '#!/bin/sh\n'
            'cd /\n'  # the child then matches by ancestry only, not by cwd or argv
            'sleep 60 &\n'
            f'echo $! > "{child_file}.tmp" && mv "{child_file}.tmp" "{child_file}"\n'
            'wait\n')
        self.activate()
        self.wait_for(child_file.exists)
        child = int(child_file.read_text())
        # Only the fallback (scan by ownership) can find it once the pid file is gone.
        (self.work / '.lat/watch' / f'{SESSION}.pid').unlink()
        self.assertTrue(self.doCleanups())
        self.wait_for(lambda: self.process_is_gone_or_zombie(child))

    def test_hook_restarts_a_watcher_that_stopped_itself_after_its_orchestrator_left(self):
        self.activate()
        old_pid = self.watcher_pid()
        spec = importlib.util.spec_from_file_location('lat_watch', SKILL / 'scripts/lat-watch.py')
        watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watch)
        reason = 'orchestrator orch missing from HCOM for 60 minutes'

        self.assertEqual(watch.stop_self(self.work, 'orch', reason, 3600, pgid=old_pid), SESSION)
        os.killpg(old_pid, 15)
        self.wait_for(lambda: not self.process_exists(old_pid))

        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
        record = json.loads(self.record.read_text())
        self.assertEqual(record['status'], 'active')
        self.assertEqual(record['watcher_stopped']['reason'], reason)
        self.assertIn(f'LAT watch stopped: {reason}',
                      (self.work / '.lat/watch' / f'{SESSION}.log').read_text())
        result = self.hook(source='resume')
        self.assertEqual(result.returncode, 0, result.stderr)
        new_pid = self.watcher_pid()
        self.assertNotEqual(new_pid, old_pid)
        self.assertTrue(self.process_exists(new_pid))

    def linked_worktree(self):
        main, worktree = self.root / 'repo', self.root / 'wt'
        git = ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
        subprocess.run([*git, 'init', '-q', str(main)], check=True)
        subprocess.run([*git, '-C', str(main), 'commit', '-q', '--allow-empty', '-m', 'init'],
                       check=True)
        subprocess.run([*git, '-C', str(main), 'worktree', 'add', '-q', str(worktree)], check=True)
        return main, worktree

    def kill_group_later(self, pid):
        def kill():
            try:
                os.killpg(pid, 15)
            except ProcessLookupError:
                pass
        self.addCleanup(kill)

    def test_worktree_controller_lives_in_main_lat_through_stop_resume_and_deactivate(self):
        main, worktree = self.linked_worktree()
        result = self.cli('activate', '--workspace', worktree, '--progress', self.progress,
                          '--decisions', self.decisions)
        self.assertEqual(result.returncode, 0, result.stderr)
        record_path = main / '.lat/sessions' / f'{SESSION}.json'
        self.assertEqual(json.loads(record_path.read_text())['workspace'], str(worktree))
        pid_path = main / '.lat/watch' / f'{SESSION}.pid'
        old_pid = int(pid_path.read_text())
        self.kill_group_later(old_pid)
        spec = importlib.util.spec_from_file_location('lat_watch', SKILL / 'scripts/lat-watch.py')
        watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watch)

        reason = 'orchestrator orch missing from HCOM for 60 minutes'
        self.assertEqual(watch.stop_self(worktree, 'orch', reason, 3600, pgid=old_pid), SESSION)
        os.killpg(old_pid, 15)
        self.wait_for(lambda: not self.process_exists(old_pid))
        self.assertFalse(pid_path.exists())
        self.assertEqual(json.loads(record_path.read_text())['watcher_stopped']['reason'], reason)

        resumed = self.hook(source='resume', cwd=str(worktree))
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertIn(f'LAT recovery record: {record_path}', resumed.stdout)
        new_pid = int(pid_path.read_text())
        self.kill_group_later(new_pid)
        self.assertTrue(self.process_exists(new_pid))

        result = self.cli('deactivate', '--workspace', worktree)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.wait_for(lambda: not self.process_exists(new_pid))
        self.assertEqual(json.loads(record_path.read_text())['status'], 'ended')
        self.assertFalse((worktree / '.lat').exists())

    def work_with_linked_worktree(self):
        """Make self.work a real repository and add a linked worktree of it."""
        worktree = self.root / 'wt'
        git = ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
        subprocess.run([*git, 'init', '-q', str(self.work)], check=True)
        subprocess.run([*git, '-C', str(self.work), 'commit', '-q', '--allow-empty', '-m', 'init'],
                       check=True)
        subprocess.run([*git, '-C', str(self.work), 'worktree', 'add', '-q', str(worktree)],
                       check=True)
        return worktree

    def test_stop_checks_run_from_a_linked_worktree_of_the_controller_workspace(self):
        worktree = self.work_with_linked_worktree()
        self.activate()
        self.assert_stop_block(self.stop_hook('Question\nDECIDE: check-pending', cwd=str(worktree)),
                               '沒有寫出題號與版本')
        count = len(self.reports())
        self.assert_silent(self.stop_hook('DONE: finished', cwd=str(worktree)))
        self.assertEqual(len(self.reports()), count + 1)
        self.assertEqual((self.reports()[-1]['tag'], self.reports()[-1]['summary']),
                         ('DONE', 'finished'))

    def test_prompt_reminder_and_close_check_run_from_a_linked_worktree(self):
        worktree = self.work_with_linked_worktree()
        self.activate()
        self.ask('LAT-A', '要合併嗎？')
        text = self.prompt_context(self.prompt_hook(cwd=str(worktree)))
        self.assertIn('LAT-A r1「要合併嗎？」', text)
        result = self.close_hook('gh issue close 458', '- [ ] 還沒測\n', cwd=worktree)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('issue 458 still has unchecked acceptance items', result.stderr)

    def test_stop_checks_run_from_the_main_checkout_for_a_worktree_controller(self):
        worktree = self.work_with_linked_worktree()
        self.activate()
        record = json.loads(self.record.read_text())
        self.record.write_text(json.dumps(dict(record, workspace=str(worktree))))
        self.assert_stop_block(self.stop_hook('Question\nDECIDE: check-pending'),
                               '沒有寫出題號與版本')

    def test_another_repository_with_the_record_is_still_skipped(self):
        self.work_with_linked_worktree()
        self.activate()
        other = self.root / 'other'
        subprocess.run(['git', 'init', '-q', str(other)], check=True)
        copy = other / '.lat/sessions' / f'{SESSION}.json'
        copy.parent.mkdir(parents=True)
        copy.write_text(self.record.read_text())
        count = len(self.reports())
        self.assert_silent(self.stop_hook('Question\nDECIDE: check-pending', cwd=str(other)))
        self.assertEqual(len(self.reports()), count)

    # ---- start folder outside the controller workspace (#807) ----------------------------

    def start_folder(self, git=True):
        """Repo A, where the conversation started; the controller works in repo B (self.work)."""
        start = self.root / ('start' if git else 'plain')
        start.mkdir(exist_ok=True)
        if git:
            (start / '.git').mkdir(exist_ok=True)
        return start

    FIXTURES = Path(__file__).resolve().parent / 'fixtures'

    def lat_env(self, client):
        """A conversation started with the LAT skill, with the activation check switched on."""
        name = 'claude-lat-command.jsonl' if client == 'claude' else 'codex-lat-skill.jsonl'
        transcript = self.root / f'{client}-transcript.jsonl'
        transcript.write_text(self.FIXTURES.joinpath(name).read_text())
        return transcript, dict(HCOM_LAUNCHED_BY='', XDG_STATE_HOME=str(self.root / 'state'),
                                CLAUDE_CONFIG_DIR=str(self.root / 'claude-home'),
                                CODEX_HOME=str(self.root / 'codex-home'))

    def activate_client(self, client, workspace=None, cwd=None):
        workspace = workspace or self.work
        result = self.cli('activate', '--client', client, '--workspace', workspace,
                          '--progress', self.progress, '--decisions', self.decisions,
                          claude_session=SESSION if client == 'claude' else '', cwd=cwd)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.record_duty(client=client)
        self.seed_draft()
        return result

    def outside_stop(self, message, client, start, transcript, env, session=SESSION, **extra):
        payload = dict(hook_event_name='Stop', cwd=str(start), session_id=session,
                       stop_hook_active=False, last_assistant_message=message,
                       transcript_path=str(transcript))
        payload.update(extra)
        return self.cli('hook', '--client', client, payload=payload, session=OTHER,
                        extra_env=env)

    def assert_activation_block(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('LAT 啟用檢查未通過', json.loads(result.stdout)['reason'])

    def test_stop_from_another_start_folder_runs_the_decide_check_and_shows_questions(self):
        start = self.start_folder()
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.record.unlink(missing_ok=True)
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink(missing_ok=True)
                (self.root / 'plugin-config/bindings.json').unlink(missing_ok=True)
                transcript, env = self.lat_env(client)
                self.activate_client(client, cwd=start)
                result = self.outside_stop('Question\nDECIDE: check-pending', client, start,
                                           transcript, env)
                self.assertNotIn('LAT 啟用檢查未通過', result.stdout)
                self.assert_stop_block(result, '沒有寫出題號與版本')
                self.decisions.joinpath('LAT-A.md').write_text(
                    '- status: pending\n- advisor: needs-human\n')
                self.bind_stop_panel(client).write_text(self.QUESTION_A)
                self.assertEqual(self.shown(self.outside_stop(
                    '背景說明。\nDECIDE: LAT-A r1', client, start, transcript, env)), self.SHOWN_A)
                report = self.reports()[-1]
                self.assertEqual((report['tag'], report['workspace'], report['client']),
                                 ('DECIDE', str(self.work), client))

    def test_recovery_prompt_and_prompt_reminder_from_another_start_folder(self):
        start = self.start_folder()
        self.activate()
        for source in ('compact', 'resume'):
            with self.subTest(source=source):
                result = self.hook(source=source, cwd=str(start))
                self.assertEqual((result.returncode, result.stderr), (0, ''))
                context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
                self.assertIn(f'LAT recovery record: {self.record}', context)
        self.ask('LAT-A', '要合併嗎？')
        text = self.prompt_context(self.prompt_hook(cwd=str(start)))
        self.assertIn('LAT-A r1「要合併嗎？」', text)

    def test_close_check_runs_from_another_start_folder(self):
        start = self.start_folder()
        self.activate()
        result = self.close_hook('gh issue close 458', '- [ ] 還沒測\n', cwd=start)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('issue 458 still has unchecked acceptance items', result.stderr)

    def test_start_folder_outside_any_git_repository_finds_the_record(self):
        start = self.start_folder(git=False)
        self.activate()
        self.assert_stop_block(self.stop_hook('Question\nDECIDE: check-pending', cwd=str(start)),
                               '沒有寫出題號與版本')
        result = self.hook(source='resume', cwd=str(start))
        self.assertIn(f'LAT recovery record: {self.record}', result.stdout)
        self.ask('LAT-A', '要合併嗎？')
        self.assertIn('LAT-A r1', self.prompt_context(self.prompt_hook(cwd=str(start))))

    def test_activate_says_when_hooks_from_the_start_folder_use_the_index(self):
        start = self.start_folder()
        outside = self.activate_client('codex', cwd=start)
        self.assertIn('索引', outside.stdout)
        self.assertIn(str(start), outside.stdout)
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        inside = self.activate_client('codex')
        self.assertNotIn('索引', inside.stdout)
        self.assertNotIn('起始資料夾', inside.stdout)
        # A record of this session left in the start folder's workspace wins over the index.
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        old = start / '.lat/sessions' / f'{SESSION}.json'
        old.parent.mkdir(parents=True)
        old.write_text('{}')
        shadowed = self.activate_client('codex', cwd=start)
        self.assertIn(f'已有本 session 的另一份紀錄（{old}）', shadowed.stdout)

    def test_index_never_hands_a_session_another_sessions_record(self):
        start = self.start_folder()
        transcript, env = self.lat_env('codex')
        self.activate()
        index = self.root / 'reports' / f'{SESSION}.workspace.json'
        self.assertTrue(index.exists())
        entry = json.loads(index.read_text())
        decide = 'Question\nDECIDE: check-pending'
        # Another session that never activated: no index entry of its own, so the activation
        # check holds it as before, and SESSION's record is not used.
        self.assert_activation_block(self.outside_stop(decide, 'codex', start, transcript, env,
                                                       session=OTHER))
        # Its own index entry pointing at a workspace that holds only SESSION's record.
        other_index = index.with_name(f'{OTHER}.workspace.json')
        other_index.write_text(json.dumps(dict(entry, session_id=OTHER)))
        self.assert_activation_block(self.outside_stop(decide, 'codex', start, transcript, env,
                                                       session=OTHER))
        # A copy of SESSION's record under OTHER's name is not OTHER's record either.
        copy = self.record.with_name(f'{OTHER}.json')
        copy.write_text(self.record.read_text())
        self.assert_activation_block(self.outside_stop(decide, 'codex', start, transcript, env,
                                                       session=OTHER))
        self.assert_silent(self.hook(cwd=str(start), session_id=OTHER))
        copy.unlink()
        other_index.unlink()
        # SESSION's own entry that is broken, names another session or client, or points at a
        # workspace without the record: the same as no record.
        broken = (('not json', None), (json.dumps(dict(entry, session_id=OTHER)), None),
                  (json.dumps(dict(entry, client='claude')), None),
                  (json.dumps(dict(entry, workspace='relative/path')), None),
                  (json.dumps(dict(entry, workspace=str(start))), None),
                  (json.dumps([entry]), None), (None, None))
        for text, _ in broken:
            with self.subTest(entry=text):
                if text is None:
                    index.unlink()
                else:
                    index.write_text(text)
                self.assert_activation_block(self.outside_stop(decide, 'codex', start,
                                                               transcript, env))
                self.assert_silent(self.hook(cwd=str(start)))
                self.assert_silent(self.prompt_hook(cwd=str(start)))
                plain = self.start_folder(git=False)
                self.assert_silent(self.outside_stop(decide, 'codex', plain, transcript, env))
        # The client of the hook must match the record's too.
        index.write_text(json.dumps(entry))
        transcript, env = self.lat_env('claude')
        self.assert_activation_block(self.outside_stop(decide, 'claude', start, transcript, env))

    def test_deactivate_and_new_rounds_through_the_index(self):
        start = self.start_folder()
        transcript, env = self.lat_env('codex')
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        self.assert_silent(self.outside_stop('DONE: delivery', 'codex', start, transcript, env))
        self.assertEqual([(r['final'], r['round']) for r in self.reports()], [(True, 1)])
        # Once the round is ended the hook follows the ended record: no report, no activation check.
        self.assert_silent(self.outside_stop('DONE: later', 'codex', start, transcript, env))
        self.assert_silent(self.hook(cwd=str(start)))
        self.assertEqual(len(self.reports()), 1)
        # A new round in the same workspace.
        self.activate()
        self.declare_wait()
        self.assert_silent(self.outside_stop('NO REPLY: working', 'codex', start, transcript, env))
        self.assertEqual([(r['final'], r['round']) for r in self.reports()][-1], (False, 2))
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        # A new round in another workspace moves the index there.
        other = self.root / 'other-work'
        (other / '.git').mkdir(parents=True)
        (other / '.lat/tasks').mkdir(parents=True)
        self.addCleanup(self.stop_watchers_in, other)
        result = self.cli('activate', '--workspace', other, '--progress', self.progress,
                          '--decisions', self.decisions, '--tasks', other / '.lat/tasks',
                          cwd=start)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((self.root / 'reports' / f'{SESSION}.workspace.json')
                                    .read_text())['workspace'], str(other))
        result = self.hook(cwd=str(start))
        self.assertIn(str(other / '.lat/sessions' / f'{SESSION}.json'), result.stdout)
        self.assertEqual(self.cli('deactivate', '--workspace', other).returncode, 0)

    def stop_watchers_in(self, workspace):
        for path in (workspace / '.lat/watch').glob('*.pid'):
            try:
                os.killpg(int(path.read_text()), 15)
            except (FileNotFoundError, ProcessLookupError, ValueError):
                pass

    def test_a_sibling_submodule_sharing_the_lat_folder_is_still_skipped(self):
        # Sibling submodules keep their git dirs side by side, so their .lat folder is shared.
        modules = self.root / 'super/.git/modules'
        first, second = self.root / 'a', self.root / 'b'
        modules.mkdir(parents=True)
        for checkout in (first, second):
            subprocess.run(['git', 'init', '-q', '--separate-git-dir',
                            str(modules / checkout.name), str(checkout)], check=True)
        record = self.write_legacy_record(workspace=str(first), hcom_name='orch',
                                          tasks_path=str(self.tasks))
        shared = modules / '.lat/sessions' / f'{SESSION}.json'
        shared.parent.mkdir(parents=True)
        shared.write_text(json.dumps(record))
        self.assert_silent(self.stop_hook('Question\nDECIDE: check-pending', cwd=str(second)))
        self.assert_stop_block(self.stop_hook('Question\nDECIDE: check-pending', cwd=str(first)),
                               '沒有寫出題號與版本')

    def test_older_record_in_a_worktree_lat_recovers_self_stops_and_ends_in_place(self):
        main, worktree = self.linked_worktree()
        legacy = worktree / '.lat/sessions' / f'{SESSION}.json'
        legacy.parent.mkdir(parents=True)
        legacy.write_text(json.dumps(dict(
            client='codex', session_id=SESSION, role='orchestrator', workspace=str(worktree),
            status='active', skill_dir=str(SKILL), progress_path=str(self.progress),
            decisions_path=str(self.decisions), tasks_path=str(self.tasks), hcom_name='orch')))

        resumed = self.hook(source='resume', cwd=str(worktree))
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertIn(f'LAT recovery record: {legacy}', resumed.stdout)
        pid_path = worktree / '.lat/watch' / f'{SESSION}.pid'
        old_pid = int(pid_path.read_text())
        self.kill_group_later(old_pid)
        spec = importlib.util.spec_from_file_location('lat_watch', SKILL / 'scripts/lat-watch.py')
        watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watch)

        reason = 'orchestrator orch missing from HCOM for 60 minutes'
        self.assertEqual(watch.stop_self(worktree, 'orch', reason, 3600, pgid=old_pid), SESSION)
        os.killpg(old_pid, 15)
        self.wait_for(lambda: not self.process_exists(old_pid))
        self.assertFalse(pid_path.exists())
        self.assertEqual(json.loads(legacy.read_text())['watcher_stopped']['reason'], reason)
        self.assertIn(f'LAT watch stopped: {reason}',
                      (worktree / '.lat/watch' / f'{SESSION}.log').read_text())
        resumed = self.hook(source='resume', cwd=str(worktree))
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        pid = int(pid_path.read_text())
        self.kill_group_later(pid)
        self.assertTrue(self.process_exists(pid))
        result = self.cli('deactivate', '--workspace', worktree)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.wait_for(lambda: not self.process_exists(pid))
        self.assertEqual(json.loads(legacy.read_text())['status'], 'ended')
        self.assertFalse((main / '.lat/sessions').exists())

    def test_deactivate_records_end_time_and_a_new_round_starts_without_one(self):
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        ended = json.loads(self.record.read_text())
        self.assertEqual(datetime.fromisoformat(ended['ended_at_utc']).tzinfo, timezone.utc)
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        self.assertEqual(json.loads(self.record.read_text())['ended_at_utc'],
                         ended['ended_at_utc'])

        self.activate()
        current = json.loads(self.record.read_text())
        self.assertEqual(current['status'], 'active')
        self.assertNotIn('ended_at_utc', current)
        self.assertEqual(current['history'][0]['ended_at_utc'], ended['ended_at_utc'])

    def test_activate_and_deactivate_trigger_autoclean_and_never_fail_on_it(self):
        log = self.work / '.lat/cleanup.log'
        self.activate()
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        self.assertEqual([line.split('\t')[4] for line in log.read_text().splitlines()],
                         ['未開啟'] * 2)

        log.unlink()
        log.mkdir()
        started = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                           '--decisions', self.decisions)
        self.assertEqual(started.returncode, 0, started.stderr)
        self.assertIn('自動清理未啟動', started.stdout)
        ended = self.cli('deactivate', '--workspace', self.work)
        self.assertEqual(ended.returncode, 0, ended.stderr)
        self.assertIn('自動清理未啟動', ended.stdout)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'ended')

    def unattended_env(self, mode=None):
        """A temp global [unattended] setting; never the host's own config."""
        config = self.root / 'xdg'
        if mode:
            (config / 'lat').mkdir(parents=True, exist_ok=True)
            (config / 'lat/preauth.toml').write_text(f'[unattended]\nmode = "{mode}"\n')
        return dict(XDG_CONFIG_HOME=str(config), LAT_BOARD_STATE_DIR=str(self.root / 'board'))

    def unattended_status(self, session=SESSION):
        spec = importlib.util.spec_from_file_location(
            'lat_unattended_for_tests', SKILL / 'scripts/lat-unattended.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with patch.dict(os.environ, self.unattended_env()):
            return module.snapshot(self.work / '.lat', session)

    def open_grant(self, round_number=1, session=SESSION):
        path = self.work / '.lat/unattended' / f'{session}-r{round_number}.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        version = dict(version=1, goal='g', done=['d'], scope=dict(
            ticket_confirmation=True, assume_defaults=True, prototype_decide=True),
            stop=dict(quota=True, max_hours=12), source='board-form', evidence='e',
            started_at=datetime.now(timezone.utc).isoformat(), ended_at=None, end_reason=None)
        path.write_text(json.dumps(dict(versions=[version])))
        # A board-form grant also turns the controller layer unattended.
        record_path = self.work / '.lat/sessions' / f'{session}.json'
        record = json.loads(record_path.read_text())
        record['unattended'] = dict(record.get('unattended') or {}, mode='unattended')
        record_path.write_text(json.dumps(record))
        return path

    def activate_with(self, mode=None, session=SESSION):
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, session=session,
                          extra_env=self.unattended_env(mode))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.record_duty(session=session)
        self.seed_draft(session)
        return result

    def test_activate_marks_whether_the_round_runs_unattended(self):
        manual = self.activate_with()
        self.assertIn('本輪模式：人工確認（來自初始值）', manual.stdout)
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        pending = self.activate_with('unattended')
        self.assertIn('本輪模式：無人模式（來自全域），尚待目標', pending.stdout)
        self.assertIn('create --source settings-default', pending.stdout)
        self.assertEqual(self.unattended_status()['state'], 'pending-goal')

    def board_launch(self, mode, launch_id='L1', name='orch', minutes_ago=0):
        """The line the board's new-controller form logs once hcom names the controller (#656)."""
        path = self.root / 'board/sent-log.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        moment = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        with path.open('a') as stream:
            stream.write(json.dumps(dict(kind='launch-mode', id=f'm-{launch_id}', launchId=launch_id,
                                         hcomName=name, mode=mode, time=moment.isoformat())) + '\n')

    def test_activate_writes_the_mode_the_board_launch_chose_into_the_controller_layer(self):
        # Manual over unattended project and global defaults.
        (self.work / '.lat/preauth.toml').write_text('[unattended]\nmode = "unattended"\n')
        self.board_launch('manual', name='someone-else', launch_id='L0')
        self.board_launch('manual')
        manual = self.activate_with('unattended')
        self.assertIn('本輪模式：人工確認（來自主控）', manual.stdout)
        self.assertEqual(json.loads(self.record.read_text())['unattended'],
                         dict(mode='manual', source='board-launch:L1'))
        self.assertEqual(self.unattended_status()['state'], 'none')
        # A later round of the same session is not the launch's round.
        self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
        again = self.activate_with('unattended')
        self.assertIn('本輪模式：無人模式（來自專案）', again.stdout)
        self.assertNotIn('unattended', json.loads(self.record.read_text()))
        # Another session under the same name does not take the launch again.
        self.activate_with(session=OTHER)
        other = self.unattended_status(OTHER)
        self.assertEqual(other['settings']['mode']['layer'], 'project')

    def test_activate_of_a_controller_the_board_opened_unattended_waits_for_its_goal(self):
        self.board_launch('unattended', launch_id='L7')
        pending = self.activate_with('manual')
        self.assertIn('本輪模式：無人模式（來自主控），尚待目標', pending.stdout)
        self.assertIn('create --source settings-default --evidence board-launch:L7', pending.stdout)
        status = self.unattended_status()
        self.assertEqual((status['state'], status['settings']['mode']['layer']),
                         ('pending-goal', 'controller'))

    def test_activate_ignores_a_board_launch_older_than_an_hour(self):
        self.board_launch('unattended', minutes_ago=61)
        result = self.activate_with()
        self.assertIn('本輪模式：人工確認（來自初始值）', result.stdout)
        self.assertNotIn('unattended', json.loads(self.record.read_text()))

    def test_deactivate_ends_the_grant_with_the_way_the_round_ended(self):
        cases = (((), 'delivered'), (('--successor', 'next-orch'), 'handover'),
                 (('--force-unfinished', '--reason', 'stop here'), 'cancelled'))
        for extra, reason in cases:
            with self.subTest(reason):
                self.activate_with()
                round_number = len(json.loads(self.record.read_text()).get('history', [])) + 1
                grant = self.open_grant(round_number)
                result = self.cli('deactivate', '--workspace', self.work, *extra,
                                  extra_env=self.unattended_env())
                self.assertEqual(result.returncode, 0, result.stderr)
                version = json.loads(grant.read_text())['versions'][0]
                self.assertEqual(version['end_reason'], reason)
                self.assertIsNotNone(version['ended_at'])
                self.assertEqual(self.unattended_status()['state'], 'none')

    def test_a_new_round_or_successor_starts_without_the_old_grant(self):
        self.activate_with('unattended')
        self.open_grant()
        record = json.loads(self.record.read_text())
        record['unattended'] = dict(mode='unattended', prototype_decide=False)
        self.record.write_text(json.dumps(record))
        self.assertEqual(self.unattended_status()['state'], 'active')
        self.assertEqual(self.cli('deactivate', '--workspace', self.work, '--successor',
                                  'next-orch', extra_env=self.unattended_env()).returncode, 0)
        self.activate_with('unattended')
        status = self.unattended_status()
        self.assertEqual(status['round'], 2)
        self.assertEqual(status['state'], 'pending-goal')
        self.assertEqual(status['settings']['mode']['layer'], 'global')
        self.assertEqual(status['settings']['prototype_decide']['layer'], 'default')
        # The successor is another session: it has its own record and no grant.
        self.activate_with('manual', session=OTHER)
        other = self.unattended_status(OTHER)
        self.assertEqual((other['round'], other['state']), (1, 'none'))
        self.assertEqual(other['settings']['mode']['value'], 'manual')

    def test_hook_recovers_legacy_record_without_starting_watcher(self):
        self.write_legacy_record()
        expected_command = (
            f'uv run --no-project python {SCRIPT} activate --client codex '
            f'--workspace {self.work} --progress {self.progress} '
            f'--decisions {self.decisions} --tasks \'<task-card-directory>\' '
            '--hcom-name \'<controller-HCOM-name>\''
        )

        result = self.hook(source='resume')

        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertEqual(len(result.stdout.splitlines()), 1)
        recovered = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
        self.assertTrue(recovered.startswith(f'LAT recovery record: {self.record}\n'))
        self.assertEqual(recovered.count('\nLegacy session upgrade: '), 1)
        self.assertIn(expected_command, recovered)
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
        self.assertFalse(self.fake_uv_log.exists())

    def test_activate_upgrades_legacy_record_in_place_and_preserves_other_fields(self):
        legacy = self.write_legacy_record(legacy_note='keep me')

        result = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--tasks', self.tasks,
            '--hcom-name', 'upgraded-orch', watch_args=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        upgraded = json.loads(self.record.read_text())
        self.assertIn('SKILL.md', upgraded['rule_fingerprint'])
        self.assertEqual(upgraded, dict(
            legacy, tasks_path=str(self.tasks), hcom_name='upgraded-orch',
            rule_fingerprint=upgraded['rule_fingerprint'],
            ledger_path=str(self.work / f'.lat/ledgers/{SESSION}-r1.json'),
        ))
        pid = self.watcher_pid()

        retried = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--tasks', self.tasks,
            '--hcom-name', 'upgraded-orch', watch_args=False,
        )

        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertEqual(json.loads(self.record.read_text()), upgraded)
        self.assertEqual(self.watcher_pid(), pid)

    def test_deactivate_legacy_record_without_watcher(self):
        legacy = self.write_legacy_record(legacy_note='keep me')

        result = self.cli(
            'deactivate', '--workspace', self.work,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        ended = json.loads(self.record.read_text())
        self.assertEqual(ended, dict(legacy, status='ended', ended_at_utc=ended['ended_at_utc']))
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())

    def activate_bound(self):
        env = self.panel_env()
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        return env

    def binding(self, session=SESSION):
        path = self.root / 'plugin-config/bindings.json'
        return json.loads(path.read_text())['bindings'].get(session)

    def assert_only_pointer(self, result):
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertEqual(len(result.stdout.splitlines()), 1)
        context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
        self.assertTrue(context.startswith(f'LAT recovery record: {self.record}\n'))
        for text in ('herdr', 'binding', '綁定'):
            self.assertNotIn(text, context)

    def test_hook_rebinds_resumed_controller_to_its_new_tab_and_pane(self):
        env = self.activate_bound()
        before = self.binding()
        self.assertEqual((before['herdr_tab'], before['herdr_pane']),
                         ('herdr-tab', 'herdr-pane'))
        resumed = dict(env, HERDR_WORKSPACE_ID='moved-workspace', HERDR_TAB_ID='new-tab',
                       HERDR_PANE_ID='new-pane')

        for source in ('resume', 'compact'):
            result = self.hook(extra_env=resumed, source=source)
            self.assert_only_pointer(result)
            self.assertEqual(self.binding(), dict(
                before, herdr_workspace='moved-workspace', herdr_tab='new-tab',
                herdr_pane='new-pane',
            ))

    def test_hook_keeps_binding_when_any_herdr_id_is_missing(self):
        env = self.activate_bound()
        before = self.binding()
        resumed = dict(env, HERDR_WORKSPACE_ID='moved-workspace', HERDR_TAB_ID='new-tab',
                       HERDR_PANE_ID='new-pane')
        for missing in ('HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID'):
            with self.subTest(missing=missing):
                partial = {key: value for key, value in resumed.items() if key != missing}
                self.assert_only_pointer(self.hook(extra_env=partial, source='resume'))
                self.assertEqual(self.binding(), before)

    def test_hook_rebind_failure_or_disabled_panel_stays_silent_and_unchanged(self):
        env = self.activate_bound()
        before = self.binding()
        resumed = dict(env, HERDR_TAB_ID='new-tab', HERDR_PANE_ID='new-pane')
        for name, herdr_body in (
            ('server unavailable', '#!/bin/sh\necho "server unavailable" >&2\nexit 7\n'),
            ('disabled', '#!/bin/sh\nprintf \'%s\\n\' \'{"result":{"plugins":'
                         '[{"plugin_id":"lat.panel","enabled":false}]}}\'\n'),
        ):
            with self.subTest(name):
                self.panel_env(herdr_body)
                self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
                self.assertEqual(self.binding(), before)

        (self.root / 'plugin-config/bindings.json').write_text('{broken')
        self.panel_env()
        self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
        self.assertEqual((self.root / 'plugin-config/bindings.json').read_text(), '{broken')

    def tab_env(self, label='1', fail_rename=False, fail_get=False):
        """Fake herdr: panel enabled, `tab get` reports label, calls logged."""
        log = self.root / 'herdr.log'
        env = self.panel_env(
            '#!/bin/sh\n'
            f'printf \'%s\\n\' "$*" >> {log}\n'
            'case "$*" in\n'
            '"plugin list --plugin lat.panel --json") printf \'%s\\n\' '
            '\'{"result":{"plugins":[{"plugin_id":"lat.panel","enabled":true}]}}\' ;;\n'
            f'"tab get "*) printf \'%s\\n\' \'{{"result":{{"tab":{{"label":"{label}"}}}}}}\'; '
            f'exit {7 if fail_get else 0} ;;\n'
            f'"tab rename "*) exit {7 if fail_rename else 0} ;;\n'
            '*) exit 91 ;;\n'
            'esac\n'
        )
        return env, log

    def tab_calls(self, log):
        return [line for line in log.read_text().splitlines() if line.startswith('tab ')]

    def test_activate_renames_its_herdr_tab_once(self):
        env, log = self.tab_env()
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.tab_calls(log),
                         ['tab get herdr-tab', 'tab rename herdr-tab lat-orch'])

        log.unlink()
        env, log = self.tab_env(label='lat-orch')
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.tab_calls(log), ['tab get herdr-tab'])

    def test_tagged_controller_uses_short_tab_label_on_activate_and_resume(self):
        env, log = self.tab_env()
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, '--hcom-name', 'team-task-orch',
                          extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.tab_calls(log),
                         ['tab get herdr-tab', 'tab rename herdr-tab lat-orch'])

        for label, expected in (
            ('1', ['tab get new-tab', 'tab rename new-tab lat-orch']),
            ('lat-orch', ['tab get new-tab']),
        ):
            with self.subTest(label=label):
                env, log = self.tab_env(label=label)
                log.unlink()
                resumed = dict(env, HERDR_TAB_ID='new-tab', HERDR_PANE_ID='new-pane')
                self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
                self.assertEqual(self.tab_calls(log), expected)

    def test_hook_renames_resumed_tab_and_ignores_rename_failure(self):
        self.activate_bound()
        for fail in (False, True):
            with self.subTest(fail_rename=fail):
                env, log = self.tab_env(fail_rename=fail)
                log.unlink(missing_ok=True)
                resumed = dict(env, HERDR_TAB_ID='new-tab', HERDR_PANE_ID='new-pane')
                self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
                self.assertEqual(self.tab_calls(log),
                                 ['tab get new-tab', 'tab rename new-tab lat-orch'])

    def test_tagged_controller_activation_ignores_tab_errors(self):
        for fail_get in (True, False):
            with self.subTest(fail_get=fail_get):
                env, log = self.tab_env(fail_get=fail_get, fail_rename=True)
                log.unlink(missing_ok=True)
                result = self.cli('activate', '--workspace', self.work,
                                  '--progress', self.progress, '--decisions', self.decisions,
                                  '--hcom-name', 'team-task-orch', extra_env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
                expected = ['tab get herdr-tab']
                if not fail_get:
                    expected.append('tab rename herdr-tab lat-orch')
                self.assertEqual(self.tab_calls(log), expected)

    def test_hook_does_not_rename_tab_of_deactivated_session(self):
        env = self.activate_bound()
        stopped = self.cli('deactivate', '--workspace', self.work,
                           extra_env=env)
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        env, log = self.tab_env()
        self.assert_silent(self.hook(extra_env=dict(env, HERDR_TAB_ID='new-tab'),
                                     source='resume'))
        self.assertFalse(log.exists() and self.tab_calls(log))

    def test_hook_does_not_bind_a_deactivated_or_foreign_session(self):
        env = self.activate_bound()
        resumed = dict(env, HERDR_TAB_ID='new-tab', HERDR_PANE_ID='new-pane')
        before = self.binding()
        self.assert_silent(self.hook(extra_env=resumed, source='resume', session_id=OTHER))
        self.assertEqual(self.binding(), before)
        self.assertIsNone(self.binding(OTHER))

        stopped = self.cli('deactivate', '--workspace', self.work,
                           extra_env=env)
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        self.assert_silent(self.hook(extra_env=resumed, source='resume'))
        self.assertIsNone(self.binding())

    def test_deactivate_serializes_status_change_against_waiting_hook(self):
        self.activate()
        spec = importlib.util.spec_from_file_location('lat_session_race', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        real_stop = helper._stop_watcher_locked
        watcher_stopped = threading.Event()
        allow_status_write = threading.Event()
        errors = []

        def paused_stop(record):
            real_stop(record)
            watcher_stopped.set()
            if not allow_status_write.wait(3):
                raise AssertionError('test did not release deactivate')

        def deactivate():
            try:
                args = argparse.Namespace(
                    workspace=self.work, client='codex', session_id=SESSION,
                    successor=None, force_unfinished=False, skip_retro=False, reason=None,
                )
                with patch('builtins.print'):
                    helper.deactivate(args)
            except BaseException as error:
                errors.append(error)

        with patch.object(helper, '_stop_watcher_locked', side_effect=paused_stop), \
                patch.object(helper, 'panel_module', return_value=SimpleNamespace(
                    unbind_controller=lambda session_id: 0,
                    resolve_session_binding=lambda session_id: {'herdr_pane': 'pane'},
                    clear_status_display=lambda binding: (True, ''),
                    new_questions_path=lambda workspace, name: self.work / f'.lat/questions/{name}.md',
                    remove_empty_questions=lambda path, decisions: False,
                )):
            deactivate_thread = threading.Thread(target=deactivate)
            deactivate_thread.start()
            self.assertTrue(watcher_stopped.wait(3))
            payload = dict(hook_event_name='SessionStart', source='compact',
                           cwd=str(self.work), session_id=SESSION)
            hook_process = subprocess.Popen(
                [sys.executable, str(SCRIPT), 'hook'], cwd=self.work,
                env=self.cli_environment(session=OTHER), stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            self.addCleanup(self.terminate_process, hook_process)
            hook_process.stdin.write(json.dumps(payload))
            hook_process.stdin.close()
            hook_process.stdin = None
            self.wait_for(lambda: self.process_waits_for_lock(hook_process.pid))
            allow_status_write.set()
            deactivate_thread.join(3)
            hook_stdout, hook_stderr = hook_process.communicate(timeout=3)

        self.assertFalse(deactivate_thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(json.loads(self.record.read_text())['status'], 'ended')
        self.assertEqual((hook_process.returncode, hook_stdout, hook_stderr), (0, '', ''))
        self.assertFalse((self.work / '.lat/watch' / f'{SESSION}.pid').exists())

    def test_concurrent_sessions_stop_only_their_own_watchers(self):
        self.activate()
        second = self.cli(
            'activate', '--workspace', self.work, '--progress', self.progress,
            '--decisions', self.decisions, '--hcom-name', 'orch-two', '--tasks', self.tasks,
            session=OTHER,
        )
        self.assertEqual(second.returncode, 0, second.stderr)
        first_pid = self.watcher_pid(SESSION)
        second_pid = self.watcher_pid(OTHER)
        self.assertNotEqual(first_pid, second_pid)

        stopped = self.cli(
            'deactivate', '--workspace', self.work,
            '--session-id', SESSION, session=OTHER,
        )
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        self.wait_for(lambda: not self.process_exists(first_pid))
        self.assertTrue(self.process_exists(second_pid))
        self.assertTrue((self.work / '.lat/watch' / f'{OTHER}.pid').exists())

    def test_activate_then_compact_and_resume_from_subdirectory(self):
        self.activate()
        record = json.loads(self.record.read_text())
        self.assertEqual(record, dict(client='codex', session_id=SESSION,
                         role='orchestrator', workspace=str(self.work), status='active',
                         skill_dir=str(SKILL), progress_path=str(self.progress),
                         decisions_path=str(self.decisions), tasks_path=str(self.tasks),
                         hcom_name='orch', rule_fingerprint=record['rule_fingerprint'],
                         started_at_utc=record['started_at_utc'],
                         ledger_path=str(self.work / f'.lat/ledgers/{SESSION}-r1.json')))
        sub = self.work / 'src'
        sub.mkdir()
        for source in ('compact', 'resume', 'compact'):
            result = self.hook(source=source, cwd=str(sub))
            self.assertEqual(result.returncode, 0, result.stderr)
            context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
            self.assertIn(str(self.record), context)
            for text in ('SKILL.md', 'references/agents.md', 'references/task-cards.md',
                         'progress_path', 'decisions_path', 'tracker'):
                self.assertIn(text, context)

    def assert_silent(self, result):
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_unrelated_sessions_events_and_worktrees_are_silent(self):
        self.activate()
        for changes in ({'session_id': OTHER}, {'source': 'startup'}, {'source': 'clear'},
                        {'source': 'fork'}, {'hook_event_name': 'SubagentStart'},
                        {'hook_event_name': 'SubagentStop'}, {'cwd': '/does-not-exist'}):
            with self.subTest(changes=changes):
                self.assert_silent(self.hook(**changes))
        nested = self.work / '.worktrees/other'
        nested.mkdir(parents=True)
        (nested / '.git').write_text('gitdir: ignored-by-helper')
        self.assert_silent(self.hook(cwd=str(nested)))
        sibling = self.root / 'other'
        sibling.mkdir()
        (sibling / '.git').mkdir()
        # #807: another repository holding no record reaches this one through the session's
        # index entry; without the entry it is silent as before.
        self.assertIn(f'LAT recovery record: {self.record}', self.hook(cwd=str(sibling)).stdout)
        (self.root / 'reports' / f'{SESSION}.workspace.json').unlink()
        self.assert_silent(self.hook(cwd=str(sibling)))

    def test_record_identity_rejections_precede_dependency_errors(self):
        self.activate()
        original = json.loads(self.record.read_text())
        for field, value in (('client', 'claude'), ('session_id', OTHER),
                             ('role', 'executor'), ('workspace', str(self.root)),
                             ('status', 'ended'), ('status', 'completed'),
                             ('status', 'cancelled'),
                             ('status', 'cleared')):
            record = dict(original, progress_path='/missing')
            record[field] = value
            self.record.write_text(json.dumps(record))
            with self.subTest(field=field, value=value):
                self.assert_silent(self.hook())

    def test_missing_marker_silent_but_broken_matching_record_reports_error(self):
        self.assert_silent(self.hook())
        self.activate()
        original = self.record.read_text()
        for broken in ('{broken', '[]', '{}'):
            self.record.write_text(broken)
            result = self.hook()
            self.assertEqual(result.returncode, 0)
            self.assertIn('LAT recovery error', result.stdout)
            self.assert_silent(self.hook(session_id=OTHER))
        self.record.write_text(original)
        self.progress.unlink()
        self.assertIn('LAT recovery error', self.hook().stdout)

    def test_concurrent_controllers_get_only_their_own_record(self):
        self.activate()
        self.activate(session=OTHER)
        for sid, other in ((SESSION, OTHER), (OTHER, SESSION)):
            text = self.hook(session_id=sid).stdout
            self.assertIn(sid, text)
            self.assertNotIn(other, text)

    def test_deactivate_preserves_record_and_stops_recovery(self):
        self.set_hcom_agents(*HCOM_TEST_NAMES, 'nova')
        for extra, successor in (((), None), (('--successor', 'nova'), 'nova'),
                                 (('--status', 'completed'), None),
                                 (('--status', 'cancelled'), None)):
            with self.subTest(extra=extra):
                if self.record.exists():
                    self.record.unlink()
                self.activate()
                result = self.cli('deactivate', '--workspace', self.work, *extra,
                                  '--session-id', SESSION, session=OTHER)
                self.assertEqual(result.returncode, 0, result.stderr)
                record = json.loads(self.record.read_text())
                self.assertEqual(record['status'], 'ended')
                self.assertEqual(record.get('successor'), successor)
                self.assert_silent(self.hook())
                self.assert_silent(self.hook(source='resume'))

    def test_deactivate_rejects_invalid_successor_without_changes(self):
        self.activate()
        original = self.record.read_bytes()
        pid = self.watcher_pid()
        result = self.cli('deactivate', '--workspace', self.work, '--successor', 'bad name')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Invalid successor', result.stderr)
        self.assertEqual(self.record.read_bytes(), original)
        self.assertEqual(self.watcher_pid(), pid)

    def test_deactivate_writes_the_successor_full_name_or_refuses_without_changes(self):
        self.set_hcom_agents(*HCOM_TEST_NAMES, 'lat-nova', 'a-vega', 'b-vega')
        self.activate()
        original = self.record.read_bytes()
        for successor, env, problem in (
                ('ghost', None, '--successor: Unknown HCOM agent: ghost; HCOM lists: a-vega,'),
                ('vega', None, '--successor: Ambiguous HCOM agent vega: a-vega, b-vega'),
                ('nova', dict(FAKE_HCOM_LIST=str(self.root / 'absent.json')),
                 '--successor: HCOM agent list unreadable')):
            with self.subTest(successor=successor):
                result = self.cli('deactivate', '--workspace', self.work, '--successor',
                                  successor, extra_env=env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(problem, result.stderr)
                self.assertEqual(self.record.read_bytes(), original)
        result = self.cli('deactivate', '--workspace', self.work, '--successor', 'nova')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.record.read_text())['successor'], 'lat-nova')

    def test_older_finished_statuses_still_start_a_new_round(self):
        for status in ('completed', 'cancelled'):
            with self.subTest(status=status):
                if self.record.exists():
                    self.record.unlink()
                self.activate()
                self.assertEqual(self.cli('deactivate', '--workspace', self.work).returncode, 0)
                previous = dict(json.loads(self.record.read_text()), status=status)
                self.record.write_text(json.dumps(previous))
                self.assert_silent(self.hook())
                self.activate()
                current = json.loads(self.record.read_text())
                self.assertEqual(current['status'], 'active')
                self.assertEqual(current['history'][-1]['status'], status)

    def test_activation_requires_environment_id_and_does_not_reset_active_record(self):
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions, session='')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.record.exists())
        self.activate()
        record = json.loads(self.record.read_text())
        record['progress_path'] = str(self.work / 'other-progress.md')
        self.record.write_text(json.dumps(record))
        before = self.record.read_bytes()
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(before, self.record.read_bytes())

    def test_install_preview_merge_idempotence_backup_and_uninstall(self):
        home = self.root / 'codex home'
        home.mkdir()
        hooks = home / 'hooks.json'
        original = {'unknown': {'keep': [1, 2]}, 'hooks': {
            'SessionStart': [{'matcher': '*', 'unknown': True, 'hooks': [
                {'type': 'command', 'command': 'hcom hook codex session-start'},
                {'type': 'command', 'command': 'third-party --go', 'extra': 5}]}],
            'Stop': [{'hooks': [{'type': 'command', 'command': 'hcom hook codex stop'}]}]}}
        hooks.write_text(json.dumps(original))
        before = hooks.read_bytes()
        preview = self.cli('install', '--codex-home', home, '--preview')
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertIn('lat-codex-recovery', preview.stdout)
        self.assertEqual(hooks.read_bytes(), before)
        self.assertEqual(list(home.iterdir()), [hooks])
        installed = self.cli('install', '--codex-home', home)
        self.assertEqual(installed.returncode, 0, installed.stderr)
        merged = json.loads(hooks.read_text())
        self.assertEqual(merged['unknown'], original['unknown'])
        self.assertEqual(merged['hooks']['Stop'][0], original['hooks']['Stop'][0])
        self.assertEqual(len(merged['hooks']['Stop']), 2)
        self.assertNotIn('matcher', merged['hooks']['Stop'][1])
        self.assertEqual(merged['hooks']['SessionStart'][0], original['hooks']['SessionStart'][0])
        self.assertEqual(len(merged['hooks']['SessionStart']), 2)
        backups = list(home.glob('hooks.json.lat-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), before)
        first = hooks.read_bytes()
        self.assertEqual(self.cli('install', '--codex-home', home).returncode, 0)
        self.assertEqual(first, hooks.read_bytes())
        self.assertEqual(list(home.glob('hooks.json.lat-backup-*')), backups)
        self.assertEqual(self.cli('uninstall', '--codex-home', home, '--preview').returncode, 0)
        self.assertEqual(first, hooks.read_bytes())
        self.assertEqual(self.cli('uninstall', '--codex-home', home).returncode, 0)
        self.assertEqual(json.loads(hooks.read_text()), original)

    def test_invalid_hooks_config_is_not_overwritten(self):
        home = self.root / 'config'
        home.mkdir()
        hooks = home / 'hooks.json'
        for value in ('{broken', '[]', '{"hooks": []}', '{"hooks":{"SessionStart":{}}}'):
            hooks.write_text(value)
            result = self.cli('install', '--codex-home', home)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(hooks.read_text(), value)
            self.assertEqual(list(home.iterdir()), [hooks])

    def test_non_git_activation_rejected_and_hook_silent(self):
        result = self.cli('activate', '--workspace', self.root, '--progress', self.progress,
                          '--decisions', self.decisions)
        self.assertNotEqual(result.returncode, 0)
        self.assert_silent(self.hook(cwd=str(self.root)))

    def test_unknown_fields_and_added_handlers_in_lat_group_survive(self):
        home = self.root / 'config'
        self.assertEqual(self.cli('install', '--codex-home', home).returncode, 0)
        path = home / 'hooks.json'
        config = json.loads(path.read_text())
        group = config['hooks']['SessionStart'][0]
        group['future'] = {'keep': 1}
        group['hooks'][0]['timeout'] = 12
        extra = {'type': 'command', 'command': 'echo third-party'}
        group['hooks'].append(extra)
        path.write_text(json.dumps(config))
        self.assertEqual(self.cli('install', '--codex-home', home).returncode, 0)
        group = json.loads(path.read_text())['hooks']['SessionStart'][0]
        self.assertEqual(group['future'], {'keep': 1})
        self.assertEqual(group['hooks'][0]['timeout'], 12)
        self.assertEqual(group['hooks'][1], extra)
        self.assertEqual(self.cli('uninstall', '--codex-home', home).returncode, 0)
        group = json.loads(path.read_text())['hooks']['SessionStart'][0]
        self.assertEqual(group['hooks'], [extra])
        self.assertEqual(group['future'], {'keep': 1})

    def test_hook_handles_malformed_payload_without_output(self):
        for payload in ([], {}, {'hook_event_name': 'SessionStart', 'source': 'compact',
                               'session_id': '../escape', 'cwd': str(self.work)}):
            self.assert_silent(self.cli('hook', payload=payload))
        self.assert_silent(self.cli('hook'))

    def test_concurrent_config_edit_is_detected_and_preserved(self):
        # Simulate another writer at the filesystem boundary before replacement.
        spec = importlib.util.spec_from_file_location('lat_session', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        home = self.root / 'config'
        home.mkdir()
        path = home / 'hooks.json'
        path.write_text('{}')
        real_read = helper.current_bytes
        calls = 0
        def competing_read(target):
            nonlocal calls
            calls += 1
            if calls == 2:
                path.write_text('{"external": true}')
            return real_read(target)
        args = argparse.Namespace(codex_home=home, action='install', preview=False,
                                  client='codex')
        with patch.object(helper, 'current_bytes', side_effect=competing_read):
            with self.assertRaisesRegex(ValueError, 'Concurrent'):
                helper.configure(args)
        self.assertEqual(json.loads(path.read_text()), {'external': True})
        self.assertEqual(list(home.iterdir()), [path])


    def test_claude_controller_record_and_hook_are_client_scoped(self):
        result = self.cli(
            'activate', '--client', 'claude', '--workspace', self.work,
            '--progress', self.progress, '--decisions', self.decisions,
            session='', claude_session=SESSION,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.record.read_text())['client'], 'claude')
        payload = dict(hook_event_name='SessionStart', source='compact',
                       cwd=str(self.work), session_id=SESSION)
        for source in ('compact', 'resume'):
            result = self.cli('hook', '--client', 'claude', payload=dict(payload, source=source))
            self.assertIn(str(self.record), result.stdout)
        for changes in ({'source': 'startup'}, {'source': 'clear'}, {'source': 'fork'}):
            self.assert_silent(self.cli('hook', '--client', 'claude',
                                        payload=dict(payload, **changes)))
        # A Codex hook never answers a Claude record.
        self.assert_silent(self.cli('hook', payload=payload))
        result = self.cli('deactivate', '--client', 'claude', '--workspace', self.work, '--session-id', SESSION, session=OTHER)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_silent(self.cli('hook', '--client', 'claude', payload=payload))

    def test_recovery_inlines_dispatch_references_for_claude_only(self):
        references = [SKILL / 'references/agents.md', SKILL / 'references/task-cards.md']
        result = self.cli(
            'activate', '--client', 'claude', '--workspace', self.work,
            '--progress', self.progress, '--decisions', self.decisions,
            session='', claude_session=SESSION,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.cli('hook', '--client', 'claude', payload=dict(
            hook_event_name='SessionStart', source='compact', cwd=str(self.work),
            session_id=SESSION))
        context = json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
        for reference in references:
            self.assertIn(f'===== {reference} =====\n{reference.read_text()}', context)
        # Claude Code moves context over 10,000 characters to a file and shows a 2,000-character
        # preview; reserve 1,000 characters for paths and the legacy-upgrade suffix.
        # Charge a fixed path budget, not this checkout's absolute path lengths. Only
        # strip the generated path fields: reference prose must still count in full.
        # The work ledger section is cut to the hook limit on its own; see its tests.
        self.assertLess(len(context), 10_000)
        sized = context.split('\n\nWork ledger (', 1)[0].replace(
            f'LAT recovery record: {self.record}\n', 'LAT recovery record: \n', 1)
        for reference in references:
            sized = sized.replace(f'===== {reference} =====\n', '===== =====\n', 1)
        self.assertLess(len(sized), 9_000)
        self.cli('deactivate', '--client', 'claude', '--workspace', self.work,
                 '--session-id', SESSION, session=OTHER)
        self.record.unlink()
        self.activate()
        context = json.loads(self.hook().stdout)['hookSpecificOutput']['additionalContext']
        self.assertIn('skill_dir/references/agents.md', context)
        self.assertNotIn('=====', context)

    def test_claude_activation_requires_claude_session_id(self):
        result = self.cli('activate', '--client', 'claude', '--workspace', self.work,
                          '--progress', self.progress, '--decisions', self.decisions)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.record.exists())

    def test_claude_settings_install_merge_idempotence_and_uninstall(self):
        settings = self.root / 'claude' / 'settings.json'
        settings.parent.mkdir()
        hcom = {'hooks': [{'type': 'command', 'command': 'hcom sessionstart'}]}
        original = {'permissions': {'allow': ['Bash(ls:*)']}, 'hooks': {
            'SessionStart': [hcom], 'Stop': [{'hooks': [{'type': 'command', 'command': 's'}]}]}}
        settings.write_text(json.dumps(original))
        before = settings.read_bytes()
        flags = ('--client', 'claude', '--claude-settings', settings)
        preview = self.cli('install', *flags, '--preview')
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertIn('--client claude', preview.stdout)
        self.assertEqual(settings.read_bytes(), before)
        self.assertEqual(self.cli('install', *flags).returncode, 0)
        merged = json.loads(settings.read_text())
        self.assertEqual(merged['permissions'], original['permissions'])
        self.assertEqual(merged['hooks']['Stop'][0], original['hooks']['Stop'][0])
        self.assertEqual(len(merged['hooks']['Stop']), 2)
        self.assertNotIn('matcher', merged['hooks']['Stop'][1])
        groups = merged['hooks']['SessionStart']
        self.assertEqual(groups[0], hcom)
        self.assertEqual(groups[1]['matcher'], '^(compact|resume)$')
        self.assertNotIn('name', groups[1])
        self.assertTrue(groups[1]['hooks'][0]['command'].endswith('hook --client claude'))
        self.assertEqual(len(list(settings.parent.glob('settings.json.lat-backup-*'))), 1)
        first = settings.read_bytes()
        self.assertEqual(self.cli('install', *flags).returncode, 0)
        self.assertEqual(settings.read_bytes(), first)
        self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
        self.assertEqual(json.loads(settings.read_text()), original)

    def test_claude_install_refuses_shared_group_without_changes(self):
        settings = self.root / 'settings.json'
        flags = ('--client', 'claude', '--claude-settings', settings)
        self.assertEqual(self.cli('install', *flags).returncode, 0)
        config = json.loads(settings.read_text())
        group = config['hooks']['SessionStart'][0]
        group['matcher'] = '^(startup|compact|resume)$'
        group['hooks'].append({'type': 'command', 'command': 'echo third-party'})
        settings.write_text(json.dumps(config))
        before = settings.read_bytes()
        result = self.cli('install', *flags)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('shares a SessionStart group', result.stderr)
        self.assertEqual(settings.read_bytes(), before)


    def test_stop_install_preview_no_file_and_uninstall_noop_for_both_clients(self):
        for client in ('claude', 'codex'):
            path = self.root / client / ('settings.json' if client == 'claude' else 'hooks.json')
            flags = ('--client', client, '--claude-settings', path) if client == 'claude' else (
                '--codex-home', path.parent)
            result = self.cli('install', *flags, '--preview')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('Stop', result.stdout)
            self.assertFalse(path.parent.exists())
            path.parent.mkdir()
            path.write_text('{"keep": true}')
            original = path.read_bytes()
            self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
            self.assertEqual(path.read_bytes(), original)
            result = self.cli('install', *flags)
            self.assertEqual(result.returncode, 0, result.stderr)
            if client == 'codex':
                self.assertIn('/hooks', result.stdout)
            self.assertEqual(len(list(path.parent.glob('*.lat-backup-*'))), 1)
            for event in ('SessionStart', 'Stop'):
                group = json.loads(path.read_text())['hooks'][event][0]
                self.assertEqual(len(group['hooks']), 1)
            self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
            removed = path.read_bytes()
            backups = list(path.parent.glob('*.lat-backup-*'))
            self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
            self.assertEqual(path.read_bytes(), removed)
            self.assertEqual(list(path.parent.glob('*.lat-backup-*')), backups)

    def test_stop_group_preserves_other_handlers_on_uninstall_for_both_clients(self):
        for client in ('codex', 'claude'):
            path = self.root / client / ('hooks.json' if client == 'codex' else 'settings.json')
            flags = ('--client', client, '--claude-settings', path) if client == 'claude' else (
                '--codex-home', path.parent)
            self.assertEqual(self.cli('install', *flags).returncode, 0)
            config = json.loads(path.read_text())
            group = config['hooks']['Stop'][0]
            group['future'] = 42
            group['hooks'][0]['timeout'] = 20
            extra = {'type': 'command', 'command': 'echo third-party'}
            group['hooks'].append(extra)
            path.write_text(json.dumps(config))
            before = path.read_bytes()
            installed = self.cli('install', *flags)
            if client == 'claude':
                self.assertNotEqual(installed.returncode, 0)
                self.assertIn('shares a Stop group', installed.stderr)
                self.assertEqual(path.read_bytes(), before)
            else:
                self.assertEqual(installed.returncode, 0, installed.stderr)
                updated = json.loads(path.read_text())['hooks']['Stop'][0]
                self.assertEqual(updated['future'], 42)
                self.assertEqual(updated['hooks'][0]['timeout'], 20)
                self.assertEqual(updated['hooks'][1], extra)
            self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
            updated = json.loads(path.read_text())['hooks']['Stop'][0]
            self.assertEqual(updated['hooks'], [extra])
            self.assertEqual(updated['future'], 42)

    def test_paired_install_aborts_on_invalid_stop_groups_without_writes(self):
        for client in ('claude', 'codex'):
            path = self.root / client / ('settings.json' if client == 'claude' else 'hooks.json')
            path.parent.mkdir()
            path.write_text('{"hooks": {"SessionStart": [], "Stop": {}}}')
            flags = ('--client', client, '--claude-settings', path) if client == 'claude' else (
                '--codex-home', path.parent)
            original = path.read_bytes()
            result = self.cli('install', *flags)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(path.read_bytes(), original)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_claude_paired_install_concurrent_edit_aborts_without_backup(self):
        spec = importlib.util.spec_from_file_location('lat_session', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        path = self.root / 'settings.json'
        path.write_text('{}')
        real_read = helper.current_bytes
        calls = 0
        def competing_read(target):
            nonlocal calls
            calls += 1
            if calls == 2:
                path.write_text('{"external": true}')
            return real_read(target)
        args = argparse.Namespace(claude_settings=path, action='install', preview=False,
                                  client='claude')
        with patch.object(helper, 'current_bytes', side_effect=competing_read):
            with self.assertRaisesRegex(ValueError, 'Concurrent'):
                helper.configure(args)
        self.assertEqual(json.loads(path.read_text()), {'external': True})
        self.assertFalse(list(self.root.glob('settings.json.lat-backup-*')))

    def test_install_migrates_pre_rename_codex_command(self):
        home = self.root / 'config'
        home.mkdir()
        path = home / 'hooks.json'
        old = 'uv run --no-project python /old/lat/scripts/codex-lat-session.py hook'
        path.write_text(json.dumps({'hooks': {'SessionStart': [
            {'name': 'lat-codex-recovery', 'matcher': '^(compact|resume)$',
             'hooks': [{'type': 'command', 'command': old}]}]}}))
        self.assertEqual(self.cli('install', '--codex-home', home).returncode, 0)
        groups = json.loads(path.read_text())['hooks']['SessionStart']
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]['hooks'], [{'type': 'command', 'command':
                         f'uv run --no-project python {SCRIPT} hook'}])

    def test_stop_ticket_confirmation_without_consensus_for_both_clients(self):
        for client in ('codex', 'claude'):
            self.write_legacy_record(client=client)
            questions = self.bind_stop_panel(client)
            questions.write_text('## Question\nLAT-A · r1 · 待答\n')
            binding_path = self.root / 'plugin-config/bindings.json'
            original = binding_path.read_text()
            for bound in (False, True):
                with self.subTest(client=client, bound=bound):
                    binding_path.write_text(original if bound else '{"version": 2, "bindings": {}}')
                    path = self.decisions / 'LAT-A.md'
                    path.write_text('- status: pending\n- advisor: exempt ticket-confirmation\n')
                    self.assert_stop_pass(self.stop_hook(client=client),
                                          *['LAT-A r1 - Question'][:bound])
                    path.write_text('- status: pending\n- advisor: exempt ticket-confirmatio\n')
                    self.assert_stop_block(self.stop_hook(client=client), '不在清單內')
                    path.write_text('- status: pending\n- advisor: exempt ticket-confirmation\n')
                    self.assert_stop_pass(self.stop_hook(client=client, stop_hook_active=True),
                                          *['LAT-A r1 - Question'][:bound])
            binding_path.write_text(original)

    def activate_as(self, client):
        self.activate()
        record = json.loads(self.record.read_text())
        record['client'] = client
        self.record.write_text(json.dumps(record))

    def test_stop_repeated_question_tag_blocks_once_and_new_or_revised_pass(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.activate_as(client)
                for name, kind in (('LAT-A', ''), ('LAT-B', ''), ('LAT-H', '- kind: help\n- tried: 看過畫面\n')):
                    self.decisions.joinpath(f'{name}.md').write_text(
                        f'- status: pending\n- advisor: needs-human\n{kind}')
                self.assert_silent(self.stop_hook('❓ **LAT-A r1** 標題\nDECIDE: LAT-A r1 請選', client))
                for repeat in ('DECIDE: LAT-A r1 還在等', '❓ **LAT-A r1** 標題\nDECIDE: 請選'):
                    result = self.stop_hook(repeat, client)
                    output = json.loads(result.stdout)
                    self.assertEqual(output['decision'], 'block')
                    for detail in ('LAT-A r1', '已在先前訊息', '`NO REPLY: `'):
                        self.assertIn(detail, output['reason'])
                warning = json.loads(self.stop_hook('DECIDE: LAT-A r1', client,
                                                    stop_hook_active=True).stdout)
                self.assertEqual(set(warning), {'systemMessage'})
                self.assertIn('不再攔下', warning['systemMessage'])
                self.declare_wait()
                self.assert_silent(self.stop_hook('NO REPLY: 等你回答 LAT-A r1', client))
                # A new question only in a heading does not excuse an old-only tag line.
                self.assertIn('最後一行只列出 LAT-A r1', json.loads(self.stop_hook(
                    '❓ **LAT-B r1** 新題\nDECIDE: LAT-A r1', client).stdout)['reason'])
                self.assert_silent(self.stop_hook('DECIDE: LAT-A r1, LAT-B r1', client))
                self.assert_silent(self.stop_hook('DECIDE: LAT-A r2 改版', client))
                self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-H r1', client))
                self.assertIn('已在先前訊息',
                              json.loads(self.stop_hook('DECIDE: LAT-H r1', client).stdout)['reason'])
                # A blocked Stop is not reported, so it does not count as asked.
                self.decisions.joinpath('LAT-C.md').write_text('- status: pending\n')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-C r1', client), '沒有參謀行')
                self.decisions.joinpath('LAT-C.md').write_text(
                    '- status: pending\n- advisor: needs-human\n')
                self.assert_silent(self.stop_hook('DECIDE: LAT-C r1', client))
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_stop_holds_a_help_record_without_tried(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.activate_as(client)
                path = self.decisions / 'LAT-H.md'
                base = '- status: pending\n- advisor: needs-human\n- kind: help\n'
                for missing in ('', '- tried:   \n', '- tried:\n- tried: 晚來的一行\n'):
                    with self.subTest(missing=missing):
                        path.write_text(base + missing)
                        self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '- tried:')
                path.write_text('- status: pending\n- advisor: exempt user-account\n- kind: help\n')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '- tried:')
                path.write_text('- status: pending\n- advisor: exempt user-account\n- kind: help\n'
                                '- tried: 2FA 核准只在使用者手機上\n')
                self.assert_silent(self.stop_hook('請核准\nDECIDE: LAT-H r1', client))
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_stop_tried_leaves_other_questions_and_old_records_alone(self):
        self.activate_as('claude')
        help_record = '- status: pending\n- advisor: needs-human\n- kind: help\n'
        own = help_record + f'- session: {SESSION}\n'
        tried = own + '- tried: 看過畫面\n'

        def write(name, text):
            self.decisions.joinpath(f'{name}.md').write_text(text)

        # Not a help question.
        write('LAT-D', '- status: pending\n- advisor: needs-human\n')
        self.assert_silent(self.stop_hook('請選\nDECIDE: LAT-D r1', 'claude'))
        # Written by another session: the line is not required of it.
        write('LAT-O', help_record + '- session: older-session\n')
        self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-O r1', 'claude'))
        # Pending and not cited: never looked at.
        write('LAT-P', help_record)
        write('LAT-Q', tried)
        self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-Q r1', 'claude'))
        # Already asked at this version: passes beside a new question ...
        write('LAT-R', tried)
        self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-R r1', 'claude'))
        write('LAT-R', own)
        write('LAT-S', tried)
        self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-R r1, LAT-S r1', 'claude'))
        # ... but a new version of it is a new ask and needs the line.
        self.assert_stop_block(self.stop_hook('DECIDE: LAT-R r2', 'claude'), '- tried:')

    def test_stop_help_question_gets_the_same_id_status_and_panel_checks(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.write_legacy_record(client=client)
                path = self.decisions / 'LAT-H.md'
                self.assert_stop_block(self.stop_hook('DECIDE: 請登入', client), '沒有寫出題號')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '沒有待決紀錄')
                path.write_text('- status: answered\n- advisor: needs-human\n- kind: help\n- tried: 看過畫面\n')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '不是 pending')
                path.write_text('- status: pending\n- kind: help\n- tried: 看過畫面\n')
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '沒有參謀行')
                path.write_text('- status: pending\n- advisor: needs-human\n- Kind: Help\n- tried: 看過畫面\n')
                self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-H r1', client))
                self.assertIn('LAT DECIDE 檢查未通過',
                              json.loads(self.stop_hook('DECIDE: X r1', client).stdout)['reason'])
                questions = self.bind_stop_panel(client)
                self.assert_stop_block(self.stop_hook('DECIDE: LAT-H r1', client), '自己的面板')
                questions.write_text('## 請登入\nLAT-H · r1 · 待答\n')
                self.assert_stop_pass(self.stop_hook('請登入\nDECIDE: LAT-H r1', client),
                                      'LAT-H r1 - 請登入')
                (self.root / 'plugin-config/bindings.json').write_text(
                    '{"version": 2, "bindings": {}}')
                path.write_bytes(b'\xff')
                warning = json.loads(self.stop_hook('DECIDE: LAT-H r1', client).stdout)
                self.assertIn('LAT DECIDE 檢查發生錯誤，未攔下', warning['systemMessage'])
                path.unlink()
                questions.unlink()

    RETIRED = '`HELP:` 標籤已取消'

    def test_stop_holds_the_retired_help_tag_once_then_warns_and_records_it(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.activate_as(client)
                path = self.decisions / 'LAT-H.md'
                path.write_text('- status: pending\n- advisor: needs-human\n- kind: help\n'
                                '- tried: 看過畫面\n')
                message = '請登入\nHELP: LAT-H r1 登入'
                held = json.loads(self.stop_hook(message, client).stdout)
                self.assertEqual(held['decision'], 'block')
                self.assertIn(self.RETIRED, held['reason'])
                self.assertIn('`DECIDE:`', held['reason'])
                # Nothing else is wrong with this question, so nothing else is named.
                self.assertNotIn('補做順序', held['reason'])
                self.assertEqual(self.reports(), [])
                # Held, so not asked yet: the same version passes with DECIDE.
                self.assert_silent(self.stop_hook('請登入\nDECIDE: LAT-H r1 登入', client))
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()
                released = json.loads(self.stop_hook(message, client, stop_hook_active=True).stdout)
                self.assertEqual(set(released), {'systemMessage'})
                self.assertIn(self.RETIRED, released['systemMessage'])
                self.assertIn('不再攔下', released['systemMessage'])
                self.assertEqual([(report['tag'], report['summary'], report['message'])
                                  for report in self.reports()],
                                 [('HELP', 'LAT-H r1 登入', message)])
                # The version asked with HELP counts as asked; a new one does not.
                repeat = json.loads(self.stop_hook('DECIDE: LAT-H r1', client).stdout)
                self.assertIn('已在先前訊息', repeat['reason'])
                self.assert_silent(self.stop_hook('DECIDE: LAT-H r2', client))
                self.record.unlink()
                (self.root / 'reports' / f'{SESSION}.jsonl').unlink()

    def test_stop_holds_the_retired_help_tag_whatever_else_is_wrong(self):
        self.activate()
        held = self.stop_hook('HELP: 請登入')
        self.assert_stop_block(held, self.RETIRED, '沒有寫出題號')
        # A question check that cannot run does not let the tag through.
        self.decisions.rmdir()
        held = json.loads(self.stop_hook('HELP: LAT-H r1').stdout)
        self.assertEqual(held['decision'], 'block')
        self.assertIn(self.RETIRED, held['reason'])

    def sidebar_env(self):
        """Fake herdr: panel enabled; other calls succeed and are logged one per line."""
        log = self.root / 'herdr.log'
        env = self.panel_env(
            '#!/bin/sh\n'
            f'printf \'%s\\n\' "$*" >> {log}\n'
            'case "$*" in\n'
            '"plugin list --plugin lat.panel --json") printf \'%s\\n\' '
            '\'{"result":{"plugins":[{"plugin_id":"lat.panel","enabled":true}]}}\' ;;\n'
            '"tab get "*) printf \'%s\\n\' \'{"result":{"tab":{"label":"lat-orch"}}}\' ;;\n'
            'esac\n'
        )
        return env, log

    def sidebar_calls(self, log):
        return [re.sub(r'--seq [0-9]+ ', '', line) for line in log.read_text().splitlines()
                if line.startswith('pane report-metadata')]

    def test_activate_resume_and_deactivate_keep_the_sidebar_in_step(self):
        env, log = self.sidebar_env()
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n- advisor: needs-human\n')
        questions = self.work / '.lat/questions/orch.md'
        questions.parent.mkdir(parents=True, exist_ok=True)
        questions.write_text('## Q\nLAT-A · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n')
        self.assertEqual(self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                                  '--decisions', self.decisions, extra_env=env).returncode, 0)
        shown = 'pane report-metadata {} --source lat.panel.status --display-agent orch ⚠待答1'
        self.assertEqual(self.sidebar_calls(log), [shown.format('herdr-pane')])
        resumed = dict(env, HERDR_WORKSPACE_ID='w2', HERDR_TAB_ID='t2', HERDR_PANE_ID='p2')
        self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
        self.assertEqual(self.sidebar_calls(log)[-2:], [
            'pane report-metadata herdr-pane --source lat.panel.status --clear-display-agent',
            shown.format('p2')])
        self.assert_only_pointer(self.hook(extra_env=resumed, source='resume'))
        self.assertEqual(self.sidebar_calls(log)[-1], shown.format('p2'))
        self.assertNotIn('herdr-pane', self.sidebar_calls(log)[-2])
        result = self.cli('deactivate', '--workspace', self.work,
                          extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sidebar_calls(log)[-1],
                         'pane report-metadata p2 --source lat.panel.status --clear-display-agent')
        calls = len(self.sidebar_calls(log))
        self.assertEqual(self.cli('deactivate', '--workspace', self.work,
                                  extra_env=env).returncode, 0)
        self.assertEqual(len(self.sidebar_calls(log)), calls)


    def prompt_hook(self, prompt='那題不用了，改做別的', client='codex', **overrides):
        payload = dict(hook_event_name='UserPromptSubmit', cwd=str(self.work), session_id=SESSION,
                       prompt=prompt)
        payload.update(overrides)
        return self.cli('hook', '--client', client, payload=payload, session=OTHER)

    def ask(self, identifier, title, status='pending'):
        """Write a decision record and ask its question in the controller's own questions file."""
        self.decisions.joinpath(f'{identifier}.md').write_text(
            f'- status: {status}\n- advisor: needs-human\n')
        section = self.root / f'{identifier}.section.md'
        section.write_text(f'## {title}\n\n背景。\n\nA. 好\n   影響。\n')
        result = subprocess.run(
            [sys.executable, str(PANEL), 'question', 'upsert',
             '--questions', str(self.work / '.lat/questions/orch.md'),
             '--decisions', str(self.decisions), '--id', identifier, '--file', str(section)],
            text=True, capture_output=True, env=self.cli_environment(), cwd=self.work)
        self.assertEqual(result.returncode, 0, result.stderr)

    def prompt_context(self, result):
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        output = json.loads(result.stdout)
        self.assertEqual(output['hookSpecificOutput']['hookEventName'], 'UserPromptSubmit')
        return output['hookSpecificOutput']['additionalContext']

    def test_prompt_reminder_lists_own_waiting_questions_for_both_clients(self):
        self.ask('LAT-A', '要合併嗎？')
        self.ask('LAT-B', '要關閉 Spec 嗎？')
        self.ask('LAT-B', '要關閉 Spec 嗎？（改）')
        self.ask('DONE', '已答的題', status='pending')
        self.decisions.joinpath('DONE.md').write_text('- status: answered\n')
        self.ask('SENT', '已送出未記錄的題')
        questions = self.work / '.lat/questions/orch.md'
        questions.write_text(questions.read_text().replace(
            'SENT · r1 · 待答\n\n背景。\n\nA. 好\n   影響。\n\n答覆：\n\n- [ ] 送出',
            'SENT · r1 · 待答\n\n背景。\n\nA. 好\n   影響。\n\n答覆：A\n\n- [x] 送出'))
        self.assertIn('[x]', questions.read_text())
        # A question another controller asked in the same workspace is not listed.
        other = self.work / '.lat/questions/other.md'
        other.write_text('## Theirs\nOTHER · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n')
        self.decisions.joinpath('OTHER.md').write_text('- status: pending\n')
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                self.write_legacy_record(client=client, hcom_name='orch',
                                         tasks_path=str(self.tasks))
                text = self.prompt_context(self.prompt_hook(client=client))
                lines = text.splitlines()
                self.assertEqual(lines[0], 'LAT 待答提醒：你還有 2 題待答。')
                self.assertRegex(lines[1], r'^- LAT-A r1「要合併嗎？」，提問時間 '
                                           r'\d{4}-\d\d-\d\d \d\d:\d\d$')
                self.assertRegex(lines[2], r'^- LAT-B r2「要關閉 Spec 嗎？（改）」，提問時間 \d{4}-')
                self.assertIn('question withdraw', lines[3])
                self.assertIn('改版', lines[3])
                self.assertIn(str(SKILL / 'references/question-panel.md'), lines[3])
                self.assertNotIn('DONE', text)
                self.assertNotIn('SENT', text)
                self.assertNotIn('OTHER', text)

    def test_prompt_reminder_shows_unknown_time_without_an_upsert_entry(self):
        self.write_legacy_record(hcom_name='orch', tasks_path=str(self.tasks))
        self.decisions.joinpath('LAT-A.md').write_text('- status: pending\n')
        questions = self.work / '.lat/questions/orch.md'
        questions.parent.mkdir(parents=True)
        questions.write_text('## Q\nLAT-A · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n')
        self.assertIn('- LAT-A r1「Q」，提問時間 不明',
                      self.prompt_context(self.prompt_hook()))

    def test_prompt_reminder_silent_cases(self):
        self.ask('LAT-A', '要合併嗎？')
        record = self.write_legacy_record(hcom_name='orch', tasks_path=str(self.tasks))
        # HCOM wakes agents with a prompt holding only its marker.
        for prompt in ('<hcom>', ' <hcom>\n', '<hcom><hcom>'):
            with self.subTest(prompt=prompt):
                self.assert_silent(self.prompt_hook(prompt))
        self.assertIn('LAT-A', self.prompt_hook('<hcom> 其實那題不用了').stdout)
        for changes in ({'session_id': OTHER}, {'cwd': str(self.root)},
                        {'prompt': None}, {'hook_event_name': 'UserPromptSubmitted'}):
            with self.subTest(changes=changes):
                self.assert_silent(self.prompt_hook(**changes))
        self.assert_silent(self.prompt_hook(client='claude'))
        for field, value in (('role', 'executor'), ('status', 'ended'),
                             ('workspace', str(self.root)), ('client', 'claude')):
            with self.subTest(field=field):
                self.record.write_text(json.dumps(dict(record, **{field: value})))
                self.assert_silent(self.prompt_hook())
        # A legacy record has no HCOM name, so no questions file of its own.
        self.write_legacy_record()
        self.assert_silent(self.prompt_hook())
        self.write_legacy_record(hcom_name='orch', tasks_path=str(self.tasks))
        self.decisions.joinpath('LAT-A.md').write_text('- status: withdrawn\n')
        self.assert_silent(self.prompt_hook())
        self.record.unlink()
        self.assert_silent(self.prompt_hook())

    def test_prompt_reminder_errors_only_warn(self):
        self.ask('LAT-A', '要合併嗎？')
        self.write_legacy_record(hcom_name='orch', tasks_path=str(self.tasks))
        questions = self.work / '.lat/questions/orch.md'
        questions.write_text(questions.read_text() * 2)
        for broken in (None, '{broken', '[]'):
            with self.subTest(broken=broken):
                if broken:
                    self.record.write_text(broken)
                result = self.prompt_hook()
                self.assertEqual((result.returncode, result.stderr), (0, ''))
                output = json.loads(result.stdout)
                self.assertEqual(list(output), ['systemMessage'])
                self.assertIn('LAT 待答提醒發生錯誤，未提醒', output['systemMessage'])

    def test_install_adds_user_prompt_submit_without_matcher_for_both_clients(self):
        for client in ('codex', 'claude'):
            with self.subTest(client=client):
                path = self.root / client / ('hooks.json' if client == 'codex' else 'settings.json')
                flags = (('--codex-home', path.parent) if client == 'codex' else
                         ('--client', 'claude', '--claude-settings', path))
                path.parent.mkdir()
                other = {'hooks': [{'type': 'command', 'command': 'hcom hook prompt'}]}
                original = {'hooks': {'UserPromptSubmit': [other]}}
                path.write_text(json.dumps(original))
                preview = self.cli('install', *flags, '--preview')
                self.assertIn('UserPromptSubmit', preview.stdout)
                self.assertEqual(json.loads(path.read_text()), original)
                self.assertEqual(self.cli('install', *flags).returncode, 0)
                groups = json.loads(path.read_text())['hooks']['UserPromptSubmit']
                self.assertEqual(groups[0], other)
                self.assertEqual(len(groups), 2)
                self.assertNotIn('matcher', groups[1])
                self.assertEqual(groups[1].get('name'),
                                 'lat-codex-recovery' if client == 'codex' else None)
                command = groups[1]['hooks'][0]['command']
                self.assertTrue(command.endswith('hook --client claude' if client == 'claude'
                                                 else 'lat-session.py hook'))
                first = path.read_bytes()
                self.assertEqual(self.cli('install', *flags).returncode, 0)
                self.assertEqual(path.read_bytes(), first)
                self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
                self.assertEqual(json.loads(path.read_text())['hooks']['UserPromptSubmit'], [other])

    # ---- close check (#458) ------------------------------------------------------------

    def close_hook(self, command, body='- [x] done\n', gh_exit=0, cwd=None):
        """Run the PreToolUse hook on a Bash command against a fake gh serving `body`."""
        (self.root / 'issue-body.md').write_text(body)
        gh = self.binary / 'gh'
        gh.write_text('#!/bin/sh\n'
                      'printf \'%s\\n\' "$*" >> "$FAKE_GH_LOG"\n'
                      f'[ {gh_exit} = 0 ] || {{ echo "HTTP 404" >&2; exit {gh_exit}; }}\n'
                      'while IFS= read -r line; do printf \'%s\\n\' "$line"; done < "$FAKE_GH_BODY"\n')
        gh.chmod(0o755)
        payload = dict(hook_event_name='PreToolUse', cwd=str(cwd or self.work),
                       session_id=SESSION, tool_name='Bash', tool_input=dict(command=command))
        return self.cli('hook', payload=payload, session=OTHER,
                        extra_env=dict(FAKE_GH_BODY=str(self.root / 'issue-body.md'),
                                       FAKE_GH_LOG=str(self.root / 'gh.log')))

    def test_git_command_reminds_once_when_the_main_checkout_leaves_the_integration_branch(self):
        # #938: another controller switched the main checkout and a merge landed there.
        git = ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=T', '-C', str(self.work)]
        shutil.rmtree(self.work / '.git')
        subprocess.run([*git, 'init', '-q', '-b', 'dev'], check=True)
        subprocess.run([*git, 'commit', '-q', '--allow-empty', '-m', 'init'], check=True)
        (self.work / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.activate()

        def reminder(command='git status'):
            result = self.close_hook(command)
            self.assertEqual(result.returncode, 0, result.stderr)
            return (json.loads(result.stdout)['hookSpecificOutput']['additionalContext']
                    if result.stdout.strip() else None)

        self.assertIsNone(reminder())
        subprocess.run([*git, 'switch', '-q', '-c', 'fix/other'], check=True)
        self.assertIsNone(reminder('ls'))
        text = reminder()
        self.assertIn('on `fix/other`', text)
        self.assertIn('integration branch `dev`', text)
        self.assertIsNone(reminder())  # once per drift, not on every git command
        subprocess.run([*git, 'switch', '-q', 'dev'], check=True)
        self.assertIsNone(reminder())
        subprocess.run([*git, 'switch', '-q', 'fix/other'], check=True)
        self.assertIn('on `fix/other`', reminder())

    def write_answered(self, identifier, answered=True):
        answer = '## 答覆\n- 答覆：A\n- 來源：聊天\n' if answered else ''
        self.decisions.joinpath(f'{identifier}.md').write_text(
            f'- status: {"answered" if answered else "pending"}\n- version: r1\n'
            f'- advisor: needs-human\n\n{answer}')

    def test_close_check_blocks_unchecked_items_without_a_cited_human_answer(self):
        self.activate()
        body = '## 驗收條件\n- [x] 第一項\n- [ ] 第二項還沒測\n'
        result = self.close_hook('cd /x && gh issue close 458 -R o/r --comment "done"', body)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('issue 458 still has unchecked acceptance items', result.stderr)
        self.assertIn('- [ ] 第二項還沒測', result.stderr)
        self.assertNotIn('第一項', result.stderr)
        self.assertIn('issue view 458 --json body -q .body -R o/r',
                      (self.root / 'gh.log').read_text())
        self.write_answered('LAT-DROP', answered=False)
        result = self.close_hook('gh issue close 458 -c "dropped per LAT-DROP r1"', body)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('LAT-DROP 沒有 r1 的真人答覆', result.stderr)

    def test_close_check_explains_an_edit_in_the_same_command_only_when_there_is_one(self):
        self.activate()
        body = '- [ ] 還沒勾\n'
        for command in ('gh issue edit 458 --body-file b.md && gh issue close 458',
                        'gh issue edit 458 -R o/r --add-label x\ngh issue close 458 -R o/r'):
            with self.subTest(command=command):
                result = self.close_hook(command, body)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('also edits the issue', result.stderr)
                self.assertIn('as its own command', result.stderr)
        for command in ('gh issue close 458', 'gh issue edit 7 --body x && gh issue close 458'):
            with self.subTest(command=command):
                result = self.close_hook(command, body)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertNotIn('also edits the issue', result.stderr)

    def test_close_check_judges_a_same_command_edit_on_its_new_body(self):
        # #716: `gh issue edit N --body…` before `gh issue close N` is judged on the new body.
        self.activate()
        old = '- [ ] 還沒勾\n'
        (self.work / 'done.md').write_text('- [x] 已勾\n')
        (self.work / 'half.md').write_text('- [x] 已勾\n- [ ] 另一項沒勾\n')
        for command in ('gh issue edit 458 --body-file done.md && gh issue close 458',
                        'gh issue edit 458 --body-file=done.md && gh issue close 458',
                        "gh issue edit 458 --body '- [x] ok' && gh issue close 458",
                        'gh issue edit 458 -b "- [X] ok" && gh issue close 458'):
            with self.subTest(command=command):
                result = self.close_hook(command, old)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        for command in ('gh issue edit 458 --body-file half.md && gh issue close 458',
                        "gh issue edit 458 --body '- [x] a\n- [ ] 另一項沒勾' && gh issue close 458"):
            with self.subTest(command=command):
                result = self.close_hook(command, '- [x] old\n')
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('- [ ] 另一項沒勾', result.stderr)
                self.assertNotIn('已勾', result.stderr)
                self.assertIn('new body', result.stderr)
        # the last edit that sets a body wins
        result = self.close_hook('gh issue edit 458 --body-file half.md && gh issue edit 458 '
                                 '--body "- [x] ok" && gh issue close 458', old)
        self.assertEqual((result.returncode, result.stderr), (0, ''))

    def test_close_check_keeps_todays_behavior_when_the_new_body_cannot_be_read(self):
        self.activate()
        (self.work / 'done.md').write_text('- [x] 已勾\n')
        for command in ('gh issue edit 458 --body-file - && gh issue close 458',
                        'gh issue edit 458 --body-file nope.md && gh issue close 458',
                        'cd /x && gh issue edit 458 --body-file done.md && gh issue close 458',
                        'gh issue edit 458 -F done.md ; gh issue close 458',
                        'gh issue edit 458 --body-file=done.md\ngh issue close 458',
                        'gh issue edit 458 --body-file done.md && echo ok || gh issue close 458',
                        'gh issue edit 458 --body "$(cat done.md)" && gh issue close 458',
                        'B=$(cat done.md); gh issue edit 458 --body "$B" && gh issue close 458',
                        "gh issue edit 458 --body $'- [x] a' && gh issue close 458",
                        'cat done.md | gh issue edit 458 --body-file /dev/stdin && gh issue close 458',
                        'printf x > done.md && gh issue edit 458 --body-file done.md && gh issue close 458',
                        'GH_REPO=o/x gh issue edit 458 --body-file done.md && gh issue close 458',
                        'env -C /tmp gh issue edit 458 --body-file done.md && gh issue close 458',
                        '"cd" /tmp && gh issue edit 458 --body-file done.md && gh issue close 458',
                        'cd; gh issue edit 458 --body-file done.md && gh issue close 458',
                        'cp half.md done.md && gh issue edit 458 --body-file done.md && gh issue close 458',
                        'mv half.md done.md && gh issue edit 458 --body-file done.md && gh issue close 458',
                        'gh issue edit 458 -F done.md && gh issue edit https://github.com/o/r/issues/458 '
                        '-F half.md && gh issue close 458',
                        "gh issue edit 458 -F done.md && gh api -X PATCH repos/o/r/issues/458 "
                        "-f body=x && gh issue close 458",
                        'gh issue edit 458 -F done.md && cd /tmp && gh issue close 458',
                        'gh issue edit 458 -F done.md && GH_REPO=o/y gh issue close 458',
                        'gh auth status && cp half.md done.md && gh issue edit 458 -F done.md && '
                        'gh issue close 458',
                        'ghq get x; cp half.md done.md && gh issue edit 458 -F done.md && '
                        'gh issue close 458',
                        'gh issue edit 458 -F done.md && curl -X PATCH https://x/458 && '
                        'gh issue close 458',
                        'gh issue edit 458 --body-file done.md || gh issue close 458',
                        'gh issue edit 458 --body-file done.md & gh issue close 458',
                        'gh issue edit 458 -R o/r --body-file done.md && gh issue close 458',
                        'gh issue edit 7 --body-file done.md && gh issue close 458',
                        'gh issue close 458 && gh issue edit 458 --body-file done.md'):
            with self.subTest(command=command):
                result = self.close_hook(command, '- [ ] 還沒勾\n')
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('- [ ] 還沒勾', result.stderr)
                self.assertNotIn('new body', result.stderr)
        (self.work / '-').write_text('- [x] named dash\n')
        result = self.close_hook('cat x | gh issue edit 458 --body-file - && gh issue close 458',
                                 '- [ ] 還沒勾\n')
        self.assertEqual(result.returncode, 2, result.stderr)
        # a body that is unreadable still falls back to GitHub's copy, which may be checked
        result = self.close_hook('gh issue edit 458 --body-file - && gh issue close 458',
                                 '- [x] ok\n')
        self.assertEqual((result.returncode, result.stderr), (0, ''))

    def test_close_check_reads_flag_orders_and_line_breaks(self):
        self.activate()
        self.write_answered('LAT-DROP')
        body = '- [ ] x\n'
        for command in ('gh issue -R o/r close 5', 'gh issue --repo=o/r close 5 -cdone',
                        'gh issue close 5\ngh issue close 6 -c "LAT-DROP r1"',
                        "gh issue comment 5 --body-file - <<EOF\nit's done\nEOF\ngh issue close 5"):
            with self.subTest(command=command):
                result = self.close_hook(command, body)
                self.assertEqual(result.returncode, 2, result.stderr)
        result = self.close_hook('gh issue -R o/r close 5 -c"per LAT-DROP r1"', body)
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertIn('issue view 5 --json body -q .body -R o/r', (self.root / 'gh.log').read_text())
        result = self.close_hook('gh issue close 5', '```\n- [ ] example\n```\n- [x] done\n')
        self.assertEqual((result.returncode, result.stderr), (0, ''))

    def test_close_check_allows_checked_items_or_a_cited_human_answer(self):
        self.activate()
        result = self.close_hook('gh issue close 458', '- [x] a\n- [X] b\n')
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        self.write_answered('LAT-DROP')
        result = self.close_hook('gh issue close 458 --comment="user agreed: LAT-DROP r1"',
                                 '- [ ] dropped item\n')
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_close_check_warns_without_blocking_when_the_issue_cannot_be_read(self):
        self.activate()
        result = self.close_hook('gh issue close 458', '- [ ] x\n', gh_exit=1)
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertIn('讀不到票 458 的內容（HTTP 404）', json.loads(result.stdout)['systemMessage'])

    def test_close_check_skips_other_commands_and_non_controller_sessions(self):
        result = self.close_hook('gh issue close 458', '- [ ] x\n')
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        self.activate()
        result = self.close_hook('gh issue view 458 && echo close', '- [ ] x\n')
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        self.assertFalse((self.root / 'gh.log').exists())

    def test_install_adds_pre_tool_use_with_bash_matcher(self):
        settings = self.root / 'settings.json'
        flags = ('--client', 'claude', '--claude-settings', settings)
        self.assertEqual(self.cli('install', *flags).returncode, 0)
        group, = json.loads(settings.read_text())['hooks']['PreToolUse']
        self.assertEqual(group['matcher'], 'Bash')
        self.assertTrue(group['hooks'][0]['command'].endswith('hook --client claude'))
        self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
        self.assertNotIn('PreToolUse', json.loads(settings.read_text())['hooks'])

    def test_install_adds_post_tool_use_for_the_file_tools_of_both_clients(self):
        settings, codex = self.root / 'settings.json', self.root / 'codex-home'
        for flags, path in ((('--client', 'claude', '--claude-settings', settings), settings),
                            (('--client', 'codex', '--codex-home', codex), codex / 'hooks.json')):
            self.assertEqual(self.cli('install', *flags).returncode, 0)
            group, = json.loads(path.read_text())['hooks']['PostToolUse']
            self.assertEqual(group['matcher'], 'Write|Edit|MultiEdit|apply_patch')
            self.assertEqual(self.cli('uninstall', *flags).returncode, 0)
            self.assertNotIn('PostToolUse', json.loads(path.read_text())['hooks'])

    # ---- work ledger (#299) ------------------------------------------------------------

    def ledger_path(self, round_number=1):
        return self.work / '.lat/ledgers' / f'{SESSION}-r{round_number}.json'

    def ledger(self, *args, round_number=1):
        listing = self.root / 'ledger-hcom-list.json'
        listing.write_text(json.dumps([{'name': name} for name in ('orch', 'worker')]))
        result = subprocess.run(
            cached_script.command(SKILL / 'scripts/lat-ledger.py', args[0], '--ledger',
                                  self.ledger_path(round_number), '--by', 'orch', *args[1:]),
            text=True, capture_output=True,
            env=dict(os.environ, LAT_LEDGER_HCOM_LIST=str(listing)))
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def open_item(self, ticket='#1'):
        """Add one item with file evidence, assigned but not closed; returns its number."""
        item = self.ledger('add', '--ticket', ticket, '--stage', 'impl', '--evidence', 'file').strip()
        self.ledger('assign', item, '--agent', 'worker', '--card', self.tasks / 'card.md')
        return item

    def exempt_qa(self, ticket='#1'):
        qa = self.ledger('add', '--ticket', ticket, '--stage', 'qa', '--evidence', 'file').strip()
        self.ledger('cancel', qa, '--reason', 'no QA needed')

    def close_item(self, item):
        report = self.root / f'report-{item}.md'
        report.write_text('done\n')
        # An impl row closes only after a review result of its round (#549).
        self.ledger('review-result', '--row', item, '--reviewer', 'auto-reviewer', '--clean')
        self.ledger('done', item, '--file', report)

    def deactivate(self, *extra):
        return self.cli('deactivate', '--workspace', self.work, *extra)

    def test_ledger_is_created_per_round_and_reused_within_a_round(self):
        result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                          '--decisions', self.decisions)
        self.assertEqual(result.returncode, 0, result.stderr)
        first = self.ledger_path(1)
        self.assertIn(f'工作總表：{first}', result.stdout)
        self.assertEqual(json.loads(self.record.read_text())['ledger_path'], str(first))
        self.assertEqual(json.loads(first.read_text())['orchestrator'], 'orch')
        self.open_item()
        before = first.read_bytes()
        # A rerun in the same round and compact/resume keep the same ledger.
        self.activate(duty=False)
        for source in ('compact', 'resume'):
            self.assertEqual(self.hook(source=source).returncode, 0)
        self.assertEqual(json.loads(self.record.read_text())['ledger_path'], str(first))
        self.assertEqual(first.read_bytes(), before)
        self.assertEqual(self.deactivate('--force-unfinished', '--reason', 'next round').returncode, 0)
        ended = first.read_bytes()
        self.activate(duty=False)
        record = json.loads(self.record.read_text())
        self.assertEqual(record['ledger_path'], str(self.ledger_path(2)))
        self.assertEqual(record['history'][0]['ledger_path'], str(first))
        self.assertTrue(self.ledger_path(2).is_file())
        self.assertEqual(first.read_bytes(), ended)

    def test_ledger_carries_the_integration_branch_the_project_configures(self):
        # Empty global config, so only the project layer can name the branch.
        config = {'XDG_CONFIG_HOME': str(self.root / 'empty-config')}
        shutil.rmtree(self.work / '.git')
        subprocess.run(['git', 'init', '-q', str(self.work)], check=True)

        def activated_ledger():
            result = self.cli('activate', '--workspace', self.work, '--progress', self.progress,
                              '--decisions', self.decisions, extra_env=config)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(self.ledger_path().read_text())

        self.assertIsNone(activated_ledger()['integration_branch'])
        (self.work / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        shutil.rmtree(self.work / '.lat/ledgers')
        self.record.unlink()
        self.assertEqual(activated_ledger()['integration_branch'], 'dev')

    def test_activate_reuses_a_ledger_left_by_an_unfinished_activate(self):
        self.ledger_path().parent.mkdir(parents=True)
        # No HCOM name: the OS user creates it, so the host's HCOM list is never read.
        env = {key: value for key, value in os.environ.items() if key != 'HCOM_INSTANCE_NAME'}
        subprocess.run([sys.executable, str(SKILL / 'scripts/lat-ledger.py'), 'init', '--ledger',
                        str(self.ledger_path()), '--workspace', str(self.work)], check=True,
                       capture_output=True, env=env)
        before = self.ledger_path().read_bytes()
        self.activate(duty=False)
        self.assertEqual(json.loads(self.record.read_text())['ledger_path'], str(self.ledger_path()))
        self.assertEqual(self.ledger_path().read_bytes(), before)

    def recovery_context(self, client='codex'):
        if client == 'claude':
            result = self.cli('hook', '--client', 'claude', payload=dict(
                hook_event_name='SessionStart', source='compact', cwd=str(self.work),
                session_id=SESSION))
        else:
            result = self.hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)['hookSpecificOutput']['additionalContext']

    def test_recovery_prompt_carries_the_ledger_table_within_the_client_limit(self):
        self.activate()
        self.open_item('#77')
        context = self.recovery_context()
        self.assertIn(f'show --ledger {self.ledger_path()} --rows', context)
        self.assertIn(f'工作總表 {self.ledger_path()}', context)
        self.assertIn('| 1 | #77 | 實作 | worker | 未查證 | 已派 |', context)
        self.assertNotIn('more lines not shown', context)
        for number in range(2, 41):
            self.open_item(f'#{number}')
        for client, limit in (('codex', 3_000), ('claude', 9_800)):
            with self.subTest(client=client):
                record = json.loads(self.record.read_text())
                record['client'] = client
                self.record.write_text(json.dumps(record))
                context = self.recovery_context(client)
                self.assertLessEqual(len(context), limit)
                self.assertIn('cut to fit the hook limit', context)
                self.assertIn(f'show --ledger {self.ledger_path()} --rows', context)
                self.assertRegex(context, r'… [0-9]+ more lines not shown$')

    def test_recovery_prompt_reports_an_unreadable_ledger(self):
        self.activate()
        self.ledger_path().write_text('{"hand": "edit"}\n')
        context = self.recovery_context()
        self.assertIn('LAT work ledger error:', context)
        self.assertIn('repair --from-journal', context)

    def test_done_stop_checks_the_ledger_once_per_turn(self):
        self.activate()
        item = self.open_item('#5')
        self.exempt_qa('#5')
        # Only a DONE last line runs the check.
        self.declare_wait()
        self.assert_silent(self.stop_hook('NO REPLY: working'))
        result = self.stop_hook('Shipped\nDONE: delivered')
        output = json.loads(result.stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn('LAT 交付檢查未通過', output['reason'])
        self.assertIn('item 1 (#5 impl): not closed: assigned', output['reason'])
        self.assertEqual(len(self.reports()), 1)
        warned = json.loads(self.stop_hook('DONE: delivered', stop_hook_active=True).stdout)
        self.assertNotIn('decision', warned)
        self.assertIn('item 1 (#5 impl)', warned['systemMessage'])
        self.assertIn('不再攔下', warned['systemMessage'])
        self.assertEqual(self.reports()[-1]['tag'], 'DONE')
        self.close_item(item)
        self.assert_silent(self.stop_hook('DONE: delivered'))

    def test_done_stop_and_deactivate_warn_about_tracker_drift_without_blocking(self):
        self.activate()
        self.close_item(self.open_item('#5'))
        self.exempt_qa('#5')
        self.tracker_issue.write_text(
            '{"state": "closed", "labels": [{"name": "ready-for-agent"}]}')
        self.triage_backlog.write_text(
            '[[{"number": 9, "html_url": "https://github.com/acme/work/issues/9",'
            ' "created_at": "2026-01-01T00:00:00Z"}]]')
        warning = '1 張待分流議題（needs-triage），最早的 [acme/work#9](https://github.com/acme/work/issues/9)'
        output = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertNotIn('decision', output)
        self.assertIn('gh issue edit 5 -R acme/work --remove-label ready-for-agent',
                      output['systemMessage'])
        self.assertIn(warning, output['systemMessage'])
        result = self.deactivate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('acme/work#5 已關閉但仍掛 ready-for-agent', result.stdout)
        self.assertIn(warning, result.stdout)

    def test_tracker_warning_shows_beside_a_failing_ledger_check_at_done_and_deactivate(self):
        self.activate()
        self.open_item('#5')
        self.exempt_qa('#5')
        self.tracker_issue.write_text('{"state": "open", "labels": []}')
        held = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertEqual(held['decision'], 'block')
        self.assertIn('not closed: assigned', held['reason'])
        self.assertIn('acme/work#5 仍開著', held['reason'])
        refused = self.deactivate()
        self.assertEqual(refused.returncode, 1)
        self.assertIn('工作總表核對未通過', refused.stderr)
        self.assertIn('acme/work#5 仍開著', refused.stderr)

    def test_tracker_read_failures_show_one_line_each_and_do_not_block_delivery(self):
        self.activate()
        self.close_item(self.open_item('#5'))
        self.exempt_qa('#5')
        (self.binary / 'gh').write_text('#!/bin/sh\necho "gh auth login" >&2\nexit 4\n')
        output = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertNotIn('decision', output)
        _, ledger, backlog = output['systemMessage'].splitlines()
        self.assertIn('tracker 檢查略過', ledger)
        self.assertIn('待分流議題查詢略過', backlog)
        result = self.deactivate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('tracker 檢查略過', result.stdout)
        self.assertIn('待分流議題查詢略過', result.stdout)

    def test_done_stop_holds_an_unreadable_ledger_and_skips_records_without_one(self):
        self.activate()
        self.ledger_path().write_text('not json\n')
        output = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn('工作總表無法讀取', output['reason'])
        self.assertIn('repair --ledger', output['reason'])
        record = json.loads(self.record.read_text())
        del record['ledger_path']
        self.record.write_text(json.dumps(record))
        self.assert_silent(self.stop_hook('DONE: delivered'))

    # ---- retro before delivery (#623) ----

    def retro_triggers(self):
        spec = importlib.util.spec_from_file_location('lat_session_retro', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        return helper.retro_triggers(json.loads(self.record.read_text()))

    def delivered_round(self):
        """An active round whose one ticket is closed and its QA exempted: DONE passes as is."""
        self.activate()
        item = self.open_item('#5')
        self.exempt_qa('#5')
        self.close_item(item)
        return item

    def watch_log(self, *entries):
        """Log the entries as the watcher does; returns the never-rotated nudge log."""
        spec = importlib.util.spec_from_file_location('lat_watch_retro', SKILL / 'scripts/lat-watch.py')
        watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watch)
        log = self.work / '.lat/watch/orch/watch.jsonl'
        for entry in entries:
            watch.append_log(log, entry)
            # The watcher traces each nudge it types, and each ledger nudge it sends.
            kinds = [action.get('category') or 'stall'
                     for action, result in zip(entry['actions'], entry.get('action_results', []))
                     if action['kind'] == 'nudge' and result['status'] == 'done']
            if (entry.get('decision') in ('ledger-start-missing', 'ledger-estimate-passed')
                    and entry.get('result') == 'sent'):
                kinds.append(entry['decision'])
            for kind in kinds:
                watch.trace_nudge(log, entry['at'], entry['agent'], kind, None, None, {})
        return log.with_name('nudges.jsonl')

    @staticmethod
    def nudge(at, category=None, status='done'):
        action = dict(kind='nudge', agent='worker', **({'category': category} if category else {}))
        return dict(at=at, agent='worker', actions=[action],
                    action_results=[dict(kind='nudge', status=status)])

    def retro_done(self, *extra):
        return self.cli('retro-done', '--workspace', self.work, *extra)

    def test_retro_triggers_none_hit_and_done_and_deactivate_stay_as_before(self):
        item = self.delivered_round()
        # Not triggers: a non-final review finding, a nudge the agent asked for (alarm), the
        # cache keep-alive, a failed nudge and a nudge from before this round began.
        self.ledger('review-result', '--row', item, '--reviewer', 'auto-reviewer',
                    '--finding', '乙:caught before the final candidate')
        now = time.time()
        self.watch_log(self.nudge(now, 'alarm-ring'), self.nudge(now, 'cache-keepalive'),
                       self.nudge(now, status='failed'), self.nudge(0))
        self.assertEqual(self.retro_triggers(), [])
        self.assert_silent(self.stop_hook('DONE: delivered'))
        result = self.deactivate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('retro', result.stdout)
        self.assert_silent(self.stop_hook('DONE: delivered'))
        self.assertNotIn('retro', self.reports()[-1])

    def test_retro_trigger_problem_record_of_this_round(self):
        self.delivered_round()
        problem = self.ledger('problem', '--stage', 'post-deploy-user', '--level', '乙',
                              '--text', 'user saw a blank page', '--ticket', '#5').strip()
        [(condition, evidence)] = self.retro_triggers()
        self.assertEqual(condition, 'problem')
        self.assertEqual(evidence, f'{problem} acme/work#5 post-deploy-user 乙：user saw a blank page'
                                   f'（{self.work / ".lat/problems.jsonl"}）')

    def test_retro_trigger_final_candidate_reopened(self):
        item = self.delivered_round()
        self.ledger('review-result', '--row', item, '--reviewer', 'auto-reviewer', '--final',
                    '--finding', '丙:wording only')
        self.assertEqual(self.retro_triggers(), [])
        out = self.ledger('review-result', '--row', item, '--reviewer', 'auto-reviewer',
                          '--final', '--finding', '甲:breaks deactivate')
        problem = out.strip().rsplit(' ', 1)[-1]
        self.assertEqual(self.retro_triggers(), [
            ('reopen', f'列 {item}（#5）定版審查 3 有甲／乙級發現 {problem}（{self.ledger_path()}）')])

    def test_retro_trigger_parked_row(self):
        self.delivered_round()
        # A real park needs an unattended grant; the ledger's own history entry is what counts.
        ledger = json.loads(self.ledger_path().read_text())
        row = ledger['items'][0]
        row['history'].append(dict(at=row['history'][-1]['at'], by='orch', action='park',
                                   changes={}, reason='waiting for the user to pick a layout'))
        self.ledger_path().write_text(json.dumps(ledger))
        self.ledger('repair', '--reason', 'test adds a park entry')
        self.assertEqual(self.retro_triggers(), [
            ('park', f'列 1（#5）擱置：waiting for the user to pick a layout（{self.ledger_path()}）')])

    def test_retro_trigger_watch_nudges_this_round(self):
        self.delivered_round()
        now = time.time()
        log = self.watch_log(self.nudge(now), dict(
            at=now, agent='worker', decision='ledger-estimate-passed', item=1, result='sent',
            actions=[]))
        self.assertEqual(self.retro_triggers(), [
            ('nudge', f'催促 worker（stall，{log} 第 1 行）'),
            ('nudge', f'催促 worker（ledger-estimate-passed，{log} 第 2 行）')])
        # The rotating watch log keeps one older file; the nudge log keeps the whole round.
        filler = dict(at=now, agent='worker', actions=[], note='x' * (1024 * 1024 + 1))
        self.watch_log(filler, filler, filler)
        self.assertEqual(len(self.retro_triggers()), 2)

    def test_done_and_deactivate_hold_a_round_with_triggers_until_retro_done(self):
        self.delivered_round()
        self.ledger('problem', '--stage', 'self', '--level', '乙', '--text', 'wrong base',
                    '--ticket', '#5')
        held = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertEqual(held['decision'], 'block')
        for text in ('LAT 交付回顧未完成', '工作總表有問題紀錄：P1 acme/work#5 self 乙：wrong base',
                     '/hcom-spawn-legacy', '不同家的模型', f'codex {SESSION}', '/retro-log-legacy 流程模式',
                     'retro-done --client codex', '--skip-retro'):
            self.assertIn(text, held['reason'])
        refused = self.deactivate()
        self.assertEqual(refused.returncode, 1)
        self.assertIn('工作總表有問題紀錄：P1', refused.stderr)
        for message in (held['reason'], refused.stderr):
            for step in ('1. 你依 /hcom-spawn-legacy', '回顧 Agent 對本主控 session', '摘要、新開 issue 與反饋庫條目編號回報給你',
                         '不執行下面的登記指令', '2. 你（原主控）：收到回報後，在自己的對話執行 `',
                         'retro-done --client codex', "--by '<回顧 Agent 的 HCOM 名稱>'"):
                self.assertIn(step, message)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        own = self.retro_done('--by', 'orch', '--summary', 'self review')
        self.assertEqual(own.returncode, 1)
        self.assertIn('is this controller', own.stderr)
        self.assertNotIn('retro', json.loads(self.record.read_text()))
        done = self.retro_done('--by', 'codex-retro', '--summary', 'one issue opened',
                               '--issue', 'acme/work#9', '--entry', 'retro #3')
        self.assertEqual(done.returncode, 0, done.stderr)
        line = ('本輪 retro 已由 codex-retro 完成：one issue opened；新開 issue：acme/work#9；'
                '反饋庫條目：retro #3')
        self.assertEqual(done.stdout.strip(), line)
        passed = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertNotIn('decision', passed)
        self.assertIn(line, passed['systemMessage'])
        self.assertEqual(self.reports()[-1]['retro']['issues'], ['acme/work#9'])
        result = self.deactivate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(line, result.stdout)
        self.assert_silent(self.stop_hook('DONE: delivered'))
        final = self.reports()[-1]
        self.assertTrue(final['final'])
        self.assertEqual(final['retro']['entries'], ['retro #3'])

    def test_skip_retro_needs_a_reason_and_is_kept_for_the_report(self):
        self.delivered_round()
        self.watch_log(self.nudge(time.time()))
        for extra in (('--skip-retro',), ('--skip-retro', '--reason', ' ')):
            with self.subTest(extra=extra):
                self.assertEqual(self.deactivate(*extra).returncode, 1)
                self.assertEqual(self.retro_done(*extra).returncode, 1)
        self.assertEqual(self.retro_done('--skip-retro', '--reason', 'x', '--by', 'a').returncode, 1)
        result = self.deactivate('--skip-retro', '--reason', 'only a typo nudge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('本輪略過 retro：only a typo nudge', result.stdout)
        self.stop_hook('DONE: delivered')
        self.assertEqual({key: self.reports()[-1]['retro'][key] for key in ('skipped', 'reason')},
                         dict(skipped=True, reason='only a typo nudge'))

    def test_skip_retro_at_done_with_retro_done(self):
        self.delivered_round()
        self.watch_log(self.nudge(time.time()))
        self.assertEqual(json.loads(self.stop_hook('DONE: delivered').stdout)['decision'], 'block')
        self.assertEqual(self.retro_done('--skip-retro', '--reason', 'user said no').returncode, 0)
        passed = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertNotIn('decision', passed)
        self.assertIn('本輪略過 retro：user said no', passed['systemMessage'])

    def test_force_unfinished_with_triggers_only_reminds_in_one_line(self):
        self.activate()
        self.open_item('#9')
        self.watch_log(self.nudge(time.time()))
        forced = self.deactivate('--force-unfinished', '--reason', 'user stopped the round')
        self.assertEqual(forced.returncode, 0, forced.stderr)
        [line] = [line for line in forced.stdout.splitlines() if 'retro' in line]
        self.assertEqual(line, 'LAT 提醒：本輪出過事（停住監控送過催促）但沒有 retro 紀錄；'
                               '強制結束或換班不擋。')

    def test_unreadable_watch_log_refuses_deactivate_but_force_and_handover_only_remind(self):
        self.delivered_round()
        (self.work / '.lat/watch/orch/nudges.jsonl').mkdir(parents=True)
        refused = self.deactivate()
        self.assertEqual(refused.returncode, 1)
        self.assertIn('本輪 retro 觸發條件讀不出，拒絕停用', refused.stderr)
        self.assertIn('--skip-retro', refused.stderr)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        handover = self.deactivate('--successor', 'next-orch')
        self.assertEqual(handover.returncode, 0, handover.stderr)
        self.assertIn('LAT 提醒：本輪 retro 觸發條件讀不出', handover.stdout)

    def test_deactivate_refuses_unfinished_ledger_and_force_keeps_reason(self):
        self.activate()
        self.open_item('#9')
        refused = self.deactivate()
        self.assertEqual(refused.returncode, 1)
        self.assertIn('拒絕停用', refused.stderr)
        self.assertIn('item 1 (#9 impl): not closed: assigned', refused.stderr)
        self.assertIn('--force-unfinished', refused.stderr)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        self.assertTrue((self.work / '.lat/watch' / f'{SESSION}.pid').exists())
        for extra in (('--force-unfinished',), ('--force-unfinished', '--reason', '  '),
                      ('--reason', 'why')):
            with self.subTest(extra=extra):
                self.assertEqual(self.deactivate(*extra).returncode, 1)
                self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        forced = self.deactivate('--force-unfinished', '--reason', 'user stopped the round')
        self.assertEqual(forced.returncode, 0, forced.stderr)
        self.assertIn('工作總表歷史', forced.stdout)
        ledger = json.loads(self.ledger_path().read_text())
        self.assertEqual({key: ledger['history'][-1][key] for key in ('action', 'by', 'reason')},
                         dict(action='force-unfinished', by='orch', reason='user stopped the round'))
        self.ledger('show')  # still sealed and readable
        record = json.loads(self.record.read_text())
        self.assertEqual(record['status'], 'ended')
        self.assertEqual(record['force_unfinished_saved_in'], 'ledger')
        self.assert_silent(self.stop_hook('DONE: stopped early'))
        final = self.reports()[-1]
        self.assertTrue(final['final'])
        self.assertEqual(final['force_unfinished_reason'], 'user stopped the round')
        self.assertEqual(final['force_unfinished_saved_in'], 'ledger')
        self.assertIn('item 1 (#9 impl)', final['force_unfinished_check'])

    def test_deactivate_passes_a_closed_ledger_without_force_fields(self):
        self.activate()
        self.close_item(self.open_item())
        self.exempt_qa()
        result = self.deactivate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('force_unfinished_reason', json.loads(self.record.read_text()))
        self.assert_silent(self.stop_hook('DONE: delivered'))
        self.assertNotIn('force_unfinished_reason', self.reports()[-1])

    def test_deactivate_with_broken_ledger_repairs_first_and_forces_only_without_journal(self):
        self.activate()
        self.open_item()
        self.ledger_path().write_text('broken\n')
        for extra in ((), ('--force-unfinished', '--reason', 'gone')):
            with self.subTest(extra=extra):
                refused = self.deactivate(*extra)
                self.assertEqual(refused.returncode, 1)
                self.assertIn('repair --ledger', refused.stderr)
                self.assertIn('--from-journal', refused.stderr)
                self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        journal = self.ledger_path().with_name(self.ledger_path().name + '.journal.jsonl')
        journal.write_text('also broken\n')
        forced = self.deactivate('--force-unfinished', '--reason', 'ledger lost')
        self.assertEqual(forced.returncode, 0, forced.stderr)
        self.assertIn('session 紀錄', forced.stdout)
        self.assertEqual(self.ledger_path().read_text(), 'broken\n')
        record = json.loads(self.record.read_text())
        self.assertEqual((record['force_unfinished_reason'], record['force_unfinished_saved_in']),
                         ('ledger lost', 'session'))
        self.assert_silent(self.stop_hook('DONE: stopped'))
        final = self.reports()[-1]
        self.assertTrue(final['final'])
        self.assertEqual((final['force_unfinished_reason'], final['force_unfinished_saved_in']),
                         ('ledger lost', 'session'))
    def test_done_stop_and_deactivate_recheck_evidence_removed_after_closing(self):
        self.activate()
        item = self.open_item('#6')
        self.close_item(item)
        report = self.root / f'report-{item}.md'
        report.unlink()
        output = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertEqual(output['decision'], 'block')
        self.assertIn(f'item 1 (#6 impl): file {report}: does not exist', output['reason'])
        refused = self.deactivate()
        self.assertEqual(refused.returncode, 1)
        self.assertIn(f'file {report}: does not exist', refused.stderr)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')

    def test_hand_edited_ledger_asks_for_a_reseal_not_a_rebuild(self):
        self.activate()
        self.open_item()
        ledger = json.loads(self.ledger_path().read_text())
        ledger['items'][0]['ticket'] = '#edited'
        self.ledger_path().write_text(json.dumps(ledger))
        journal = self.ledger_path().with_name(self.ledger_path().name + '.journal.jsonl')
        journal.unlink()  # a reseal keeps the edit, so a lost journal does not allow force
        output = json.loads(self.stop_hook('DONE: delivered').stdout)
        self.assertIn('seal mismatch', output['reason'])
        self.assertIn(f'repair --ledger {self.ledger_path()} --reason', output['reason'])
        for extra in ((), ('--force-unfinished', '--reason', 'edited')):
            with self.subTest(extra=extra):
                refused = self.deactivate(*extra)
                self.assertEqual(refused.returncode, 1)
                self.assertIn(f'repair --ledger {self.ledger_path()} --reason', refused.stderr)
                self.assertNotIn('--from-journal`', refused.stderr)
                self.assertEqual(json.loads(self.record.read_text())['status'], 'active')

    def test_deleted_ledger_is_rebuilt_from_journal_before_deactivate(self):
        self.activate()
        self.open_item()
        self.ledger_path().unlink()
        refused = self.deactivate('--force-unfinished', '--reason', 'gone')
        self.assertEqual(refused.returncode, 1)
        self.assertIn('ledger missing', refused.stderr)
        self.assertIn('repair --ledger', refused.stderr)
        self.assertIn('--from-journal --reason', refused.stderr)
        self.ledger_path().with_name(self.ledger_path().name + '.journal.jsonl').unlink()
        self.assertEqual(self.deactivate().returncode, 1)
        forced = self.deactivate('--force-unfinished', '--reason', 'ledger and journal lost')
        self.assertEqual(forced.returncode, 0, forced.stderr)
        self.assertEqual(json.loads(self.record.read_text())['force_unfinished_saved_in'], 'session')
        self.assertFalse(self.ledger_path().exists())
    def test_recovery_ledger_error_stays_within_the_limit_and_keeps_the_hint(self):
        spec = importlib.util.spec_from_file_location('lat_session_limit', SCRIPT)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        failure = SimpleNamespace(returncode=1, stdout='',
                                  stderr='x' * 20_000 + ' rebuild it with repair --from-journal')
        with patch.object(helper, 'ledger_cli', return_value=failure):
            context = helper.ledger_context(
                dict(client='claude', ledger_path=str(self.ledger_path())), 'p' * 9_000)
        self.assertLessEqual(len(context), 9_800)
        self.assertIn('repair --from-journal', context)
        self.assertTrue(context.endswith('never recreate it by hand.'))

    # The goal draft the board's "開啟無人模式" form starts from (#624) ----------------------

    def draft(self, goal='修好登入頁', *done):
        # The real tool finds the session's state through Git; the test workspace's .git is empty.
        subprocess.run(['git', 'init', '-q', str(self.work)], check=True, capture_output=True)
        result = subprocess.run(
            [sys.executable, str(SKILL / 'scripts/lat-unattended.py'), 'draft', '--workspace',
             str(self.work), '--goal', goal, *[part for item in (done or ('能登入',))
                                                for part in ('--done', item)]],
            text=True, capture_output=True, cwd=self.work,
            env=self.cli_environment(extra_env=self.unattended_env()))
        self.assertEqual(result.returncode, 0, result.stderr)

    def draft_held(self, result):
        output = json.loads(result.stdout)
        self.assertEqual(output['decision'], 'block')
        return output['reason']

    def test_activate_reminds_to_write_the_goal_draft_with_the_full_command(self):
        for mode, label in ((None, '人工確認'), ('unattended', '無人模式')):
            with self.subTest(mode=mode):
                result = self.activate_with(mode)
                self.assertIn(f'本輪模式：{label}', result.stdout)
                self.assertIn('目標草稿：還沒有', result.stdout)
                self.assertIn(f'{SKILL / "scripts/lat-unattended.py"} draft --workspace '
                              f"{self.work} --goal '<目標>' --done '<條件一>'", result.stdout)
                self.assertEqual(self.cli('deactivate', '--workspace', self.work,
                                          extra_env=self.unattended_env()).returncode, 0)

    OLD = '2020-01-01T00:00:00+00:00'
    REPO = 'ouob-tw/LoopAgentTeams-work'

    def with_tracker(self):
        doc = self.work / 'docs/agents/issue-tracker.md'
        doc.parent.mkdir(parents=True, exist_ok=True)
        doc.write_text(f'gh issue view 1 -R `{self.REPO}`\n')

    def grant_with_draft(self, goal, *done):
        """A grant in effect and an old draft, so every row added next is after the draft."""
        self.activate(draft=False)
        self.declare_wait()
        self.open_grant()
        self.assertEqual(self.unattended_status()['state'], 'active')
        path = self.seed_draft(at=self.OLD)
        path.write_text(json.dumps(dict(goal=goal, done=list(done), at=self.OLD)))

    def add_row(self, ticket):
        return self.ledger('add', '--ticket', ticket, '--stage', 'impl', '--evidence',
                           'file').strip()

    def test_manual_mode_without_a_draft_gets_one_note_and_no_hold(self):
        self.activate(draft=False)
        self.declare_wait()
        for kwargs in ({}, {'stop_hook_active': True}):
            released = json.loads(self.stop_hook('Plain message', **kwargs).stdout)
            self.assertNotIn('decision', released)
            self.assertEqual(released['systemMessage'].count('本輪還沒有可用的目標草稿'), 1)
            self.assertIn(f"lat-unattended.py draft --workspace {self.work} --goal '<目標>'",
                          released['systemMessage'])
            self.assertNotIn('本回合已繼續過', released['systemMessage'])
        # An unusable draft counts as none; a usable one silences the note.
        self.seed_draft(at='not a time')
        self.assertIn('可用的目標草稿', json.loads(self.stop_hook('Plain message').stdout)['systemMessage'])
        self.draft('修好登入頁', '能登入', '有測試')
        self.assert_silent(self.stop_hook('Plain message'))
        self.assert_silent(self.stop_hook('Done\nNO REPLY: waiting'))
        # What the board's form reads to prefill.
        self.assertEqual({key: self.unattended_status()['draft'][key] for key in ('goal', 'done')},
                         dict(goal='修好登入頁', done=['能登入', '有測試']))

    def test_manual_mode_stale_draft_is_neither_held_nor_mentioned(self):
        self.activate(draft=False)
        self.declare_wait()
        self.seed_draft(at=self.OLD)
        self.add_row('#1')
        self.add_row('#2')
        self.assert_silent(self.stop_hook('Plain message'))
        self.assert_silent(self.stop_hook('Plain message', stop_hook_active=True))

    def test_a_pending_goal_round_is_manual_for_the_draft_check(self):
        self.activate_with('unattended')
        self.declare_wait()
        self.assertEqual(self.unattended_status()['state'], 'pending-goal')
        self.seed_draft(at=self.OLD)
        self.add_row('#1')
        self.assert_silent(self.stop_hook('Plain message'))  # stale draft: no hold, no note
        self.seed_draft(at='not a time')
        released = json.loads(self.stop_hook('Plain message').stdout)
        self.assertNotIn('decision', released)
        self.assertIn('本輪還沒有可用的目標草稿', released['systemMessage'])

    def test_grant_cjk_prose_next_to_a_qualified_ticket_still_covers(self):
        self.with_tracker()
        self.grant_with_draft(f'修好{self.REPO}#12', f'完成other/repo#13，並收#14')
        for ticket in (f'{self.REPO}#12', '#12', 'other/repo#13', '#14'):
            self.add_row(ticket)
        self.assert_silent(self.stop_hook('Plain message'))

    def test_no_draft_hold_while_a_grant_is_in_effect(self):
        self.activate(draft=False)
        self.declare_wait()
        self.open_grant()
        self.assertEqual(self.unattended_status()['state'], 'active')
        self.assert_silent(self.stop_hook('Plain message'))
        self.seed_draft(at='not a time')  # an unreadable draft is no draft either
        self.add_row('#1')
        self.assert_silent(self.stop_hook('Plain message'))

    def test_grant_holds_once_for_uncovered_rows_then_warns(self):
        self.grant_with_draft('修好登入頁 #5', '能登入')
        covered = self.add_row('#5')
        row = self.add_row('#7')
        text_row = self.add_row('另一件事')
        held = self.draft_held(self.stop_hook('Plain message'))
        self.assertIn(f'第 {row} 列（票：#7）', held)
        self.assertIn(f'第 {text_row} 列（票：另一件事）', held)
        self.assertNotIn(f'第 {covered} 列', held)
        self.assertIn(f"lat-unattended.py draft --workspace {self.work} --goal '<目標>'", held)
        self.assertNotIn('照原內容重寫', held)
        released = json.loads(self.stop_hook('Plain message', stop_hook_active=True).stdout)
        self.assertNotIn('decision', released)
        self.assertIn('本回合已繼續過，不再攔下', released['systemMessage'])
        # Naming them in the draft ends it (new draft is newer than the rows).
        self.past_last_row_second()
        self.draft('修好登入頁 #5 #7', '能登入', '另一件事')
        self.assert_silent(self.stop_hook('Plain message'))

    def test_grant_covered_rows_do_not_hold(self):
        self.with_tracker()
        self.grant_with_draft('收 #12', f'{self.REPO}#13 完成', '文字票 要有')
        for ticket in ('#12', f'{self.REPO}#12', '13', f'{self.REPO}#13', '#12, #13', '文字票'):
            self.add_row(ticket)
        self.assert_silent(self.stop_hook('Plain message'))

    def test_grant_a_longer_number_or_other_repo_does_not_cover(self):
        self.with_tracker()
        self.grant_with_draft('收 #120', f'other/repo#12 完成', '文字票')
        longer = self.add_row('#12')
        other = self.add_row(f'{self.REPO}#12')
        partial = self.add_row('#120, #121')
        near = self.add_row('文字票據')
        held = self.draft_held(self.stop_hook('Plain message'))
        for row in (longer, other, partial, near):
            self.assertIn(f'第 {row} 列', held)

    def test_a_row_added_in_the_same_second_as_the_draft_is_not_missed(self):
        self.activate(draft=False)
        self.declare_wait()
        self.open_grant()
        row = self.add_row('#1')
        # The draft was written later in the same whole second the row's time shows.
        self.seed_draft(at=self.last_row_added_at().replace(microsecond=900000).isoformat())
        self.assertIn(f'第 {row} 列', self.draft_held(self.stop_hook('Plain message')))

    def last_row_added_at(self):
        item = json.loads(self.ledger_path().read_text())['items'][-1]
        return datetime.fromisoformat(item['history'][0]['at'].replace('Z', '+00:00'))

    def past_last_row_second(self):
        """Wait out the second the last ledger row was added in: a draft written in that same
        second still counts the row as new."""
        while datetime.now(timezone.utc).replace(microsecond=0) <= self.last_row_added_at():
            time.sleep(0.05)

    def test_draft_check_leaves_other_roles_and_sessions_without_a_record_alone(self):
        self.declare_wait()
        self.assert_silent(self.stop_hook('Plain message'))
        self.activate(draft=False)
        record = json.loads(self.record.read_text())
        self.record.write_text(json.dumps(dict(record, role='executor')))
        self.assert_silent(self.stop_hook('Plain message'))
        self.assertFalse((self.work / '.lat/unattended').exists())

class ListActiveTests(unittest.TestCase):
    """list --active: records are checked against a fake `hcom list --json` file."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.work = self.root / 'work'
        (self.work / '.git').mkdir(parents=True)

    def cli(self, *args, extra_env=None):
        env = dict(os.environ, **(extra_env or {}))
        return subprocess.run([sys.executable, str(SCRIPT), *map(str, args)], text=True,
                              capture_output=True, env=env, cwd=self.work)

    def write_record(self, sid, **fields):
        record = dict(dict(client='codex', session_id=sid, role='orchestrator', status='active',
                           workspace=str(self.work), hcom_name='orch'), **fields)
        path = self.work / '.lat/sessions' / f'{sid}.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record))
        return path

    def list_active(self, agents, *args):
        listing = self.root / 'hcom-list.json'
        listing.write_text(json.dumps(agents))
        return self.cli('list', '--active', '--workspace', self.work, *args,
                        extra_env=dict(LAT_SESSION_HCOM_LIST=str(listing)))

    def test_running_agents_are_listed_and_missing_ones_marked_stale(self):
        self.write_record(SESSION, hcom_name='alpha-gafe', client='claude')
        self.write_record(OTHER, hcom_name='beta-lepe')
        result = self.list_active([dict(name='alpha-gafe', base_name='gafe')])
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = {line.split()[0]: line for line in result.stdout.splitlines()}
        self.assertNotIn('紀錄過期', lines['alpha-gafe'])
        self.assertIn('claude', lines['alpha-gafe'])
        self.assertIn(str(self.work), lines['alpha-gafe'])
        self.assertIn('紀錄過期', lines['beta-lepe'])

    def test_a_record_naming_the_base_name_counts_as_running(self):
        self.write_record(SESSION, hcom_name='gafe')
        result = self.list_active([dict(name='alpha-gafe', base_name='gafe')])
        self.assertNotIn('紀錄過期', result.stdout)

    def test_ended_records_are_not_listed(self):
        path = self.write_record(SESSION, hcom_name='alpha-gafe')
        record = json.loads(path.read_text())
        record['status'] = 'ended'
        path.write_text(json.dumps(record))
        result = self.list_active([])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('alpha-gafe', result.stdout)

    def test_a_start_time_is_shown_when_the_record_has_one(self):
        self.write_record(SESSION, hcom_name='alpha-gafe', started_at_utc='2026-10-25T01:02:00+00:00')
        result = self.list_active([dict(name='alpha-gafe')])
        self.assertIn(datetime(2026, 10, 25, 1, 2, tzinfo=timezone.utc).astimezone()
                      .strftime('%Y-%m-%d %H:%M'), result.stdout)

    def local(self, text):
        return datetime.fromisoformat(text).astimezone().strftime('%Y-%m-%d %H:%M')

    def test_a_record_without_a_start_uses_the_round_ledger_creation_time(self):
        ledger = self.root / 'ledger.json'
        ledger.write_text(json.dumps(dict(created_at='2026-10-20T05:06:07Z')))
        self.write_record(SESSION, hcom_name='alpha-gafe', ledger_path=str(ledger))
        result = self.list_active([dict(name='alpha-gafe')])
        self.assertIn(self.local('2026-10-20T05:06:07+00:00'), result.stdout)
        self.assertNotIn('紀錄最後更新', result.stdout)

    def test_the_record_start_wins_over_the_ledger_creation_time(self):
        ledger = self.root / 'ledger.json'
        ledger.write_text(json.dumps(dict(created_at='2026-10-20T05:06:07Z')))
        self.write_record(SESSION, hcom_name='alpha-gafe', ledger_path=str(ledger),
                          started_at_utc='2026-10-25T01:02:00+00:00')
        result = self.list_active([dict(name='alpha-gafe')])
        self.assertIn(self.local('2026-10-25T01:02:00+00:00'), result.stdout)
        self.assertNotIn(self.local('2026-10-20T05:06:07+00:00'), result.stdout)

    def test_an_invalid_start_falls_through_to_the_next_source(self):
        ledger = self.root / 'ledger.json'
        ledger.write_text(json.dumps(dict(created_at='2026-10-20T05:06:07Z')))
        self.write_record(SESSION, hcom_name='alpha-gafe', ledger_path=str(ledger),
                          started_at_utc='garbage')
        result = self.list_active([dict(name='alpha-gafe')])
        self.assertIn(self.local('2026-10-20T05:06:07+00:00'), result.stdout)
        ledger.write_text(json.dumps(dict(created_at='invalid')))
        result = self.list_active([dict(name='alpha-gafe')])
        self.assertIn('（紀錄最後更新）', result.stdout)
        self.assertNotIn('不明', result.stdout)

    def test_with_no_start_and_no_usable_ledger_the_file_time_is_labelled(self):
        for ledger_path in (None, str(self.root / 'missing.json')):
            with self.subTest(ledger_path=ledger_path):
                fields = dict(ledger_path=ledger_path) if ledger_path else {}
                self.write_record(SESSION, hcom_name='alpha-gafe', **fields)
                result = self.list_active([dict(name='alpha-gafe')])
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('（紀錄最後更新）', result.stdout)

    def test_a_record_without_an_hcom_name_cannot_be_checked(self):
        path = self.write_record(SESSION)
        record = json.loads(path.read_text())
        del record['hcom_name']
        path.write_text(json.dumps(record))
        result = self.list_active([])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('無法核對', result.stdout)
        self.assertNotIn('紀錄過期', result.stdout)

    def test_an_unreadable_hcom_list_fails_instead_of_marking_everything_stale(self):
        self.write_record(SESSION, hcom_name='alpha-gafe')
        listing = self.root / 'bad.json'
        listing.write_text('not json')
        result = self.cli('list', '--active', '--workspace', self.work,
                          extra_env=dict(LAT_SESSION_HCOM_LIST=str(listing)))
        self.assertEqual(result.returncode, 1)
        self.assertNotIn('紀錄過期', result.stdout)
        self.assertIn('HCOM', result.stderr)

    def test_no_active_records(self):
        result = self.list_active([])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('沒有現役', result.stdout)

    def test_a_legacy_record_in_a_linked_worktree_is_listed_once(self):
        main = self.root / 'main'
        subprocess.run(['git', 'init', '-q', str(main)], check=True)
        subprocess.run(['git', '-C', str(main), '-c', 'user.name=t', '-c', 'user.email=t@t',
                        'commit', '-q', '--allow-empty', '-m', 'x'], check=True)
        linked = self.root / 'linked'
        subprocess.run(['git', '-C', str(main), 'worktree', 'add', '-q', str(linked)], check=True)
        for directory, name in ((linked, 'legacy-only'), (linked, 'both'), (main, 'both')):
            path = directory / '.lat/sessions' / f'{name}.json'
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(dict(client='codex', status='active', workspace=str(linked),
                                            hcom_name=f'{name}-{directory.name}')))
        listing = self.root / 'hcom-list.json'
        listing.write_text('[]')
        result = subprocess.run([sys.executable, str(SCRIPT), 'list', '--active', '--workspace', linked],
                                text=True, capture_output=True, cwd=linked,
                                env=dict(os.environ, LAT_SESSION_HCOM_LIST=str(listing)))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('legacy-only-linked', result.stdout)
        self.assertIn('both-main', result.stdout)
        self.assertNotIn('both-linked', result.stdout)

    def test_records_are_read_only(self):
        path = self.write_record(SESSION, hcom_name='alpha-gafe')
        before = path.read_bytes()
        self.list_active([])
        self.assertEqual(path.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
