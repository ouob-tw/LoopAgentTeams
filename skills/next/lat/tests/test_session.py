"""CLI cases adapted from local/lat/tests/test_lat_session.py. No host hooks."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SKILL = Path(__file__).resolve().parents[1]
CLI = SKILL / 'scripts/lat.py'


class Session(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat895-')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, PATH=os.environ['PATH'],
                        CODEX_THREAD_ID='session1', CLAUDE_CODE_SESSION_ID='session1')
        self.legacy = self.home / '.agents/skills/lat/scripts/lat-session.py'
        self.legacy.parent.mkdir(parents=True)
        # A sentinel proves exact forwarding even when v1 would be silent.
        self.legacy.write_text('import sys\nprint("legacy", *sys.argv[1:], sys.stdin.read())\n')
        self.state = self.home / '.lat/v2'

    def cli(self, *args, data=''):
        return subprocess.run([sys.executable, CLI, 'session', *args], env=self.env,
                              cwd=self.home, input=data, text=True, capture_output=True,
                              check=True).stdout

    def stop(self, message, client='codex'):
        data = json.dumps(dict(hook_event_name='Stop', session_id='session1',
                               cwd=str(self.home), last_assistant_message=message))
        return self.cli('hook', '--client', client, data=data)

    def assert_legacy(self, client='codex'):
        data = json.dumps(dict(hook_event_name='Stop', session_id='session1',
                               cwd=str(self.home), last_assistant_message='hello'))
        self.assertEqual(self.stop('hello', client), f'legacy hook --client {client} {data}\n')

    def test_versions_and_deactivation(self):
        self.assert_legacy()
        old = self.home / '.lat/sessions/session1.json'
        old.parent.mkdir(parents=True)
        old.write_text('{"client":"codex","status":"active","session_id":"session1"}')
        self.assert_legacy()
        self.cli('activate')
        record, = (self.home / 'lat2/sessions').glob('*.json')
        self.assertEqual(json.loads(record.read_text())['version'], 2)
        self.assertEqual(self.stop('DONE: ok'), '')
        self.assert_legacy('claude')
        self.cli('deactivate')
        self.assert_legacy()
        self.assertEqual(json.loads(old.read_text())['status'], 'active')

    def blocked(self, message):
        self.assertEqual(json.loads(self.stop(message))['decision'], 'block')

    def test_last_nonblank_line_and_pending_revision(self):
        self.cli('activate')
        for text in ('', 'DONE: ok\nmore', 'HELP: D1 r1', 'DECIDE:', 'DECIDE: D1 r1'):
            self.blocked(text)
        self.assertEqual(self.stop('NO REPLY: example\nDONE: ok\n \n'), '')
        decision = self.state / 'decisions/D1.md'
        decision.parent.mkdir(parents=True)
        for status, sid in [('approved', 'session1'), ('pending', 'other'), ('pending', 'session1')]:
            decision.write_text(f'- status: {status}\n- session: {sid}\n- version: r1\n')
            if sid == 'session1' and status == 'pending':
                self.assertEqual(self.stop('DECIDE: D1 r1'), '')
                self.blocked('DECIDE: D1 r2')
                self.blocked('DECIDE: D1 r1, D2 r1')
                self.blocked('DECIDE: D1 r1, D2')
                decision.with_name('D2.md').write_text(decision.read_text())
                self.assertEqual(self.stop('DECIDE: D1 r1, D2 r1'), '')
            else:
                self.blocked('DECIDE: D1 r1')

    def test_no_reply_needs_active_wait_or_alarm(self):
        self.cli('activate')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True)
        self.blocked('NO REPLY: waiting')
        for extra in [dict(active=False, kind='agent', target='qa'), dict(kind='alarm', due_at=1),
                      dict(), dict(kind='agent', target='qa'), dict(kind='alarm', due_at=9e12)]:
            wait.write_text(json.dumps({'active': True, **extra}))
            if extra.get('due_at') == 9e12 or extra == dict(kind='agent', target='qa'):
                self.assertEqual(self.stop('NO REPLY: waiting'), '')
            else:
                self.blocked('NO REPLY: waiting')

    def test_install_migrates_once_and_preserves_other_handlers(self):
        for client, config in [('claude', '.claude/settings.json'), ('codex', '.codex/hooks.json')]:
            path = self.home / config
            path.parent.mkdir()
            other = dict(type='command', command='echo third-party')
            legacy = f'uv run --no-project python {self.legacy} hook'
            if client == 'claude':
                legacy += ' --client claude'
            group = dict(hooks=[dict(type='command', command=legacy), other])
            path.write_text(json.dumps(dict(keep=True, hooks=dict(Stop=[group]))))
            self.cli('install', '--client', client)
            first = path.read_bytes()
            self.cli('install', '--client', client)
            self.assertEqual(first, path.read_bytes())
            config = json.loads(first)
            self.assertTrue(config['keep'])
            self.assertEqual(len(config['hooks']), 5)
            stop, = config['hooks']['Stop']
            router, preserved = stop['hooks']
            self.assertEqual(preserved, other)
            self.assertIn(f'{CLI} session hook --client {client}', router['command'])


class Skill(unittest.TestCase):
    def test_offline_character_budget(self):
        text = (SKILL / 'SKILL.md').read_text()
        self.assertIn('\nname: lat2\n', text)
        self.assertLessEqual(len(text), 4000)

    def test_help_lists_session_actions(self):
        for args in [[], ['session']]:
            help_text = subprocess.check_output([sys.executable, CLI, *args, '--help'], text=True)
            for name in ('activate', 'deactivate', 'install', 'hook'):
                self.assertIn(name, help_text)
