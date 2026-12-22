import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/mass-resume.py'
START = '2026-12-21T18:45:42Z'
END = '2026-12-21T18:46:07Z'
INSIDE = '2026-12-21T18:45:42.025000+00:00'
SID = '54d57b4b-1930-49c6-846d-492feca015ed'


def stop(number, name, sid, time=INSIDE, **snapshot):
    return {'id': number, 'instance': name, 'ts': time, 'type': 'life',
            'data': {'action': 'stopped', 'reason': 'exit:other', 'snapshot': {
                'name': name, 'session_id': sid, 'tool': 'claude', 'tag': None,
                'parent_name': None, 'parent_session_id': None, **snapshot}}}


class MassResumeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.env = {'PATH': directory.name, 'HOME': directory.name,
                    'XDG_STATE_HOME': directory.name, 'HERDR_PLUGIN_CONFIG_DIR': directory.name,
                    'HCOM_INSTANCE_NAME': 'operator'}
        self.events = []
        self.bindings = {}
        self.running = []
        self.resume_failures = []
        self.move_failures = []
        self.starts_during_stop_check = {}
        self.bindings_text = None
        self.config_dir = self.root
        for tool in ('hcom', 'herdr'):
            fake = self.root / tool
            fake.write_text(f'#!{sys.executable}\n' + r'''
import json
from pathlib import Path
import re
import sys

tool = Path(sys.argv[0]).name
args = sys.argv[1:]
with Path('calls.jsonl').open('a') as out:
    print(json.dumps([tool, *args]), file=out)
fixture = json.loads(Path('fixture.json').read_text())
if tool == 'hcom':
    assert args[-2:] == ['--name', 'operator'], args
    args = args[:-2]
    if args[:5] == ['events', '--type', 'life', '--action', 'stopped']:
        assert args[:6] == ['events', '--type', 'life', '--action', 'stopped', '--full'], args
        events = fixture['events']
        if len(args) == 12 and args[6:12:2] == ['--after', '--before', '--last']:
            start, end, count = args[7:12:2]
            assert all(re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}', value)
                       for value in (start, end)), args
            assert count.isascii() and count.isdecimal() and int(count) > 0, args
            events = [row for row in events if start <= row['ts'] < end]
            limit = int(count)
        elif len(args) == 10 and args[6] == '--sql' and args[8:] == ['--last', '1']:
            match = re.fullmatch(r"instance = '([A-Za-z0-9_-]+)'", args[7])
            assert match, args
            events = [row for row in events if row['instance'] == match[1]]
            limit = 1
            if row := fixture['starts_during_stop_check'].pop(match[1], None):
                fixture['running'].append(row)
                Path('fixture.json').write_text(json.dumps(fixture))
        else:
            raise AssertionError(args)
        for row in sorted(events, key=lambda event: event['id'])[-limit:]:
            print(json.dumps(row))
    elif args == ['list', '--json']:
        print(json.dumps(fixture['running']))
    elif len(args) == 3 and args[0] == 'r' and args[2] == '--go':
        if any(row.get('base_name', row['name']) == args[1] for row in fixture['running']):
            print('Agent is still running', file=sys.stderr)
            sys.exit(1)
        if args[1] in fixture['resume_failures']:
            print('resume error', file=sys.stderr)
            sys.exit(1)
        row = max((row for row in fixture['events'] if row['instance'] == args[1]),
                  key=lambda event: event['id'])
        snapshot = row['data']['snapshot']
        if not snapshot.get('session_id'):
            print('Agent has no session ID', file=sys.stderr)
            sys.exit(1)
        name = f"{snapshot['tag']}-{args[1]}" if snapshot['tag'] else args[1]
        fixture['running'].append({
            'name': name, 'base_name': args[1], 'session_id': snapshot['session_id'],
            'launch_context': {'pane_id': f"new:{args[1]}", 'terminal_preset_effective': 'herdr'}})
        Path('fixture.json').write_text(json.dumps(fixture))
    else:
        raise AssertionError(args)
elif args == ['plugin', 'config-dir', 'lat.panel']:
    print(fixture['config_dir'])
elif args[:2] == ['pane', 'move']:
    assert len(args) == 6 and args[3] == '--workspace' and args[-1] == '--new-tab', args
    if args[4] in fixture['move_failures']:
        print('workspace not found', file=sys.stderr)
        sys.exit(1)
else:
    raise AssertionError(args)
''')
            fake.chmod(0o700)

    def controller(self, name, sid, workspace=None, client='claude', **record):
        states = self.root / 'lat2/sessions'
        states.mkdir(parents=True, exist_ok=True)
        (states / f'{client}-{sid}.json').write_text(json.dumps({
            'version': 2, 'client': client, 'session_id': sid, 'agent': name,
            'workspace': '/projects/controller', 'status': 'active', **record}))
        if workspace:
            self.bindings[sid] = {'session_id': sid, 'hcom_name': name, 'client': client,
                                  'workspace': '/projects/controller',
                                  'herdr_workspace': workspace, 'herdr_pane': 'old:pane'}

    def cli(self, *args, code=0, start=START, end=END):
        self.config_dir.mkdir(exist_ok=True)
        binding_path = self.config_dir / 'bindings.json'
        if not binding_path.is_dir():
            binding_path.write_text(self.bindings_text if self.bindings_text is not None else
                                    json.dumps({'version': 2, 'bindings': self.bindings}))
        (self.root / 'fixture.json').write_text(json.dumps({
            'events': self.events, 'running': self.running,
            'starts_during_stop_check': self.starts_during_stop_check,
            'config_dir': str(self.config_dir),
            'resume_failures': self.resume_failures, 'move_failures': self.move_failures}))
        result = subprocess.run([sys.executable, str(SCRIPT), '--from', start, '--to', end, *args],
                                env=self.env, cwd=self.root, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result

    def calls(self):
        path = self.root / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_default_lists_only_the_matching_lat_controller_without_live_actions(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('outside', 'outside-sid')
        self.events = [
            stop(1, 'takolu', SID, '2026-12-21T18:45:41.999999+00:00'),
            stop(2, 'takolu', SID),
            stop(3, 'child', 'child-sid', tag='takolu-r1-2'),
            stop(4, 'unknown', 'unknown-sid'),
            stop(5, 'takolu', 'unrelated-sid'),
            stop(6, 'outside', 'outside-sid', '2026-12-21T18:46:07.000000+00:00'),
        ]

        result = self.cli()

        self.assertIn('takolu\twork-a\t2026-12-21T18:45:42.025000Z\texit:other', result.stdout)
        self.assertNotIn('child', result.stdout)
        self.assertNotIn('unknown', result.stdout)
        self.assertNotIn('outside', result.stdout)
        self.assertEqual(result.stdout.count('takolu'), 1)
        self.assertEqual([call[:2] for call in self.calls()], [['hcom', 'events']])

    def test_resume_skips_live_superseded_and_child_agents_then_moves_the_new_pane(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('already', 'running-sid', 'work-b')
        self.controller('older', 'older-sid', 'work-c')
        self.controller('unbound', 'unbound-sid')
        self.controller('native-child', 'child-sid', 'work-d')
        self.events = [
            stop(0, 'takolu', SID),
            stop(1, 'takolu', SID),
            stop(2, 'already', 'running-sid'),
            stop(3, 'older', 'older-sid'),
            stop(4, 'unbound', 'unbound-sid'),
            stop(5, 'native-child', 'child-sid', parent_session_id=SID),
            stop(6, 'older', 'older-sid', '2026-12-21T18:47:07.000000+00:00'),
        ]
        self.running = [{'name': 'already', 'base_name': 'already', 'session_id': 'running-sid'}]

        result = self.cli('--resume')

        commands = [call for call in self.calls() if call[1] in ('r', 'pane')]
        self.assertEqual(commands, [
            ['hcom', 'r', 'takolu', '--go', '--name', 'operator'],
            ['herdr', 'pane', 'move', 'new:takolu', '--workspace', 'work-a', '--new-tab'],
            ['hcom', 'r', 'unbound', '--go', '--name', 'operator'],
        ])
        self.assertIn('takolu: resumed and moved to work-a', result.stdout)
        self.assertIn('already: skipped (already running)', result.stdout)
        self.assertIn('older: skipped (a newer stop exists)', result.stdout)
        self.assertIn('unbound: resumed (original workspace unknown)', result.stdout)

    def test_failed_resume_and_failed_move_are_reported_and_recovery_continues(self):
        self.controller('wrong', 'wrong-sid', 'work-missing')
        self.controller('fail', 'fail-sid', 'work-fail')
        self.controller('ok', 'ok-sid', 'work-ok')
        self.events = [stop(1, 'wrong', 'wrong-sid'), stop(2, 'fail', 'fail-sid'),
                       stop(3, 'ok', 'ok-sid')]
        self.resume_failures = ['fail']
        self.move_failures = ['work-missing']

        result = self.cli('--resume', code=1)

        self.assertIn('wrong: resumed, but could not move to work-missing', result.stdout)
        self.assertIn('fail: resume failed', result.stdout)
        self.assertIn('ok: resumed and moved to work-ok', result.stdout)
        self.assertFalse(any('new:fail' in call for call in self.calls()))

    def test_antigravity_controller_without_hcom_session_id_uses_the_transcript_path(self):
        self.controller('route-kelova', SID, 'work-agy', client='agy')
        self.events = [stop(1, 'kelova', None, tag='route', tool='antigravity',
                            transcript_path=f'/home/u/.gemini/antigravity-cli/brain/{SID}'
                                            '/.system_generated/logs/transcript_full.jsonl')]

        for args in ((), ('--resume',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                self.assertIn('kelova\twork-agy\t2026-12-21T18:45:42.025000Z', result.stdout)
                self.assertIn('manual resume needed', result.stdout)
        self.assertFalse(any(call[1] in ('r', 'pane') for call in self.calls()))

    def test_controller_that_starts_during_stop_check_is_skipped(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.starts_during_stop_check['takolu'] = {
            'name': 'takolu', 'base_name': 'takolu', 'session_id': SID}

        result = self.cli('--resume')

        self.assertIn('takolu: skipped (already running)', result.stdout)
        self.assertFalse(any(call[1] in ('r', 'pane') for call in self.calls()))

    def test_intentionally_retired_controllers_are_listed_and_skipped(self):
        self.controller('previous', 'handover-sid', status='inactive', successor='next')
        self.controller('closed', 'closed-sid', status='inactive', force_reason='user-close')
        self.controller('deactivated', 'deactivated-sid', status='inactive', force_reason=None)
        self.events = [stop(1, 'previous', 'handover-sid'), stop(2, 'closed', 'closed-sid'),
                       stop(3, 'deactivated', 'deactivated-sid')]

        for args in ((), ('--resume',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                for name, reason in [('previous', 'LAT handover'), ('closed', 'LAT session closed'),
                                     ('deactivated', 'LAT session deactivated')]:
                    self.assertIn(f'{name}\tunknown\t2026-12-21T18:45:42.025000Z\texit:other'
                                  f'\tskipped ({reason})', result.stdout)
        self.assertFalse(any(call[1] in ('r', 'pane') for call in self.calls()))

    def test_optional_config_discovery_uses_herdr_for_a_custom_directory(self):
        self.env.pop('HERDR_PLUGIN_CONFIG_DIR')
        self.config_dir = self.root / 'custom'
        self.controller('takolu', SID, 'work-custom')
        self.events = [stop(1, 'takolu', SID)]

        result = self.cli()

        self.assertIn('takolu\twork-custom\t', result.stdout)
        self.assertIn(['herdr', 'plugin', 'config-dir', 'lat.panel'], self.calls())

    def test_invalid_or_unreadable_bindings_file_warns_and_recovers(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        for broken in ('invalid JSON', '[]', '{"version": 2, "bindings": null}', None):
            with self.subTest(broken=broken):
                self.bindings_text = broken
                if broken is None:
                    (self.root / 'bindings.json').rename(self.root / 'invalid-bindings')
                    (self.root / 'bindings.json').mkdir()
                result = self.cli('--resume')
                self.assertIn('Warning: cannot read Herdr workspace bindings', result.stderr)
                self.assertIn('takolu: resumed (original workspace unknown)', result.stdout)

    def test_invalid_binding_entry_does_not_hide_sibling_workspaces(self):
        self.controller('takolu', SID)
        self.bindings[SID] = None
        self.controller('other', 'other-sid', 'work-b')
        self.events = [stop(1, 'takolu', SID), stop(2, 'other', 'other-sid')]

        result = self.cli('--resume')

        self.assertIn('Warning: invalid Herdr workspace binding for takolu', result.stderr)
        self.assertIn('takolu: resumed (original workspace unknown)', result.stdout)
        self.assertIn('other: resumed and moved to work-b', result.stdout)

    def test_invalid_window_never_calls_hcom(self):
        self.cli('--resume', code=2, start='2026-12-21T18:45:42')
        self.cli('--resume', code=2, start=END, end=START)
        self.assertEqual(self.calls(), [])
