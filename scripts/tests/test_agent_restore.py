import importlib.machinery
import importlib.util
from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'lat-agent-restore'
loader = importlib.machinery.SourceFileLoader('agent_restore', str(SCRIPT))
spec = importlib.util.spec_from_loader(loader.name, loader)
restore = importlib.util.module_from_spec(spec)
loader.exec_module(restore)
install_spec = importlib.util.spec_from_file_location('install_restore', SCRIPT.with_name('install-agent-restore.py'))
install = importlib.util.module_from_spec(install_spec)
install_spec.loader.exec_module(install)

HCOM = '/home/u/.hcom'
HCOM_CLAUDE = ['claude', '--dangerously-skip-permissions', '--model', 'claude-opus-5-5', '--effort', 'medium',
               '--plugin-dir', f'{HCOM}/plugin', '--settings', f'{HCOM}/claude/settings.json', '--', 'first prompt']
HCOM_CODEX = ['codex', '--dangerously-bypass-approvals-and-sandbox', '-c',
              'developer_instructions=You are in hcom. ' + 'x' * 9000, '-m', 'gpt-6.1', 'first prompt']


def plain(cwd, home=None, pane=None):
    """Prefix of a command that runs without any HCOM_* variable."""
    return (['lat-agent-restore', 'exec', '--cwd', cwd] + (['--pane', pane] if pane else [])
            + (['--set', home] if home else []) + ['--'])


def body(argv):
    """The command after the `lat-agent-restore exec|hcom` prefix."""
    return argv[next(i for i, a in enumerate(argv) if a in {'claude', 'codex', 'hcom'}):]


class BuildTests(unittest.TestCase):
    def test_claude_plain_resume_keeps_launch_options_and_drops_prompt_and_old_resume(self):
        args = ['--resume', 'old', '--continue', '--model', 'opus', '--permission-mode', 'plan',
                '--add-dir', '/a', '/b', '--', 'do it']
        argv = restore.build_plain('claude', args, 'S1', '/work', {'CLAUDE_CONFIG_DIR': '/cfg'})
        self.assertEqual(argv, plain('/work', 'CLAUDE_CONFIG_DIR=/cfg') + ['claude', '--resume', 'S1',
                                '--model', 'opus', '--permission-mode', 'plan', '--add-dir', '/a', '/b'])

    def test_claude_positional_prompt_without_separator_is_dropped(self):
        argv = restore.build_plain('claude', ['--dangerously-skip-permissions', 'fix the bug'], 'S1', '/w', {})
        self.assertEqual(body(argv), ['claude', '--resume', 'S1', '--dangerously-skip-permissions'])

    def test_non_bypass_launch_is_not_raised(self):
        argv = restore.build_plain('claude', ['--model', 'x'], 'S1', '/w', {})
        self.assertNotIn('--dangerously-skip-permissions', argv)
        self.assertNotIn('bypassPermissions', ' '.join(argv))

    def test_equals_and_attached_forms(self):
        argv = restore.build_plain('claude', ['--model=x', '-rold', '--resume=old2'], 'S1', '/w', {})
        self.assertEqual(body(argv), ['claude', '--resume', 'S1', '--model=x'])
        argv = restore.build_plain('codex', ['-mgpt', '-c=a=1', '-s', 'read-only', 'resume', 'old'], 'T', '/w', {})
        self.assertEqual(body(argv), ['codex', 'resume', 'T', '-mgpt', '-c=a=1', '-s', 'read-only'])

    def test_codex_plain_resume_with_home(self):
        args = ['-a', 'on-request', '-s', 'workspace-write', '-i', 'a.png', 'b.png', 'prompt words']
        argv = restore.build_plain('codex', args, 'T1', '/w', {'CODEX_HOME': '/acct'})
        self.assertEqual(argv, plain('/w', 'CODEX_HOME=/acct') + ['codex', 'resume', 'T1',
                                '-a', 'on-request', '-s', 'workspace-write'])

    def test_paused_hcom_client_resumes_without_hcom_settings_or_bootstrap(self):
        argv = restore.build_plain('claude', HCOM_CLAUDE[1:], 'S1', '/w', {}, hcom_dir=HCOM)
        self.assertEqual(body(argv), ['claude', '--resume', 'S1', '--dangerously-skip-permissions',
                                      '--model', 'claude-opus-5-5', '--effort', 'medium'])
        argv = restore.build_plain('codex', HCOM_CODEX[1:], 'T1', '/w', {}, hcom_dir=HCOM)
        self.assertEqual(body(argv), ['codex', 'resume', 'T1', '--dangerously-bypass-approvals-and-sandbox',
                                      '-m', 'gpt-6.1'])
        own = ['-c', 'developer_instructions=Answer briefly', '-c', 'mcp_servers.x.env={T="v"}', '--yolo']  # the user's own options stay
        self.assertEqual(body(restore.build_plain('codex', own, 'T1', '/w', {}, hcom_dir=HCOM))[3:], own)

    def test_hcom_resume_uses_name_and_directory(self):
        argv = restore.build_hcom('claude', HCOM_CLAUDE[1:], 'tugi', HCOM, '/w', {'CLAUDE_CONFIG_DIR': '/c'},
                                  ['--dangerously-skip-permissions'])
        self.assertEqual(argv, ['lat-agent-restore', 'hcom', '--cwd', '/w', '--set', f'HCOM_DIR={HCOM}',
                                '--set', 'CLAUDE_CONFIG_DIR=/c', '--',
                                'hcom', 'r', 'tugi', '--go', '--run-here', '--dir', '/w'])

    def test_adopted_hcom_session_forwards_original_options(self):
        argv = restore.build_hcom('claude', ['--dangerously-skip-permissions', 'hi'], 'luna', HCOM, '/w', {}, [])
        self.assertEqual(argv[-1], '--dangerously-skip-permissions')

    def test_skips(self):
        cases = [
            ('claude', ['--model', 'x'], None, 'session ID'),
            ('claude', ['--unknown-flag', 'x'], 'S', 'unknown claude option'),
            ('claude', ['-p', 'hi'], 'S', 'not an interactive'),
            ('claude', ['--model'], 'S', 'missing its value'),
            ('codex', ['app-server', '--listen', 'x'], 'S', 'not an interactive'),
            ('codex', ['--bogus'], 'S', 'unknown codex option'),
            ('codex', ['exec', 'hi'], 'S', 'not an interactive'),
            ('codex', ['-c', 'developer_instructions=' + 'x' * 9000], 'S', 'too long'),
            ('claude', ['--name', "it's"], 'S', 'apostrophe'),
        ]
        for client, args, session, reason in cases:
            with self.subTest(args=args[:2]), self.assertRaisesRegex(restore.Skip, reason):
                restore.build_plain(client, args, session, '/w', {})

    def test_validate_matches_herdr_limits(self):
        self.assertRaises(restore.Skip, restore.validate, ['env'] + ['x'] * 64)
        self.assertRaises(restore.Skip, restore.validate, ['env', 'a\nb'])
        self.assertRaises(restore.Skip, restore.validate, ['env', 'a\x85b'])  # C1 control
        self.assertRaises(restore.Skip, restore.validate, ['env', '\u00e9' * 4097])  # 8194 UTF-8 bytes
        self.assertEqual(restore.validate(['env', 'a']), ['env', 'a'])

    def test_empty_values_are_kept(self):
        argv = restore.build_plain('claude', ['--tools', '', '--system-prompt', '', '--permission-mode', 'plan'],
                                   'S1', '/w', {})
        self.assertEqual(body(argv)[3:], ['--tools', '', '--system-prompt', '', '--permission-mode', 'plan'])

    def test_explicit_session_from_command_line(self):
        uuid = '019b0f6e-1234-7abc-8def-0123456789ab'
        self.assertEqual(restore.explicit_session('claude', ['--session-id', uuid, '--model', 'x']), uuid)
        self.assertEqual(restore.explicit_session('codex', ['--remote', 'ws://h:1', 'resume', uuid]), uuid)
        self.assertIsNone(restore.explicit_session('codex', ['fork', uuid]))
        self.assertIsNone(restore.explicit_session('claude', ['--resume', 'name-not-uuid']))


