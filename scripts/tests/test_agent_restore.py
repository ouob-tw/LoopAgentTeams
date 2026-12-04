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
                                                'HERDR_PANE_ID': 'w1:p1',
                                                'LAT_HCOM_PAUSED_DIR': str(self.directory / 'paused')}, clear=True)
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

    def test_codex_compatible_explicit_permission_flags_are_preserved(self):
        mode = self.codex_mode('read-only')
        mode['approval'] = 'on-request'
        for stored in [
            ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'],
            ['--sandbox=read-only', '--ask-for-approval=on-request'],
            ['-s', 'read-only', '-a', 'on-request'],
            ['-s=read-only', '-a=on-request'],
            ['-sread-only', '-aon-request'],
        ]:
            with self.subTest(stored=stored):
                self.assertEqual(restore.permission_args('codex', mode, stored), restore.permission_args('codex', mode))

    def test_codex_conflicting_or_missing_explicit_values_are_refused(self):
        mode = self.codex_mode('read-only')
        mode['approval'] = 'on-request'
        for stored in [['--sandbox', 'danger-full-access'], ['--ask-for-approval=never'],
                       ['-sworkspace-write'], ['-a=never'], ['--sandbox'], ['-a'],
                       ['--sandbox', 'read-only', '--yolo']]:
            with self.subTest(stored=stored), self.assertRaises(restore.Refuse):
                restore.permission_args('codex', mode, stored)

    def test_codex_hcom_resume_accepts_matching_saved_restrictions(self):
        _, record = self.record()
        record['client'] = 'codex'
        mode = self.codex_mode('read-only')
        mode['approval'] = 'on-request'
        record['mode'] = record['transcript_mode'] = mode
        record['hcom'] = {'directory': str(self.directory), 'name': 'test', 'created_at': 1,
                          'launch_args': ['--sandbox', 'read-only', '--ask-for-approval', 'on-request']}
        self.transcript.write_text('\n'.join(json.dumps(item) for item in [
            {'type': 'session_meta', 'payload': {'id': 'session'}},
            {'type': 'turn_context', 'payload': {'approval_policy': mode['approval'], 'sandbox_policy': mode['sandbox'], 'approvals_reviewer': mode['reviewer']}}
        ]) + '\n')
        restore.write_record(self.state / f"{restore.key('codex', 'session')}.json", record)
        row = {'session_id': 'session', 'tool': 'codex', 'directory': str(self.directory),
               'created_at': 1, 'launch_args': json.dumps(record['hcom']['launch_args']), 'pid': 123}
        with mock.patch.object(restore, 'hcom_row', return_value=row), mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore, 'run_hcom', return_value=0) as run:
            restore.resume('codex', 'session')
        self.assertEqual(run.call_args.args[0][:7], ['hcom', 'r', 'test', '--go', '--run-here', '--dir', str(self.directory)])
        self.assertIn('sandbox_mode="read-only"', run.call_args.args[0])
        self.assertIn('approval_policy="on-request"', run.call_args.args[0])

    def test_idle_codex_bypass_empty_row_second_cold_resume(self):
        self.assert_idle_codex_second_cold_resume(self.codex_mode())

    def test_idle_codex_restricted_empty_row_second_cold_resume(self):
        mode = self.codex_mode('read-only')
        mode['approval'] = 'on-request'
        self.assert_idle_codex_second_cold_resume(mode)

    def assert_idle_codex_second_cold_resume(self, mode):
        class ColdShutdown(BaseException):
            pass

        _, record = self.record()
        record['client'] = 'codex'
        record['mode'] = record['transcript_mode'] = mode
        original_args = (['--dangerously-bypass-approvals-and-sandbox'] if mode['sandbox']['type'] == 'danger-full-access'
                         else ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'])
        record['hcom'] = {'directory': str(self.directory), 'name': 'test', 'created_at': 1,
                          'launch_args': original_args, 'batch': 'old-batch'}
        path = self.state / f"{restore.key('codex', 'session')}.json"
        restore.write_record(path, record)
        self.transcript.write_text('\n'.join(json.dumps(item) for item in [
            {'type': 'session_meta', 'payload': {'id': 'session', 'cwd': str(self.directory)}},
            {'type': 'turn_context', 'payload': {'approval_policy': mode['approval'], 'sandbox_policy': mode['sandbox'], 'approvals_reviewer': mode['reviewer']}}
        ]) + '\n')
        database = self.directory / 'hcom.db'
        with closing(sqlite3.connect(database)) as db:
            db.execute('CREATE TABLE instances (name, session_id, tool, directory, created_at, launch_args, pid, launch_context, transcript_path)')
            db.execute('CREATE TABLE events (type, instance, data)')
            db.execute('INSERT INTO instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                       ('test', 'session', 'codex', str(self.directory), 1, json.dumps(original_args), 123, '{}', str(self.transcript)))
            db.commit()
        proc = self.directory / 'proc/789'
        proc.mkdir(parents=True)
        proc.joinpath('cmdline').write_bytes(b'codex\0')
        proc.joinpath('cwd').symlink_to(self.directory, target_is_directory=True)
        inherited = {'HERDR_ENV': '1', 'HERDR_PANE_ID': 'w1:p1', 'HERDR_SOCKET_PATH': '/owned/new/socket',
                     'HCOM_INSTANCE_NAME': 'test', 'HCOM_DIR': str(self.directory),
                     'HCOM_PROCESS_ID': 'new-process', 'HCOM_LAUNCH_BATCH_ID': 'new-batch'}
        proc.joinpath('environ').write_text('\0'.join(f'{name}={value}' for name, value in inherited.items()))
        new_args = original_args + restore.permission_args('codex', record['mode'])
        child = mock.MagicMock(pid=789)
        child.poll.return_value = None  # idle native client: no prompts and no hooks
        child.wait.side_effect = ColdShutdown

        def launch(*args, **kwargs):
            with closing(sqlite3.connect(database)) as db:
                db.execute("UPDATE instances SET created_at=?, launch_args=?, pid=?, launch_context=?, transcript_path=''",
                           (2, json.dumps(new_args), 789, json.dumps({'pid_identity': 'new-client', 'pane_id': 'w1:p1', 'process_id': 'new-process'})))
                db.execute('INSERT INTO events VALUES (?, ?, ?)', ('life', 'test', json.dumps({'action': 'ready', 'batch_id': 'new-batch'})))
                db.commit()
            context = mock.MagicMock()
            context.__enter__.return_value = child
            return context

        def fixture_path(value):
            value = str(value)
            return self.directory / value.lstrip('/') if value.startswith('/proc/') else Path(value)

        fixture_path.home = Path.home
        with mock.patch.object(restore, 'Path', fixture_path), mock.patch.object(restore, 'identity', side_effect=lambda pid: 'new-client' if pid == 789 else None), mock.patch.object(restore.subprocess, 'Popen', side_effect=launch), mock.patch.object(restore.subprocess, 'run', side_effect=ColdShutdown), mock.patch.object(restore, 'report', return_value={'pid': 999, 'identity': 'new-server'}), mock.patch.object(restore.time, 'monotonic', side_effect=[0, 31]):
            with self.assertRaises(ColdShutdown):
                restore.resume('codex', 'session')
        rebound = restore.read_record(path)
        self.assertEqual(rebound['pid'], 789)
        self.assertEqual(rebound['pid_identity'], 'new-client')
        self.assertEqual(rebound['server'], {'pid': 999, 'identity': 'new-server'})
        self.assertEqual(rebound['hcom']['launch_args'], new_args)
        self.assertEqual(rebound['hcom']['created_at'], 2)
        self.assertEqual(rebound['hcom']['batch'], 'new-batch')
        self.assertEqual(rebound['mode'], record['mode'])
        self.assertEqual(rebound['transcript'], str(self.transcript))
        self.assertTrue(rebound['eligible'])
        # The next cold resume runs the unchanged strict ownership/argv guard.
        with mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore, 'run_hcom', return_value=0) as run:
            self.assertEqual(restore.resume('codex', 'session'), 0)
        self.assertEqual(run.call_count, 1)

    def test_rebind_rejects_changed_session_before_capture(self):
        _, record = self.record()
        record['hcom'] = {'directory': str(self.directory), 'name': 'test'}
        row = {'tool': 'claude', 'session_id': 'different-session', 'directory': str(self.directory)}
        with mock.patch.object(restore, 'hcom_row', return_value=row), mock.patch.object(restore, 'capture') as capture:
            with self.assertRaisesRegex(restore.Refuse, 'session/client/cwd changed'):
                restore.register_live('test', expected=record, resume_pid=789, restored_mode='default')
        capture.assert_not_called()

    def test_codex_rebind_uses_saved_transcript_only_for_absent_path(self):
        mode = self.codex_mode()
        self.transcript.write_text('\n'.join(json.dumps(item) for item in [
            {'type': 'session_meta', 'payload': {'id': 'session', 'cwd': str(self.directory)}},
            {'type': 'turn_context', 'payload': {'approval_policy': mode['approval'], 'sandbox_policy': mode['sandbox'], 'approvals_reviewer': mode['reviewer']}}
        ]) + '\n')
        expected = {'transcript': str(self.transcript), 'cwd': str(self.directory)}
        for row in [{'session_id': 'session'}, {'session_id': 'session', 'transcript_path': None},
                    {'session_id': 'session', 'transcript_path': ''}]:
            with self.subTest(row=row):
                original = dict(row)
                self.assertEqual(restore.codex_rebind_transcript(row, expected, mode), str(self.transcript))
                self.assertEqual(row, original)  # HCOM row itself is not backfilled
        with self.assertRaises(restore.Refuse):
            restore.codex_rebind_transcript({'session_id': 'session', 'transcript_path': ''}, None, mode)

    def test_codex_rebind_never_falls_back_from_nonempty_bad_path(self):
        mode = self.codex_mode()
        self.transcript.write_text('\n'.join(json.dumps(item) for item in [
            {'type': 'session_meta', 'payload': {'id': 'session'}},
            {'type': 'turn_context', 'payload': {'approval_policy': 'never', 'sandbox_policy': {'type': 'danger-full-access'}, 'approvals_reviewer': 'user'}}
        ]) + '\n')
        expected = {'transcript': str(self.transcript), 'cwd': str(self.directory)}
        wrong = self.directory / 'wrong-session.jsonl'
        wrong.write_text(json.dumps({'type': 'session_meta', 'payload': {'id': 'another-session'}}) + '\n')
        for path in [str(wrong), str(self.directory), str(self.directory / 'missing.jsonl'), ' ']:
            with self.subTest(path=path), self.assertRaises((restore.Refuse, OSError)):
                restore.codex_rebind_transcript({'session_id': 'session', 'transcript_path': path}, expected, mode)
        with mock.patch.object(Path, 'open', side_effect=PermissionError('unreadable')) as read:
            with self.assertRaises(PermissionError):
                restore.codex_rebind_transcript({'session_id': 'session', 'transcript_path': str(wrong)}, expected, mode)
        self.assertEqual(read.call_count, 1)

    def test_codex_saved_fallback_rejects_bad_header_cwd_or_policy(self):
        mode = self.codex_mode()
        expected = {'transcript': str(self.transcript), 'cwd': str(self.directory)}
        row = {'session_id': 'session', 'transcript_path': ''}
        header = {'type': 'session_meta', 'payload': {'id': 'session', 'cwd': str(self.directory)}}
        context = {'type': 'turn_context', 'payload': {'approval_policy': 'never', 'sandbox_policy': {'type': 'danger-full-access'}, 'approvals_reviewer': 'user'}}
        bad_records = [
            [context],
            [dict(header, payload={'id': 'other'}), context],
            [dict(header, payload={'id': 'session', 'cwd': '/other'}), context],
            [header],
            [header, dict(context, payload={'approval_policy': 'unknown'})],
            [header, context, dict(header, payload={'id': 'other'})],
        ]
        for records in bad_records:
            with self.subTest(records=records):
                self.transcript.write_text('\n'.join(json.dumps(item) for item in records) + '\n')
                with self.assertRaises(restore.Refuse):
                    restore.codex_rebind_transcript(row, expected, mode)
        for path in [str(self.directory / 'missing.jsonl'), str(self.directory), 'relative.jsonl']:
            with self.subTest(path=path), self.assertRaises(restore.Refuse):
                restore.codex_rebind_transcript(row, dict(expected, transcript=path), mode)

    def test_idle_rebind_timeout_is_visible_and_preserves_lifetime_wait(self):
        import io
        _, record = self.record()
        record['hcom'] = {'name': 'test'}
        child = mock.MagicMock(pid=789)
        child.poll.return_value = None
        child.wait.return_value = 0
        error = io.StringIO()
        with mock.patch.object(restore.subprocess, 'Popen') as launch, mock.patch.object(restore, 'register_live', side_effect=restore.NotReady('pending readiness')), mock.patch.object(restore.time, 'monotonic', side_effect=[0, 31]), mock.patch.object(restore.time, 'sleep') as pause, mock.patch.object(restore.sys, 'stderr', error):
            launch.return_value.__enter__.return_value = child
            self.assertEqual(restore.run_hcom(['hcom', 'r', 'test'], record, 'default', {}, 9), 1)
        child.wait.assert_called_once()
        pause.assert_not_called()
        self.assertIn('registration failed: pending readiness', error.getvalue())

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
        with mock.patch.object(restore, 'hcom_row', return_value=row), mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore, 'run_hcom', return_value=0) as run:
            restore.resume('claude', 'session')
        self.assertEqual(run.call_args.args[0][:7], ['hcom', 'r', 'test', '--go', '--run-here', '--dir', str(self.directory)])
        self.assertIn(restore.DISABLE, run.call_args.args[0])
        self.assertEqual(run.call_args.args[3]['HCOM_DIR'], str(self.directory))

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

    def test_report_retries_only_pending_detection_with_live_original_process(self):
        _, record = self.record()
        server = {'pid': 456, 'identity': 'server'}
        with mock.patch.object(restore, 'report_once', side_effect=[restore.DetectionPending('pending'), server]) as report, mock.patch.object(restore, 'identity', return_value=record['pid_identity']), mock.patch.object(restore.time, 'sleep') as pause:
            self.assertEqual(restore.report(record), server)
        self.assertEqual(report.call_count, 2)
        pause.assert_called_once_with(0.1)
        with mock.patch.object(restore, 'report_once', side_effect=restore.Refuse('different failure')) as report, mock.patch.object(restore.time, 'sleep') as pause:
            with self.assertRaises(restore.Refuse):
                restore.report(record)
        self.assertEqual(report.call_count, 1)
        pause.assert_not_called()

    def test_pending_detection_is_bounded_and_stops_if_process_exits(self):
        _, record = self.record()
        with mock.patch.object(restore, 'report_once', side_effect=restore.DetectionPending('pending')) as report, mock.patch.object(restore, 'identity', return_value=record['pid_identity']), mock.patch.object(restore.time, 'sleep') as pause:
            with self.assertRaises(restore.DetectionPending):
                restore.report(record)
        self.assertEqual(report.call_count, 4)
        self.assertEqual([call.args[0] for call in pause.call_args_list], [0.1, 0.25, 0.5])
        with mock.patch.object(restore, 'report_once', side_effect=restore.DetectionPending('pending')) as report, mock.patch.object(restore, 'identity', return_value=None), mock.patch.object(restore.time, 'sleep') as pause:
            with self.assertRaisesRegex(restore.Refuse, 'client exited'):
                restore.report(record)
        self.assertEqual(report.call_count, 1)
        pause.assert_not_called()

    def test_only_resume_not_accepted_reply_is_retryable(self):
        _, record = self.record()
        reply = mock.MagicMock()
        import struct
        reply.getsockopt.return_value = struct.pack('3i', 456, os.getuid(), 0)
        reply.recv.return_value = b'{"error":{"code":"resume_not_accepted"}}\n'
        with mock.patch.dict(os.environ, {'HERDR_SOCKET_PATH': '/isolated/socket'}), mock.patch.object(restore.socket, 'socket') as sock, mock.patch.object(restore, 'identity', return_value='server'):
            sock.return_value.__enter__.return_value = reply
            with self.assertRaises(restore.DetectionPending):
                restore.report_once(record)
            reply.recv.return_value = b'{"error":{"code":"pane_not_found"}}\n'
            with self.assertRaises(restore.Refuse) as error:
                restore.report_once(record)
            self.assertNotIsInstance(error.exception, restore.DetectionPending)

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

    def test_codex_installer_includes_verified_session_end_event(self):
        changed = install.configure({}, 'codex')
        self.assertEqual(set(changed['hooks']), {'SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'})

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


