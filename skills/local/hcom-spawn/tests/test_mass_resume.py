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
        assert '--full' in args, args
        events = fixture['events']
        if '--after' in args:
            start = args[args.index('--after') + 1]
            end = args[args.index('--before') + 1]
            events = [row for row in events if start <= row['ts'] < end]
        if '--sql' in args:
            query = args[args.index('--sql') + 1]
            match = re.fullmatch(r"instance = '([A-Za-z0-9_-]+)'", query)
            assert match, query
            events = [row for row in events if row['instance'] == match[1]]
        limit = int(args[args.index('--last') + 1]) if '--last' in args else 20
        for row in sorted(events, key=lambda event: event['id'])[-limit:]:
            print(json.dumps(row))
    elif args == ['list', '--json']:
        print(json.dumps(fixture['running']))
    elif len(args) == 3 and args[0] == 'r' and args[2] == '--go':
        if args[1] in fixture['resume_failures']:
            print('resume error', file=sys.stderr)
            sys.exit(1)
        row = max((row for row in fixture['events'] if row['instance'] == args[1]),
                  key=lambda event: event['id'])
        snapshot = row['data']['snapshot']
        name = f"{snapshot['tag']}-{args[1]}" if snapshot['tag'] else args[1]
        fixture['running'].append({
            'name': name, 'base_name': args[1], 'session_id': snapshot['session_id'],
            'launch_context': {'pane_id': f"new:{args[1]}", 'terminal_preset_effective': 'herdr'}})
        Path('fixture.json').write_text(json.dumps(fixture))
    else:
        raise AssertionError(args)
elif args[:2] == ['pane', 'move']:
    assert len(args) == 6 and args[3] == '--workspace' and args[-1] == '--new-tab', args
    if args[4] in fixture['move_failures']:
        print('workspace not found', file=sys.stderr)
        sys.exit(1)
else:
    raise AssertionError(args)
''')
            fake.chmod(0o700)

    def controller(self, name, sid, workspace=None, client='claude'):
        states = self.root / 'lat2/sessions'
        states.mkdir(parents=True, exist_ok=True)
        (states / f'{client}-{sid}.json').write_text(json.dumps({
            'version': 2, 'client': client, 'session_id': sid, 'agent': name,
            'workspace': '/projects/controller', 'status': 'active'}))
        if workspace:
            self.bindings[sid] = {'session_id': sid, 'hcom_name': name, 'client': client,
                                  'workspace': '/projects/controller',
                                  'herdr_workspace': workspace, 'herdr_pane': 'old:pane'}

    def cli(self, *args, code=0, start=START, end=END):
        (self.root / 'bindings.json').write_text(json.dumps({
            'version': 2, 'bindings': self.bindings}))
        (self.root / 'fixture.json').write_text(json.dumps({
            'events': self.events, 'running': self.running,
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

        result = self.cli()

        self.assertIn('kelova\twork-agy\t2026-12-21T18:45:42.025000Z', result.stdout)

    def test_invalid_window_never_calls_hcom(self):
        self.cli('--resume', code=2, start='2026-12-21T18:45:42')
        self.cli('--resume', code=2, start=END, end=START)
        self.assertEqual(self.calls(), [])