class DiscoveryTests(unittest.TestCase):
    def test_client_args(self):
        self.assertEqual(restore.client_args(['/usr/bin/claude', '-c']), ('claude', ['-c']))
        self.assertEqual(restore.client_args(['node', '/x/bin/codex.js', 'resume']), ('codex', ['resume']))
        self.assertEqual(restore.client_args(['node', '/n/@anthropic-ai/claude-code/cli.js', '--model', 'x']),
                         ('claude', ['--model', 'x']))
        self.assertIsNone(restore.client_args(['bash']))

    def test_find_client_picks_interactive_agent_not_app_server(self):
        procs = {
            10: ['bash'],
            11: ['hcom', 'codex'],
            12: ['codex', 'app-server', '--listen', 'unix://x'],
            13: ['codex', '--yolo'],
            14: ['codex', '--yolo'],  # native child of the node wrapper: deeper, ignored
        }
        children = {10: [11], 11: [12, 13], 13: [14]}
        read = lambda pid: {'pid': pid, 'argv': procs[pid], 'env': {}, 'cwd': '/w', 'start': '1'}
        found = restore.find_client('codex', [10], children, read)
        self.assertEqual(found['pid'], 13)
        self.assertIsNone(restore.find_client('claude', [10], children, read))

    def test_rollout_session_from_open_file(self):
        with tempfile.TemporaryDirectory(prefix='issue847-proc-') as root:
            uuid = '019b0f6e-1234-7abc-8def-0123456789ab'
            os.makedirs(f'{root}/5/fd')
            os.makedirs(f'{root}/6/fd')
            os.symlink('/home/u/.codex/state_5.sqlite', f'{root}/5/fd/3')
            os.symlink(f'/home/u/.codex/sessions/2026/12/07/rollout-2026-12-07T09-00-00-{uuid}.jsonl', f'{root}/6/fd/9')
            self.assertEqual(restore.codex_rollout_session(5, {5: [6]}, root=root), uuid)
            self.assertIsNone(restore.codex_rollout_session(5, {}, root=root))

    def test_claude_transcript_lookup(self):
        with tempfile.TemporaryDirectory(prefix='issue847-claude-') as config:
            os.makedirs(f'{config}/projects/-w')
            self.assertFalse(restore.claude_transcript_exists('S1', {'CLAUDE_CONFIG_DIR': config}))
            Path(config, 'projects/-w/S1.jsonl').write_text('{}\n')
            self.assertTrue(restore.claude_transcript_exists('S1', {'CLAUDE_CONFIG_DIR': config}))

    def test_proc_info_keeps_empty_arguments(self):
        with tempfile.TemporaryDirectory(prefix='issue847-proc-') as root:
            os.makedirs(f'{root}/7')
            Path(root, '7/cmdline').write_bytes(b'claude\0--tools\0\0--model\0opus\0')
            Path(root, '7/environ').write_bytes(b'A=1\0')
            os.symlink('/w', f'{root}/7/cwd')
            Path(root, '7/stat').write_bytes(b'7 (\xff) S ' + b' '.join([b'1'] * 30))
            self.assertEqual(restore.proc_info(7, root=root)['argv'], ['claude', '--tools', '', '--model', 'opus'])
            self.assertEqual(restore.proc_children(root=root), {1: [7]})  # non-UTF-8 name is fine

    def test_claude_conversation_started(self):
        with tempfile.TemporaryDirectory(prefix='issue847-conv-') as config:
            client = {'args': ['--model', 'x'], 'env': {'CLAUDE_CONFIG_DIR': config}, 'cwd': '/w/a.b', 'start': '0'}
            with mock.patch.object(restore, 'proc_start_epoch', return_value=1000.0):
                self.assertFalse(restore.claude_conversation_started(client))  # no project folder yet
                folder = Path(config, 'projects', '-w-a-b')
                folder.mkdir(parents=True)
                old = folder / 'old.jsonl'
                old.write_text('{}\n')
                os.utime(old, (500, 500))
                self.assertFalse(restore.claude_conversation_started(client))  # only an older conversation
                os.utime(old, (2000, 2000))
                self.assertTrue(restore.claude_conversation_started(client))  # written since the process started
            self.assertTrue(restore.claude_conversation_started(dict(client, args=['--continue'])))
            with mock.patch.object(restore, 'proc_start_epoch', side_effect=ValueError):
                self.assertTrue(restore.claude_conversation_started(client))  # cannot tell: stay pending

    def test_proc_start_epoch(self):
        with tempfile.TemporaryDirectory(prefix='issue847-stat-') as root:
            Path(root, 'stat').write_text('cpu 1 2\nbtime 1000\n')
            self.assertEqual(restore.proc_start_epoch(str(5 * os.sysconf('SC_CLK_TCK')), root=root), 1005)

    def test_proc_info_reads_real_process(self):
        info = restore.proc_info(os.getpid())
        self.assertEqual(info['cwd'], os.getcwd())
        self.assertIn('PATH', info['env'])


class HcomTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue847-hcom-')
        self.addCleanup(self.temp.cleanup)
        self.dir = self.temp.name
        with closing(sqlite3.connect(Path(self.dir) / 'hcom.db')) as db:
            db.execute("CREATE TABLE instances (name TEXT PRIMARY KEY, session_id TEXT, tool TEXT, "
                       "status_context TEXT DEFAULT '', launch_args TEXT DEFAULT '')")
            db.execute("INSERT INTO instances VALUES ('tugi', 'S1', 'claude', '', '[\"--model\",\"x\"]')")
            db.execute("INSERT INTO instances VALUES ('bye', 'S2', 'claude', 'exit:closed', '')")
            db.commit()

    def test_member_by_env_name_or_session(self):
        env = {'HCOM_DIR': self.dir, 'HCOM_INSTANCE_NAME': 'tugi'}
        self.assertEqual(restore.hcom_member('claude', env, 'S1'), ('tugi', self.dir, ['--model', 'x'], 'S1'))
        self.assertEqual(restore.hcom_member('claude', {'HCOM_DIR': self.dir}, 'S1')[0], 'tugi')

    def test_not_member(self):
        base = {'HCOM_DIR': self.dir}
        self.assertIsNone(restore.hcom_member('codex', dict(base, HCOM_INSTANCE_NAME='tugi'), 'S1'))  # other tool
        self.assertIsNone(restore.hcom_member('claude', dict(base, HCOM_INSTANCE_NAME='tugi'), 'S9'))  # other session
        self.assertIsNone(restore.hcom_member('claude', dict(base, HCOM_INSTANCE_NAME='gone'), None))  # paused: row removed
        self.assertIsNone(restore.hcom_member('claude', dict(base, HCOM_INSTANCE_NAME='bye'), 'S2'))  # exiting
        self.assertIsNone(restore.hcom_member('claude', {'HCOM_DIR': '/nonexistent'}, 'S1'))


class FakeHerdr:
    def __init__(self, panes, info, refuse=None):
        self.panes_list, self.info, self.refuse, self.reports = panes, info, refuse, []
        self.path = '/fake'

    def panes(self):
        return self.panes_list

    def process_info(self, pane_id):
        return self.info[pane_id]

    def report(self, pane_id, agent, argv):
        # Herdr 0.9.5 validate_resume_argv, written out independently of the watcher's own check.
        assert argv and len(argv) <= 64 and sum(len(a.encode()) for a in argv) <= 8192, argv
        controls = lambda a: any(ord(c) < 32 or 127 <= ord(c) < 160 for c in a)  # Rust char::is_control
        assert not any("'" in a or controls(a) for a in argv), argv
        assert argv[0] and not argv[0].startswith('-') and all(c.isascii() and (c.isalnum() or c in '_-.')
                                                                for c in argv[0]), argv
        assert agent in ('claude', 'codex'), agent
        if self.refuse:
            raise restore.HerdrError(self.refuse, 'no')
        self.reports.append((pane_id, agent, argv))


