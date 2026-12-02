import importlib.machinery
import importlib.util
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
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


class RestoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='issue803-unit-')
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.state = self.directory / 'state'
        self.env = mock.patch.dict(os.environ, {'LAT_RESTORE_STATE_DIR': str(self.state), 'HERDR_ENV': '1',
                                                'HERDR_PANE_ID': 'w1:p1'}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)
        self.transcript = self.directory / 'session.jsonl'
        self.transcript.write_text(json.dumps({'sessionId': 'session', 'type': 'user', 'permissionMode': 'default'}) + '\n')

    def record(self):
        record = {'version': 1, 'client': 'claude', 'session': 'session', 'eligible': True,
                  'pid': 123, 'pid_identity': 'old-boot:old-start', 'cwd': str(self.directory),
                  'mode': 'bypassPermissions', 'transcript_mode': 'bypassPermissions', 'transcript': str(self.transcript), 'hcom': None,
                  'client_env': {}, 'pane': 'w1:p1'}
        record['server'] = {'pid': 456, 'identity': 'old-server'}
        path = restore.root() / f"{restore.key('claude', 'session')}.json"
        restore.write_record(path, record)
        return path, record

    def codex_mode(self, kind='danger-full-access'):
        return {'approval': 'never', 'sandbox': {'type': kind}, 'reviewer': 'user'}

    def test_claude_effective_downgrade_disables_stored_skip(self):
        args = restore.permission_args('claude', 'default', ['--dangerously-skip-permissions'])
        self.assertEqual(args, ['--settings', restore.DISABLE, '--permission-mode', 'default'])
        self.assertEqual(restore.permission_args('claude', 'bypassPermissions'), ['--permission-mode', 'bypassPermissions'])

    def test_unknown_modes_never_get_defaults(self):
        for client, mode in [('claude', None), ('claude', 'made-up'), ('codex', {}),
                             ('codex', {'approval': 'never', 'sandbox': {'type': 'danger-full-access'}})]:
            with self.subTest(client=client, mode=mode), self.assertRaises(restore.Refuse):
                restore.permission_args(client, mode)

    def test_codex_effective_bypass_and_restricted_profile(self):
        args = restore.permission_args('codex', self.codex_mode(), ['--yolo'])
        self.assertIn('default_permissions=":danger-full-access"', args)
        self.assertIn('approval_policy="never"', args)
        restricted = self.codex_mode('workspace-write')
        restricted['approval'] = 'on-request'
        restricted['sandbox'].update(writable_roots=['/tmp/project'], network_access=False,
                                     exclude_tmpdir_env_var=True, exclude_slash_tmp=True)
        args = restore.permission_args('codex', restricted)
        self.assertIn('default_permissions=":workspace"', args)
        self.assertIn('sandbox_workspace_write.network_access=false', args)
        for stored in [['--yolo'], ['--sandbox', 'danger-full-access'], ['--approve-for-me'], ['--sandbox=read-only']]:
            with self.subTest(stored=stored), self.assertRaises(restore.Refuse):
                restore.permission_args('codex', restricted, stored)

    def test_transcript_requires_exact_session_and_latest_mode(self):
        self.transcript.write_text('\n'.join(json.dumps(v) for v in [
            {'type': 'session_meta', 'payload': {'id': 'session'}},
            {'type': 'turn_context', 'payload': {'approval_policy': 'never', 'sandbox_policy': {'type': 'danger-full-access'}, 'approvals_reviewer': 'user'}},
            {'type': 'turn_context', 'payload': {'approval_policy': 'on-request', 'sandbox_policy': {'type': 'read-only'}, 'approvals_reviewer': 'user'}},
        ]) + '\n{"partial":')
        mode = restore.transcript_mode('codex', 'session', self.transcript)
        self.assertEqual(mode['approval'], 'on-request')
        with self.assertRaises(restore.Refuse):
            restore.transcript_mode('codex', 'other', self.transcript)

    def test_latest_claude_mode_wins_and_original_directory_used(self):
        path, _ = self.record()
        with mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore.subprocess, 'run') as run:
            run.return_value.returncode = 0
            self.assertEqual(restore.resume('claude', 'session'), 0)
        args = run.call_args.args[0]
        self.assertEqual(args, ['claude', '--resume', 'session', '--settings', restore.DISABLE, '--permission-mode', 'default'])
        self.assertEqual(run.call_args.kwargs['cwd'], str(self.directory))
        self.assertFalse(restore.read_record(path)['eligible'])

    def test_live_and_normally_stopped_sessions_refuse_launch(self):
        path, record = self.record()
        with mock.patch.object(restore, 'identity', return_value=record['pid_identity']), mock.patch.object(restore.subprocess, 'run') as run:
            with self.assertRaises(restore.Refuse):
                restore.resume('claude', 'session')
            run.assert_not_called()
        record['eligible'] = False
        restore.write_record(path, record)
        with mock.patch.object(restore.subprocess, 'run') as run:
            with self.assertRaises(restore.Refuse):
                restore.resume('claude', 'session')
            run.assert_not_called()

    def test_hcom_missing_row_never_adopts_stopped_snapshot(self):
        database = self.directory / 'hcom.db'
        with closing(sqlite3.connect(database)) as db:
            db.execute('CREATE TABLE instances (name TEXT)')
            db.commit()
        with self.assertRaisesRegex(restore.Refuse, 'stopped'):
            restore.hcom_row(str(self.directory), 'test')

    def test_hcom_restore_keeps_identity_and_runs_in_restored_pane(self):
        path, record = self.record()
        record['hcom'] = {'directory': str(self.directory), 'name': 'test', 'created_at': 1, 'launch_args': ['--dangerously-skip-permissions']}
        restore.write_record(path, record)
        row = {'session_id': 'session', 'tool': 'claude', 'directory': str(self.directory),
               'created_at': 1, 'launch_args': json.dumps(record['hcom']['launch_args']), 'pid': 123}
        with mock.patch.object(restore, 'hcom_row', return_value=row), mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore.subprocess, 'run') as run:
            run.return_value.returncode = 0
            restore.resume('claude', 'session')
        self.assertEqual(run.call_args.args[0][:7], ['hcom', 'r', 'test', '--go', '--run-here', '--dir', str(self.directory)])
        self.assertIn(restore.DISABLE, run.call_args.args[0])
        self.assertEqual(run.call_args.kwargs['env']['HCOM_DIR'], str(self.directory))

    def test_custom_report_never_takes_state_authority(self):
        _, record = self.record()
        reply = mock.MagicMock()
        reply.recv.return_value = b'{"result":{}}\n'
        import struct
        reply.getsockopt.return_value = struct.pack('3i', 456, os.getuid(), 0)
        with mock.patch.dict(os.environ, {'HERDR_SOCKET_PATH': '/isolated/socket'}), mock.patch.object(restore.socket, 'socket') as sock, mock.patch.object(restore, 'identity', return_value='server'):
            sock.return_value.__enter__.return_value = reply
            restore.report(record)
        report = json.loads(reply.sendall.call_args.args[0])
        self.assertEqual(report['method'], 'pane.report_agent_session')
        self.assertEqual(report['params']['source'], 'lat:restore')
        self.assertNotIn('state', report['params'])
        self.assertEqual(report['params']['resume_argv'], ['lat-agent-restore', 'resume', 'claude', 'session'])

    def test_insecure_metadata_is_refused(self):
        path, _ = self.record()
        path.chmod(0o644)
        with self.assertRaises(restore.Refuse):
            restore.read_record(path)

    def test_hook_current_mode_is_not_overridden_by_older_transcript(self):
        path, record = self.record()
        record['mode'] = 'plan'
        record['transcript_mode'] = 'default'
        restore.write_record(path, record)
        with mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore.subprocess, 'run') as run:
            run.return_value.returncode = 0
            restore.resume('claude', 'session')
        self.assertEqual(run.call_args.args[0][-1], 'plan')

    def test_hook_refresh_failure_invalidates_previous_permission(self):
        path, _ = self.record()
        self.transcript.write_text(json.dumps({'sessionId': 'session', 'type': 'user', 'permissionMode': 'unsupported'}) + '\n')
        payload = {'hook_event_name': 'Stop', 'session_id': 'session', 'transcript_path': str(self.transcript), 'cwd': str(self.directory)}
        with self.assertRaises(restore.Refuse):
            restore.capture('claude', payload)
        self.assertFalse(restore.read_record(path)['eligible'])

    def test_hook_captures_effective_mode_and_exact_ownership(self):
        payload = {'hook_event_name': 'SessionStart', 'session_id': 'session', 'transcript_path': str(self.transcript),
                   'cwd': str(self.directory), 'permission_mode': 'bypassPermissions'}
        with mock.patch.object(restore, 'ancestor', return_value=123), mock.patch.object(restore, 'identity', return_value='live'), mock.patch.object(restore, 'report', return_value={'pid': 456, 'identity': 'server'}) as report:
            restore.capture('claude', payload)
        record = report.call_args.args[0]
        self.assertEqual(record['mode'], 'bypassPermissions')
        self.assertEqual(record['transcript_mode'], 'default')
        self.assertEqual(record['pid_identity'], 'live')

    def test_session_end_disqualifies_only_matching_process(self):
        path, record = self.record()
        payload = {'hook_event_name': 'SessionEnd', 'session_id': 'session'}
        with mock.patch.object(restore, 'ancestor', return_value=123), mock.patch.object(restore, 'identity', return_value='different'):
            with self.assertRaises(restore.Refuse):
                restore.capture('claude', payload)
        self.assertTrue(restore.read_record(path)['eligible'])
        with mock.patch.object(restore, 'ancestor', return_value=123), mock.patch.object(restore, 'identity', return_value=record['pid_identity']):
            restore.capture('claude', payload)
        self.assertFalse(restore.read_record(path)['eligible'])

    def test_shutdown_other_waits_for_original_server_and_keeps_candidate(self):
        path, record = self.record()
        payload = {'hook_event_name': 'SessionEnd', 'session_id': 'session', 'reason': 'other'}
        with mock.patch.object(restore, 'ancestor', return_value=123), mock.patch.object(restore, 'identity', return_value=record['pid_identity']):
            restore.capture('claude', payload)
        self.assertTrue(restore.read_record(path)['eligible'])
        self.assertEqual(restore.read_record(path)['end_reason'], 'other')
        with mock.patch.object(restore, 'identity', side_effect=lambda pid: 'old-server' if pid == 456 else None), mock.patch.object(restore.subprocess, 'run') as run:
            with self.assertRaisesRegex(restore.Refuse, 'original Herdr server'):
                restore.resume('claude', 'session')
            run.assert_not_called()

    def test_codex_installer_uses_only_supported_adjacent_events(self):
        changed = install.configure({}, 'codex')
        self.assertNotIn('SessionEnd', changed['hooks'])
        self.assertEqual(set(changed['hooks']), {'SessionStart', 'UserPromptSubmit', 'Stop'})

    def test_duplicate_restore_lock_prevents_launch(self):
        import fcntl
        self.record()
        lock_path = self.state / f"{restore.key('claude', 'session')}.lock"
        with lock_path.open('a') as lock, mock.patch.object(restore.subprocess, 'run') as run:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(restore.Refuse, 'already restoring'):
                restore.resume('claude', 'session')
            run.assert_not_called()

    def test_only_exact_system_reaped_stop_is_eligible(self):
        with closing(sqlite3.connect(self.directory / 'hcom.db')) as db:
            db.execute('CREATE TABLE instances (name TEXT)')
            db.execute('CREATE TABLE events (id INTEGER, type TEXT, instance TEXT, data TEXT)')
            for reason in ['killed', 'exit:prompt_input_exit', 'process_exit']:
                db.execute('DELETE FROM events')
                db.execute('INSERT INTO events VALUES (1, ?, ?, ?)', ('life', 'test', json.dumps(
                    {'action': 'stopped', 'by': 'system', 'reason': reason, 'snapshot': {'name': 'test'}})))
                db.commit()
                if reason == 'process_exit':
                    self.assertTrue(restore.hcom_row(str(self.directory), 'test', True)['reaped'])
                else:
                    with self.assertRaises(restore.Refuse):
                        restore.hcom_row(str(self.directory), 'test', True)

    def test_install_is_idempotent_and_uninstall_preserves_user_hooks(self):
        original = {'env': {'KEEP': 'yes'}, 'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': 'user-hook'}]}]}}
        changed = install.configure(original, 'codex')
        self.assertEqual(install.configure(changed, 'codex'), changed)
        changed['hooks']['Stop'].append({'hooks': [{'type': 'command', 'command': 'new-user-hook'}]})
        reverted = install.configure(changed, 'codex', remove=True)
        self.assertEqual(reverted['env'], original['env'])
        self.assertEqual([group['hooks'][0]['command'] for group in reverted['hooks']['Stop']], ['user-hook', 'new-user-hook'])

    def test_edited_restore_hook_and_concurrent_config_edit_are_preserved(self):
        changed = install.configure({}, 'claude')
        changed['hooks']['Stop'][-1]['hooks'][0]['command'] += ' --user-edit'
        with self.assertRaisesRegex(ValueError, 'edited'):
            install.configure(changed, 'claude', remove=True)
        path = self.directory / 'settings.json'
        path.write_text('{"user":"new"}')
        with self.assertRaisesRegex(ValueError, 'changed since preview'):
            install.apply_file(path, b'{}', {})
        self.assertEqual(json.loads(path.read_text()), {'user': 'new'})


if __name__ == '__main__':
    unittest.main()