class ShutdownStopTests(unittest.TestCase):
    """Issue 805: Herdr shutdown stops that HCOM records as pty/killed or a board pause."""

    setUp = RestoreTests.setUp
    record = RestoreTests.record
    codex_mode = RestoreTests.codex_mode

    def shutdown_record(self, client, end_reason, launch_args=('--no-daemon',)):
        path, record = self.record()
        if client == 'codex':
            path.unlink()
            path = self.state / f"{restore.key('codex', 'session')}.json"
            mode = self.codex_mode()
            record.update(client='codex', mode=mode, transcript_mode=mode)
            self.transcript.write_text('\n'.join(json.dumps(item) for item in [
                {'type': 'session_meta', 'payload': {'id': 'session'}},
                {'type': 'turn_context', 'payload': {'approval_policy': 'never', 'sandbox_policy': mode['sandbox'],
                                                     'approvals_reviewer': 'user'}}]) + '\n')
        record['end_reason'] = end_reason
        record['hcom'] = {'directory': str(self.directory), 'name': 'test', 'created_at': 1,
                          'launch_args': list(launch_args), 'batch': 'b1'}
        restore.write_record(path, record)
        return record

    def hcom_events(self, client, *events):
        """events: (instance, data) in id order; a matching stopped snapshot is filled in."""
        database = self.directory / 'hcom.db'
        if database.exists():
            database.unlink()
        with closing(sqlite3.connect(database)) as db:
            db.execute('CREATE TABLE instances (name TEXT)')
            db.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, type TEXT, instance TEXT, data TEXT)')
            for instance, data in events:
                if data['action'] == 'stopped':
                    data = dict(data, snapshot={'name': instance, 'session_id': 'session', 'tool': client,
                                                'directory': str(self.directory), 'created_at': 1,
                                                'launch_args': json.dumps(['--no-daemon'])})
                db.execute('INSERT INTO events (type, instance, data) VALUES (?, ?, ?)', ('life', instance, json.dumps(data)))
            db.commit()

    def resume(self, client):
        with mock.patch.object(restore, 'identity', return_value=None), \
                mock.patch.object(restore, 'run_hcom', return_value=0) as hcom, \
                mock.patch.object(restore.subprocess, 'run') as plain:
            plain.return_value.returncode = 0
            restore.resume(client, 'session')
        return hcom, plain

    def assert_refused(self, client):
        with self.assertRaisesRegex(restore.Refuse, 'intentional or ambiguous stop refused'), \
                mock.patch.object(restore, 'identity', return_value=None), \
                mock.patch.object(restore, 'run_hcom') as hcom, mock.patch.object(restore.subprocess, 'run') as plain:
            restore.resume(client, 'session')
        hcom.assert_not_called()
        plain.assert_not_called()

    READY = ('test', {'action': 'ready', 'batch_id': 'b1'})
    KILLED = ('test', {'action': 'stopped', 'by': 'pty', 'reason': 'killed'})
    PAUSED = ('test', {'action': 'stopped', 'by': 'cli', 'reason': 'external'})

    def test_pty_killed_with_batch_ready_resumes_through_hcom(self):
        for client, end_reason in [('claude', 'other'), ('codex', None)]:
            with self.subTest(client=client):
                self.shutdown_record(client, end_reason)
                self.hcom_events(client, self.READY, self.KILLED)
                hcom, plain = self.resume(client)
                self.assertEqual(hcom.call_args.args[0][:7], ['hcom', 'r', 'test', '--go', '--run-here', '--dir', str(self.directory)])
                self.assertEqual(hcom.call_args.args[3]['HCOM_DIR'], str(self.directory))
                plain.assert_not_called()

    def test_pty_killed_without_batch_ready_is_refused(self):
        for ready in [None, ('test', {'action': 'ready', 'batch_id': 'other-batch'}), ('other', {'action': 'ready', 'batch_id': 'b1'})]:
            with self.subTest(ready=ready):
                self.shutdown_record('codex', None)
                self.hcom_events('codex', *([ready] if ready else []), self.KILLED)
                self.assert_refused('codex')

    def test_ready_under_recovered_previous_name_counts_only_for_same_session(self):
        for session, ready_first, accepted in [('session', True, True), ('other-session', True, False), ('session', False, False)]:
            with self.subTest(session=session, ready_first=ready_first):
                self.shutdown_record('claude', 'other')
                ready = ('old', {'action': 'ready', 'batch_id': 'b1'})
                recovered = ('test', {'action': 'identity_recovered', 'previous_name': 'old', 'session_id': session})
                self.hcom_events('claude', *([ready, recovered] if ready_first else [recovered, ready]), self.KILLED)
                if accepted:
                    hcom, _ = self.resume('claude')
                    self.assertEqual(hcom.call_args.args[0][:3], ['hcom', 'r', 'test'])
                else:
                    self.assert_refused('claude')

    def write_pause(self, **changes):
        pause = {'session_id': 'session', 'hcom_name': 'plug-test', 'client': 'claude', 'pane': 'w1:p1',
                 'paused_at': '2026-12-03T14:04:31.268Z'}
        pause.update(changes)
        directory = self.directory / 'paused'
        directory.mkdir(mode=0o700, exist_ok=True)
        path = directory / 'session.json'
        path.write_text(json.dumps(pause))
        path.chmod(0o600)
        return path

    def test_board_paused_agent_resumes_plain_client_without_hcom(self):
        for client, expected in [('claude', ['claude', '--resume', 'session', *restore.permission_args('claude', 'default')]),
                                 ('codex', ['codex', 'resume', 'session', *restore.permission_args('codex', self.codex_mode())])]:
            with self.subTest(client=client), mock.patch.dict(os.environ, {'HCOM_INSTANCE_NAME': 'test', 'HCOM_DIR': '/x'}):
                self.shutdown_record(client, 'other')
                self.hcom_events(client, self.PAUSED)
                pause = self.write_pause(client=client)
                before = (pause.read_bytes(), pause.stat().st_mtime_ns)
                hcom, plain = self.resume(client)
                hcom.assert_not_called()
                command = plain.call_args.args[0]
                self.assertEqual(command, expected)
                self.assertFalse([name for name in plain.call_args.kwargs['env'] if name.startswith('HCOM_')])
                self.assertEqual((pause.read_bytes(), pause.stat().st_mtime_ns), before)
                pause.unlink()

    def test_pause_directory_follows_board_environment(self):
        self.assertEqual(restore.paused_dir(), self.directory / 'paused')
        with mock.patch.dict(os.environ, {'XDG_STATE_HOME': '/state'}):
            del os.environ['LAT_HCOM_PAUSED_DIR']
            self.assertEqual(restore.paused_dir(), Path('/state/lat/hcom-paused'))
            del os.environ['XDG_STATE_HOME']
            self.assertEqual(restore.paused_dir(), Path.home() / '.local/state/lat/hcom-paused')

    def test_board_pause_mismatch_or_other_stops_are_refused(self):
        cases = [('no pause record', {}, 'other', self.PAUSED),
                 ('session differs', {'session_id': 'other-session'}, 'other', self.PAUSED),
                 ('pane differs', {'pane': 'w9:p9'}, 'other', self.PAUSED),
                 ('name differs', {'hcom_name': 'plug-other'}, 'other', self.PAUSED),
                 ('client differs', {'client': 'codex'}, 'other', self.PAUSED),
                 ('no SessionEnd other', {}, None, self.PAUSED),
                 ('cli killed', {}, 'other', ('test', {'action': 'stopped', 'by': 'cli', 'reason': 'killed'}))]
        for label, changes, end_reason, stop in cases:
            with self.subTest(label):
                self.shutdown_record('claude', end_reason)
                self.hcom_events('claude', self.READY, stop)
                pause = None if label == 'no pause record' else self.write_pause(**changes)
                self.assert_refused('claude')
                if pause:
                    pause.unlink()

if __name__ == '__main__':
    unittest.main()