class WatcherTests(unittest.TestCase):
    def setUp(self):
        self.procs = {
            100: {'argv': HCOM_CLAUDE, 'env': {'HCOM_INSTANCE_NAME': 'tugi', 'HCOM_DIR': HCOM}, 'cwd': '/w'},
            200: {'argv': ['codex', '--yolo'], 'env': {'CODEX_HOME': '/acct'}, 'cwd': '/x'},
        }
        self.read = lambda pid: dict(self.procs[pid], pid=pid, start='7') if pid in self.procs else None
        self.member = lambda client, env, session: ((env['HCOM_INSTANCE_NAME'], HCOM, ['--model'], session)
                                                    if env.get('HCOM_INSTANCE_NAME') else None)
        self.panes = [
            {'pane_id': 'w1:p1', 'agent': 'claude', 'agent_session': {'kind': 'id', 'agent': 'claude', 'value': 'S1'}},
            {'pane_id': 'w1:p2', 'agent': 'codex', 'agent_session': {'kind': 'id', 'agent': 'codex', 'value': 'T1'}},
            {'pane_id': 'w1:p3', 'agent': None},
        ]
        self.info = {'w1:p1': {'shell_pid': 1, 'foreground_processes': [{'pid': 100, 'name': 'claude'}]},
                     'w1:p2': {'shell_pid': 2, 'foreground_processes': []}}
        self.children = lambda: {2: [200]}

    def watcher(self, herdr, **kw):
        kw.setdefault('rollout', lambda pid, children: None)
        kw.setdefault('transcript', lambda session, env: True)
        kw.setdefault('member', self.member)
        kw.setdefault('conversation', lambda client: True)
        return restore.Watcher(herdr, read=self.read, children=self.children, **kw)

    def test_registers_hcom_and_plain_panes_once(self):
        herdr = FakeHerdr(self.panes, self.info)
        watcher = self.watcher(herdr)
        with mock.patch.object(restore, 'log'):
            self.assertEqual(watcher.scan(), 0)
            watcher.scan()
        self.assertEqual([r[0] for r in herdr.reports], ['w1:p1', 'w1:p2'])
        self.assertEqual(herdr.reports[0][2][-7:], ['hcom', 'r', 'tugi', '--go', '--run-here', '--dir', '/w'])
        self.assertEqual(herdr.reports[1][2], plain('/x', 'CODEX_HOME=/acct') + ['codex', 'resume', 'T1', '--yolo'])

    def test_reports_again_when_the_client_restarts_with_new_args(self):
        herdr = FakeHerdr(self.panes, self.info)
        watcher = self.watcher(herdr)
        with mock.patch.object(restore, 'log'):
            watcher.scan()
            self.procs[200] = dict(self.procs[200], argv=['codex', '-s', 'read-only'])
            watcher.scan()
        self.assertEqual(herdr.reports[-1][2][-2:], ['-s', 'read-only'])
        self.assertEqual(len(herdr.reports), 3)

    def test_board_pause_switches_to_plain_resume(self):
        herdr = FakeHerdr(self.panes[:1], self.info)
        watcher = self.watcher(herdr)
        with mock.patch.object(restore, 'log'):
            watcher.scan()
            watcher.member = lambda *a: None  # `hcom stop` removed the row
            watcher.scan()
        self.assertEqual(body(herdr.reports[-1][2])[:3], ['claude', '--resume', 'S1'])

    def test_pending_when_refused_or_session_unknown_or_exited(self):
        herdr = FakeHerdr(self.panes, self.info, refuse='resume_not_accepted')
        with mock.patch.object(restore, 'log'):
            self.assertEqual(self.watcher(herdr).scan(), 2)
        panes = [dict(self.panes[0], agent_session=None)]
        self.procs[100]['env'] = {}
        herdr = FakeHerdr(panes, self.info)
        with mock.patch.object(restore, 'log') as log:
            self.assertEqual(self.watcher(herdr).scan(), 1)
        self.assertEqual(herdr.reports, [])
        self.assertIn('session ID', log.call_args.kwargs['reason'])
        del self.procs[200]
        herdr = FakeHerdr(self.panes[1:2], self.info)
        with mock.patch.object(restore, 'log'):
            self.assertEqual(self.watcher(herdr).scan(), 1)
        self.assertEqual(herdr.reports, [])

    def test_turnless_clients_restart_fresh_with_same_options(self):
        self.procs[100]['env'] = {}
        herdr = FakeHerdr([self.panes[0], dict(self.panes[1], agent_session=None)], self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr, transcript=lambda session, env: False).scan()
        self.assertEqual(body(herdr.reports[0][2]), ['claude', '--session-id', 'S1'] + HCOM_CLAUDE[1:-2])  # no prompt
        self.assertEqual(herdr.reports[1][2], plain('/x', 'CODEX_HOME=/acct', pane='w1:p2') + ['codex', '--yolo'])

    def test_turnless_claude_without_reported_id_starts_fresh(self):
        self.procs[100]['env'] = {}
        herdr = FakeHerdr([dict(self.panes[0], agent_session=None)], self.info)
        with mock.patch.object(restore, 'log'):
            self.assertEqual(self.watcher(herdr, conversation=lambda client: False).scan(), 0)
        self.assertEqual(herdr.reports[0][2], plain('/w', pane='w1:p1') + ['claude'] + HCOM_CLAUDE[1:-2])

    def test_two_identical_fresh_panes_get_distinct_commands(self):
        self.procs[300] = dict(self.procs[200])
        self.info['w1:p4'] = {'shell_pid': 3, 'foreground_processes': []}
        self.children = lambda: {2: [200], 3: [300]}
        panes = [dict(self.panes[1], agent_session=None), {'pane_id': 'w1:p4', 'agent': 'codex', 'agent_session': None}]
        herdr = FakeHerdr(panes, self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr).scan()
        self.assertNotEqual(herdr.reports[0][2], herdr.reports[1][2])

    def test_hcom_agent_without_first_turn_restarts_plainly(self):
        herdr = FakeHerdr(self.panes[:1], self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr, transcript=lambda session, env: False).scan()
        argv = herdr.reports[0][2]
        self.assertEqual(body(argv), ['claude', '--session-id', 'S1', '--dangerously-skip-permissions',
                                      '--model', 'claude-opus-5-5', '--effort', 'medium'])
        self.assertEqual(argv[:2], ['lat-agent-restore', 'exec'])

    def test_hcom_row_without_session_stays_pending(self):
        herdr = FakeHerdr(self.panes[:1], self.info)
        member = lambda client, env, session: ('tugi', HCOM, ['--model'], None)
        with mock.patch.object(restore, 'log'):
            self.assertEqual(self.watcher(herdr, member=member).scan(), 1)
        self.assertEqual(herdr.reports, [])

    def test_remote_codex_without_session_is_not_treated_as_fresh(self):
        self.procs[200] = dict(self.procs[200], argv=['codex', '--remote', 'ws://h:1'])
        herdr = FakeHerdr([dict(self.panes[1], agent_session=None)], self.info)
        with mock.patch.object(restore, 'log'):
            self.assertEqual(self.watcher(herdr).scan(), 1)
        self.assertEqual(herdr.reports, [])

    def test_log_carries_no_command(self):
        self.procs[200] = dict(self.procs[200], argv=['codex', '-c', 'model="private-value"'])
        herdr = FakeHerdr(self.panes[1:2], self.info)
        with mock.patch.object(restore, 'log') as log:
            self.watcher(herdr).scan()
        self.assertNotIn('private-value', repr(log.call_args_list))

    def test_log_uses_hcom_name_from_hcom_not_argv(self):
        self.procs[300] = {'argv': ['claude', '--name', 'hcom', '--append-system-prompt', 'PRIVATE_MARKER'],
                           'env': {}, 'cwd': '/y'}
        self.info['w1:p5'] = {'shell_pid': 3, 'foreground_processes': []}
        self.children = lambda: {2: [200], 3: [300]}
        panes = [{'pane_id': 'w1:p5', 'agent': 'claude', 'agent_session': {'kind': 'id', 'agent': 'claude', 'value': 'S5'}},
                 self.panes[1]]
        herdr = FakeHerdr(panes, self.info)
        with mock.patch.object(restore, 'log') as log:
            self.watcher(herdr).scan()
        self.assertNotIn('PRIVATE_MARKER', repr(log.call_args_list))
        self.assertEqual(len(herdr.reports), 2)  # the later pane still registers
        self.assertEqual(log.call_args_list[0].kwargs['hcom'], None)

    def test_codex_open_rollout_beats_launch_uuid_and_herdr_session(self):
        uuid_a = '019b0f6e-1234-7abc-8def-0123456789ab'
        self.procs[200] = dict(self.procs[200], argv=['codex', 'resume', uuid_a])
        herdr = FakeHerdr(self.panes[1:2], self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr, rollout=lambda pid, children: 'B-current').scan()
        self.assertEqual(body(herdr.reports[0][2])[:3], ['codex', 'resume', 'B-current'])

    def test_codex_session_from_open_rollout_and_wrong_herdr_label(self):
        panes = [{'pane_id': 'w1:p2', 'agent': 'claude', 'agent_session': None}]  # Herdr mislabels node codex
        herdr = FakeHerdr(panes, self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr, rollout=lambda pid, children: 'T7').scan()
        self.assertEqual(herdr.reports, [('w1:p2', 'claude', plain('/x', 'CODEX_HOME=/acct') + ['codex',
                                                              'resume', 'T7', '--yolo'])])

    def test_skip_is_logged_once_per_reason(self):
        self.procs[100]['env'] = {}
        herdr = FakeHerdr([dict(self.panes[0], agent_session=None)], self.info)
        watcher = self.watcher(herdr)
        with mock.patch.object(restore, 'log') as log:
            watcher.scan()
            watcher.scan()
        self.assertEqual(log.call_count, 1)

    def test_dry_run_does_not_report(self):
        herdr = FakeHerdr(self.panes, self.info)
        with mock.patch.object(restore, 'log'):
            self.watcher(herdr, dry_run=True).scan()
        self.assertEqual(herdr.reports, [])


class SocketTests(unittest.TestCase):
    """The real wire format against a fake Herdr socket server."""

    def test_call_and_subscription(self):
        with tempfile.TemporaryDirectory(prefix='issue847-sock-') as directory:
            path = os.path.join(directory, 'h.sock')
            server = socket.socket(socket.AF_UNIX)
            server.bind(path)
            server.listen()
            seen = []

            def serve():
                for _ in range(2):
                    connection, _ = server.accept()
                    with connection:
                        request = json.loads(connection.makefile().readline())
                        seen.append(request)
                        if request['method'] == 'events.subscribe':
                            connection.sendall(json.dumps({'id': request['id'], 'result': {'type': 'subscription_started'}}).encode() + b'\n')
                            connection.sendall(b'{"event":"pane.agent_detected","data":{}}\n')
                        else:
                            connection.sendall(json.dumps({'id': request['id'], 'error': {'code': 'resume_not_accepted', 'message': 'm'}}).encode() + b'\n')

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            herdr = restore.Herdr(path)
            with self.assertRaises(restore.HerdrError) as caught:
                herdr.report('w1:p1', 'claude', ['claude', '--resume', 'S'])
            self.assertEqual(caught.exception.code, 'resume_not_accepted')
            connection, rest = restore.Watcher(herdr).subscribe()
            with connection:
                event, _ = restore.read_line(connection, rest)
            thread.join(2)
            server.close()
        self.assertEqual(seen[0]['params']['source'], 'lat:restore')
        self.assertEqual(seen[0]['params']['resume_argv'], ['claude', '--resume', 'S'])
        self.assertEqual({s['type'] for s in seen[1]['params']['subscriptions']}, set(restore.EVENTS))
        self.assertEqual(event['event'], 'pane.agent_detected')


class LegacyTests(unittest.TestCase):
    """Old `lat-agent-restore resume` commands: plain resume, no HCOM, no permission flags."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue847-legacy-')
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name)

    def write(self, client, session, record):
        name = hashlib.sha256(f'{client}:{session}'.encode()).hexdigest() + '.json'
        (self.state / name).write_text(json.dumps(record))

    def test_old_hcom_record_resumes_with_hcom_unless_paused(self):
        self.write('claude', 'S1', {'cwd': str(self.state), 'hcom': {'name': 'tugi', 'directory': HCOM},
                                    'client_env': {'CLAUDE_CONFIG_DIR': '/c'}, 'mode': 'bypassPermissions'})
        paused = self.state / 'paused'
        with mock.patch.dict(os.environ, {'LAT_HCOM_PAUSED_DIR': str(paused)}):
            self.assertEqual(restore.legacy_command('claude', 'S1', self.state, '/pane'),
                             (str(self.state), {'CLAUDE_CONFIG_DIR': '/c'},
                              ['hcom', 'r', 'tugi', '--go', '--run-here', '--dir', str(self.state)], {'HCOM_DIR': HCOM}))
            paused.mkdir()
            (paused / 'S1.json').write_text(json.dumps({'hcom_name': 'guku-tugi', 'session_id': 'S1'}))
            self.assertEqual(restore.legacy_command('claude', 'S1', self.state, '/pane')[2:],
                             (['claude', '--resume', 'S1'], {}))

    def test_old_hcom_record_runs_through_the_retry(self):
        self.write('claude', 'S1', {'cwd': str(self.state), 'hcom': {'name': 'tugi', 'directory': HCOM},
                                    'client_env': {'CLAUDE_CONFIG_DIR': '/c'}})
        env = {'LAT_RESTORE_STATE_DIR': str(self.state), 'LAT_HCOM_PAUSED_DIR': str(self.state / 'none'),
               'HCOM_INSTANCE_NAME': 'old'}
        with mock.patch.dict(os.environ, env), mock.patch.object(restore, 'run_hcom', return_value=5) as run, \
                mock.patch.object(restore, 'wait_quietly'):
            self.assertEqual(restore.legacy_resume('claude', 'S1'), 5)
        cwd, sets, command = run.call_args.args
        self.assertEqual((cwd, sets, command), (str(self.state), [f'HCOM_DIR={HCOM}'],
                                                ['hcom', 'r', 'tugi', '--go', '--run-here', '--dir', str(self.state)]))
        base = run.call_args.kwargs['base_env']
        self.assertEqual((base.get('CLAUDE_CONFIG_DIR'), base.get('HCOM_INSTANCE_NAME')), ('/c', None))

    def test_old_plain_record_gets_no_permission_flags(self):
        self.write('codex', 'T1', {'mode': {'approval': 'never', 'sandbox': {'type': 'danger-full-access'}}})
        self.assertEqual(restore.legacy_command('codex', 'T1', self.state, '/p')[2], ['codex', 'resume', 'T1'])

    def test_missing_record_resumes_plainly_in_pane_directory(self):
        self.assertEqual(restore.legacy_command('codex', 'T9', self.state, '/p'),
                         ('/p', {}, ['codex', 'resume', 'T9'], {}))
        self.assertRaises(restore.Skip, restore.legacy_command, 'claude', '../x', self.state, '/p')

    def test_exec_drops_every_hcom_variable(self):
        script = 'import os,json;print(json.dumps([os.getcwd(),sorted(k for k in os.environ if k.startswith(\'HCOM_\')),os.environ.get(\'CODEX_HOME\')]))'
        env = dict(os.environ, HCOM_RELAY_TOKEN='t', HCOM_INSTANCE_NAME='x')
        out = subprocess.run([str(SCRIPT), 'exec', '--cwd', str(self.state), '--pane', 'w1:p1', '--set',
                              'CODEX_HOME=/acct', '--', sys.executable, '-c', script],
                             env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(json.loads(out.stdout), [str(self.state), [], '/acct'], out.stderr)


FAKE_HCOM = r"""#!/bin/bash
# Fake hcom for restore tests. Each call takes the next line of $FAKE_PLAN:
#   lock          fail before starting anything (as hcom does on a locked database)
#   run CODE EV   exec into bash (as `--run-here` does), optionally record EV for the name, exit CODE;
#                 EV: status | ready | launch_failed (what a failed `hcom pty` writes) |
#                 nopid / pid (only the instance row, without / with the client's PID) |
#                 hook_nopid (Claude's start hook wrote a status, but the row has no PID: nehive) |
#                 reaped_nopid (hcom r reaped the old dead row first, then the new row has no PID)
#   stop          (any `hcom stop` call) succeed
echo "$PWD|$HCOM_DIR|$*" >> "$FAKE_LOG"
if [ "$1" = stop ]; then exit 0; fi
n=$(( $(cat "$FAKE_COUNT" 2>/dev/null || echo 0) + 1 )); echo $n > "$FAKE_COUNT"
read -r action code event < <(sed -n "${n}p" "$FAKE_PLAN")
case "$action" in
  lock) echo 'Error: No instances launched (0/1): database is locked' >&2; exit 1 ;;
  run) exec bash -c '[ -n "$2" ] && "$FAKE_PY" -c "
import sqlite3, sys, json, datetime
db = sqlite3.connect(sys.argv[1] + \"/hcom.db\")
rows = {\"ready\": [(\"life\", {\"action\": \"ready\"})], \"status\": [(\"status\", {\"context\": \"start\"})],
        \"launch_failed\": [(\"status\", {\"context\": \"launch_failed\", \"status\": \"inactive\"}),
                          (\"life\", {\"action\": \"launch_failed\"})], \"nopid\": [], \"pid\": [],
        \"reaped_nopid\": [(\"life\", {\"action\": \"stopped\", \"reason\": \"process_exit\"}),
                         (\"life\", {\"action\": \"created\"})],
        \"hook_nopid\": [(\"status\", {\"context\": \"start\", \"status\": \"listening\"})]}[sys.argv[3]]
if sys.argv[3] in (\"nopid\", \"pid\", \"hook_nopid\", \"reaped_nopid\"):  # the row hcom r created; hcom pty fills in the PID once it can
    db.execute(\"INSERT OR REPLACE INTO instances VALUES (?, ?, ?)\",
               (sys.argv[2], 4242 if sys.argv[3] == \"pid\" else None, datetime.datetime.now().timestamp()))
for kind, data in rows:
    db.execute(\"INSERT INTO events (timestamp, type, instance, data) VALUES (?, ?, ?, ?)\",
               (datetime.datetime.now(datetime.timezone.utc).isoformat(), kind, sys.argv[2], json.dumps(data)))
db.commit()" "$HCOM_DIR" "$3" "$2"; exit "$1"' runner "$code" "$event" "$2" ;;
esac
exit 99
"""


class HcomRetryTests(unittest.TestCase):
    """`lat-agent-restore hcom`: retry `hcom r` only when it failed before the client started."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue855-retry-')
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.bin, self.hcom_dir, self.work = root / 'bin', root / 'hcom', root / 'work'
        for path in (self.bin, self.hcom_dir, self.work):
            path.mkdir()
        (self.bin / 'hcom').write_text(FAKE_HCOM)
        (self.bin / 'hcom').chmod(0o755)
        with closing(sqlite3.connect(self.hcom_dir / 'hcom.db')) as db:
            db.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, timestamp TEXT, type TEXT, instance TEXT, data TEXT)')
            db.execute('CREATE TABLE instances (name TEXT PRIMARY KEY, pid INTEGER, created_at REAL)')
            db.commit()
        self.log, self.plan = root / 'calls.log', root / 'plan'
        self.env = dict(os.environ, PATH=f'{self.bin}:{os.environ["PATH"]}', FAKE_LOG=str(self.log),
                        FAKE_PLAN=str(self.plan), FAKE_COUNT=str(root / 'count'), FAKE_PY=sys.executable)
        self.now, self.sleeps = [0.0], []

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now[0] += seconds

    def run_plan(self, *plan, launch_failed=None, clear=None, run_seconds=0.0):
        self.plan.write_text('\n'.join(plan) + '\n')
        out = io.StringIO()

        def spawn(*args, **kwargs):
            self.now[0] += run_seconds
            return subprocess.Popen(*args, **kwargs, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        command = ['hcom', 'r', 'tugi', '--go', '--run-here', '--dir', str(self.work)]
        options = {} if launch_failed is None else {'launch_failed': launch_failed}
        code = restore.run_hcom(str(self.work), [f'HCOM_DIR={self.hcom_dir}'], command, base_env=self.env,
                                spawn=spawn, sleep=self.sleep, clock=lambda: self.now[0], out=out,
                                clear=clear or (lambda *a: False), **options)
        calls = self.log.read_text().splitlines() if self.log.exists() else []
        return code, calls, out.getvalue()

    def test_locked_database_is_retried_until_the_client_starts(self):
        code, calls, out = self.run_plan('lock', 'lock', 'run 0 ready')
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0], f'{self.work}|{self.hcom_dir}|r tugi --go --run-here --dir {self.work}')
        self.assertEqual(len(self.sleeps), 2)
        self.assertIn('hcom exited 1 before starting the client; try 2/6', out)

    def test_always_failing_stops_within_limits_and_prints_the_manual_command(self):
        code, calls, out = self.run_plan(*['lock'] * 10)
        self.assertEqual(code, 1)
        self.assertLessEqual(len(calls), restore.HCOM_TRIES)
        self.assertGreaterEqual(len(calls), 4)
        self.assertLessEqual(sum(self.sleeps), restore.HCOM_DEADLINE)
        last = out.strip().splitlines()[-1]
        self.assertIn(f'could not restore tugi after {len(calls)} tries: hcom exited 1 before starting the client', last)
        self.assertIn(f'Restore by hand: env -C {self.work} HCOM_DIR={self.hcom_dir} hcom r tugi --go --run-here '
                      f'--dir {self.work}', last)

    def test_client_that_ran_and_exited_is_not_started_again(self):
        for plan in ('run 1 status', 'run 0', 'run 3 ready'):
            with self.subTest(plan=plan):
                self.log.unlink(missing_ok=True)
                Path(self.env['FAKE_COUNT']).unlink(missing_ok=True)
                code, calls, out = self.run_plan(plan, 'run 0 ready')
                self.assertEqual((code, len(calls), out), (int(plan.split()[1]), 1, ''))

    def test_long_run_counts_as_started_even_without_hcom_records(self):
        code, calls, _ = self.run_plan('run 1 launch_failed', 'run 0 ready', run_seconds=restore.HCOM_START_GRACE)
        self.assertEqual((code, len(calls)), (1, 1))

    def test_client_killed_by_hcom_pty_right_after_exec_is_retried(self):
        # hcom pty could not record the child's PID (database locked) and killed it at once.
        cleared = []
        code, calls, out = self.run_plan('run 1 launch_failed', 'run 0 ready',
                                         clear=lambda *a: cleared.append(a[:3]) or True)
        self.assertEqual((code, len(calls)), (0, 2))
        self.assertIn('hcom killed the client before it ran: it could not record its PID (exit 1); try 2/6', out)
        self.assertEqual(cleared[0][:2], (str(self.hcom_dir), 'tugi'))
        self.assertIn('cleared the stale HCOM record', out)

    def test_row_left_without_pid_is_retried(self):
        # hcom pty could write neither the PID nor its launch_failed record (nehive 2026-12-07).
        code, calls, _ = self.run_plan('run 1 nopid', 'run 0 ready')
        self.assertEqual((code, len(calls)), (0, 2))
        for name in ('FAKE_COUNT',):
            Path(self.env[name]).unlink(missing_ok=True)
        self.log.unlink()
        code, calls, _ = self.run_plan('run 1 hook_nopid', 'run 0 ready')  # nehive 2026-12-07
        self.assertEqual((code, len(calls)), (0, 2))
        Path(self.env['FAKE_COUNT']).unlink(missing_ok=True)
        self.log.unlink()
        code, calls, _ = self.run_plan('run 1 reaped_nopid', 'run 0 ready')  # after a reboot
        self.assertEqual((code, len(calls)), (0, 2))

    def test_fast_exit_without_proof_of_a_failed_launch_is_not_retried(self):
        # The client may have run and exited before HCOM recorded anything: no proof it never ran.
        for plan in ('run 1', 'run 1 pid'):
            with self.subTest(plan=plan):
                self.log.unlink(missing_ok=True)
                Path(self.env['FAKE_COUNT']).unlink(missing_ok=True)
                code, calls, out = self.run_plan(plan, 'run 0 ready')
                self.assertEqual((code, len(calls), out), (1, 1, ''))

    def test_unknown_hcom_state_is_not_retried(self):
        code, calls, _ = self.run_plan('run 1 launch_failed', 'run 0 ready', launch_failed=lambda *a: None)
        self.assertEqual((code, len(calls)), (1, 1))

    def test_retry_waits_are_jittered_and_capped(self):
        low = [restore.retry_delay(n, lambda a, b: a) for n in range(1, restore.HCOM_TRIES)]
        high = [restore.retry_delay(n, lambda a, b: b) for n in range(1, restore.HCOM_TRIES)]
        self.assertEqual(high, [2.0, 4.0, 8.0, 16.0, 16.0])
        self.assertEqual(low, [1.0, 2.0, 4.0, 8.0, 8.0])

    def test_command_line_runs_hcom_with_retry(self):
        self.plan.write_text('lock\nrun 7 status\n')
        out = subprocess.run([str(SCRIPT), 'hcom', '--cwd', str(self.work), '--set', f'HCOM_DIR={self.hcom_dir}',
                              '--set', 'CLAUDE_CONFIG_DIR=/c', '--', 'hcom', 'r', 'tugi', '--go', '--run-here',
                              '--dir', str(self.work)], env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 7, out.stderr)
        self.assertIn('database is locked', out.stderr)
        self.assertEqual(len(self.log.read_text().splitlines()), 2)
        bad = subprocess.run([str(SCRIPT), 'hcom', '--cwd', '/w', '--set', 'PATH=/x', '--', 'hcom', 'r', 'n'],
                             env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(bad.returncode, 1)
        self.assertIn('unsupported hcom option', bad.stderr)


class StaleRowTests(unittest.TestCase):
    """A row our own failed try left without a process is stopped; anything else is left alone."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue855-stale-')
        self.addCleanup(self.temp.cleanup)
        self.dir = self.temp.name
        with closing(sqlite3.connect(Path(self.dir) / 'hcom.db')) as db:
            db.execute('CREATE TABLE instances (name TEXT PRIMARY KEY, pid INTEGER, created_at REAL, session_id TEXT)')
            db.executemany('INSERT INTO instances VALUES (?, ?, ?, ?)',
                           [('ours', None, 100.0, 'S1'), ('older', None, 50.0, 'S2'),
                            ('alive', os.getpid(), 100.0, 'S3'), ('nosession', None, 100.0, None)])
            db.commit()
        self.calls = []

    def run_stop(self, command, **kwargs):
        self.calls.append(command)
        return subprocess.CompletedProcess(command, 0, '', '')

    def clear(self, name, processes=lambda name: []):
        return restore.clear_own_stale_row(self.dir, name, 90.0, {}, run=self.run_stop, processes=processes)

    def test_own_row_without_process_is_stopped(self):
        self.assertTrue(self.clear('ours'))
        self.assertEqual(self.calls, [['hcom', 'stop', 'ours']])

    def test_rows_that_may_belong_to_a_process_are_kept(self):
        self.assertFalse(self.clear('older'))                          # not created by our tries
        self.assertFalse(self.clear('alive'))                          # its PID runs
        self.assertFalse(self.clear('ours', processes=lambda n: [1]))  # a process carries the name
        self.assertFalse(self.clear('missing'))
        self.assertFalse(self.clear('nosession'))                      # its stop snapshot could not be resumed
        self.assertEqual(self.calls, [])

    def test_named_processes_reads_environment(self):
        root = Path(self.dir) / 'proc'
        # The test runner itself can have PID 11 in a container's PID namespace.
        other_pid = os.getpid() + 1
        for pid, env in ((other_pid, b'A=1\0HCOM_INSTANCE_NAME=tugi\0'),
                         (other_pid + 1, b'HCOM_INSTANCE_NAME=tugix\0'), (other_pid + 2, b'')):
            (root / str(pid)).mkdir(parents=True)
            (root / str(pid) / 'environ').write_bytes(env)
        self.assertEqual(restore.named_processes('tugi', root=str(root)), [other_pid])


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue847-install-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        old = f'uv run --no-project python {install.SCRIPT} hook claude'
        self.claude = self.root / 'settings.json'
        self.claude.write_text(json.dumps({'model': 'x', 'hooks': {
            'Stop': [{'hooks': [{'type': 'command', 'command': old}, {'type': 'command', 'command': 'other'}]}],
            'SessionEnd': [{'hooks': [{'type': 'command', 'command': old}]}]}}))
        self.codex = self.root / 'hooks.json'
        self.calls = []

    def args(self, *extra):
        return ['--claude-config', str(self.claude), '--codex-config', str(self.codex), '--bin-dir', str(self.root / 'bin'),
                '--unit-dir', str(self.root / 'units'), '--uv', '/opt/uv/uv', *extra]

    def run_install(self, *extra):
        fake = lambda command, **kw: self.calls.append(command) or mock.Mock(returncode=0, stderr='')
        with mock.patch('builtins.print'):
            return install.main(['install', *self.args(*extra)], run=fake)

    def test_preview_changes_nothing(self):
        before = self.claude.read_text()
        self.assertEqual(self.run_install(), 0)
        self.assertEqual(self.claude.read_text(), before)
        self.assertFalse((self.root / 'units').exists())
        self.assertEqual(self.calls, [])

    def test_apply_removes_old_hooks_writes_unit_and_enables(self):
        self.assertEqual(self.run_install('--apply', '--socket', '/s/h.sock'), 0)
        settings = json.loads(self.claude.read_text())
        self.assertEqual(settings['hooks'], {'Stop': [{'hooks': [{'type': 'command', 'command': 'other'}]}]})
        self.assertEqual(settings['model'], 'x')
        unit = (self.root / 'units' / install.UNIT).read_text()
        values = {line.split('=', 1)[0]: line.split('=', 1)[1] for line in unit.splitlines() if '=' in line}
        self.assertEqual(shlex.split(values['ExecStart']), ['/opt/uv/uv', 'run', '--no-project', 'python',
                                                            str(install.SCRIPT), 'watch'])
        self.assertIn('Environment="HERDR_SOCKET_PATH=/s/h.sock"', unit)
        self.assertIn('WantedBy=default.target', unit)
        self.assertEqual((self.root / 'bin' / 'lat-agent-restore').resolve(), install.SCRIPT)
        self.assertIn(['systemctl', '--user', 'enable', install.UNIT], self.calls)
        self.assertEqual(self.run_install('--apply'), 0)  # rerun is fine

    def test_unit_quotes_spaces_and_specifiers(self):
        unit = install.unit_text('/opt/my uv/uv', Path('/b'), '/run/my dir/h%1.sock')
        self.assertIn('ExecStart="/opt/my uv/uv" "run"', unit)
        self.assertIn('Environment="HERDR_SOCKET_PATH=/run/my dir/h%%1.sock"', unit)

    def test_only_exact_old_hook_commands_are_removed(self):
        exact = f'uv run --no-project python {install.SCRIPT} hook codex'
        keep = ['/opt/lat-agent-restore-audit hook stop', exact + '; audit',
                f'uv run --no-project python /opt/audit.py && {install.SCRIPT} hook claude',
                'uv run --no-project python /other/checkout/scripts/lat-agent-restore hook claude']
        document = {'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': c} for c in keep] + [
            {'type': 'command', 'command': exact}]}]}}
        changed, removed = install.strip_hooks(document)
        self.assertEqual(removed, 1)
        self.assertEqual([h['command'] for h in changed['hooks']['Stop'][0]['hooks']], keep)

    def test_refuses_foreign_unit_or_link(self):
        (self.root / 'units').mkdir()
        (self.root / 'units' / install.UNIT).write_text('[Unit]\n')
        self.assertEqual(self.run_install('--apply'), 1)
        (self.root / 'units' / install.UNIT).unlink()
        (self.root / 'bin').mkdir()
        (self.root / 'bin' / 'lat-agent-restore').write_text('other')
        self.assertEqual(self.run_install('--apply'), 1)

    def test_uninstall_removes_unit_keeps_link(self):
        self.run_install('--apply')
        fake = lambda command, **kw: self.calls.append(command) or mock.Mock(returncode=0, stderr='')
        with mock.patch('builtins.print'):
            self.assertEqual(install.main(['uninstall', *self.args('--apply')], run=fake), 0)
        self.assertFalse((self.root / 'units' / install.UNIT).exists())
        self.assertTrue((self.root / 'bin' / 'lat-agent-restore').is_symlink())
        self.assertIn(['systemctl', '--user', 'disable', '--now', install.UNIT], self.calls)


if __name__ == '__main__':
    unittest.main()
