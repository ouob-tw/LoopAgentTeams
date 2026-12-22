from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/mass-resume.py'
PANEL = Path(__file__).resolve().parents[2] / 'lat/herdr-panel'
START = '2026-12-21T18:45:42Z'
END = '2026-12-21T18:46:07Z'
INSIDE = '2026-12-21T18:45:42.025000+00:00'
SID = '54d57b4b-1930-49c6-846d-492feca015ed'


def stop(number, name, sid, time=INSIDE, **snapshot):
    return {'id': number, 'instance': name, 'ts': time, 'type': 'life',
            'data': {'action': 'stopped', 'reason': 'exit:other', 'snapshot': {
                'name': name, 'session_id': sid, 'tool': 'claude', 'tag': None,
                'parent_name': None, 'parent_session_id': None, **snapshot}}}


def started(number, name, time='2026-12-22T04:14:43.053998+00:00', action='created'):
    return {'id': number, 'instance': name, 'ts': time, 'type': 'life',
            'data': {'action': action, 'by': 'user', 'is_hcom_launched': True}}


def pane(workspace, number, sid=SID):
    return {'pane_id': f'{workspace}:p{number}', 'tab_id': f'{workspace}:t{number}',
            'workspace_id': workspace, 'terminal_id': 'term_1', 'focused': False, 'revision': 1,
            'agent_status': 'idle', 'agent': 'claude',
            'agent_session': {'agent': 'claude', 'kind': 'id', 'source': 'herdr:claude', 'value': sid}}


def session_status(number, name, sid, time='2026-12-22T06:13:25.603187+00:00'):
    return {'id': number, 'instance': name, 'ts': time, 'type': 'status',
            'data': {'context': 'start', 'session': sid, 'status': 'listening'}}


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
        self.unmoved = []
        self.move_result = {}
        self.during_move = None
        self.panes = []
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
        events = [row for row in fixture['events'] if row['data'].get('action') == 'stopped']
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
    elif args[:9] == ['events', '--type', 'life', '--action', 'created', '--action', 'ready',
                      '--action', 'started']:
        assert len(args) == 14 and args[9] == '--sql' and args[11] == '--last' and args[13] == '--full', args
        match = re.fullmatch(r"id > (\d+) AND instance IN \(('[A-Za-z0-9_-]+'(?:, '[A-Za-z0-9_-]+')*)\)", args[10])
        assert match and int(args[12]) > 0, args
        names = [name.strip("'") for name in match[2].split(', ')]
        rows = [row for row in sorted(fixture['events'], key=lambda event: event['id'])
                if row['id'] > int(match[1]) and row['instance'] in names
                and row['data'].get('action') in ('created', 'ready', 'started')]
        for row in rows[-int(args[12]):]:
            print(json.dumps(row))
    elif args[:4] == ['events', '--type', 'status', '--sql']:
        assert len(args) == 8 and args[5] == '--last' and args[7] == '--full' and int(args[6]) > 0, args
        one = (r"SELECT MIN\(id\) FROM events WHERE type = 'status' AND id > (\d+) AND instance <> '([\w-]+)' "
               r"AND json_extract\(data, '\$\.session'\) = '([\w-]+)'")
        assert re.fullmatch(rf"id IN \({one}(?: UNION ALL {one})*\)", args[4]), args
        found = {}
        for first, name, sid in re.findall(one, args[4]):
            for row in sorted(fixture['events'], key=lambda event: event['id']):
                if (row['type'] == 'status' and row['id'] > int(first) and row['instance'] != name
                        and row['data']['session'] == sid):
                    found[row['id']] = row
                    break
        for number in sorted(found)[-int(args[6]):]:
            print(json.dumps(found[number]))
    elif args == ['list', '--json']:
        print(json.dumps(fixture['running']))
    elif len(args) == 3 and args[0] == 'r' and args[2] == '--go':
        if any(row.get('base_name', row['name']) == args[1] for row in fixture['running']):
            print('Agent is still running', file=sys.stderr)
            sys.exit(1)
        if args[1] in fixture['resume_failures']:
            print('resume error', file=sys.stderr)
            sys.exit(1)
        row = max((row for row in fixture['events']
                   if row['instance'] == args[1] and row['data'].get('action') == 'stopped'),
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
    known = [row['launch_context']['pane_id'] for row in fixture['running'] if row.get('launch_context')]
    if args[2] not in known + [row['pane_id'] for row in fixture['panes']]:
        print(json.dumps({'error': {'code': 'pane_not_found', 'message': f'pane {args[2]} not found'},
                          'id': 'cli:pane:move'}))
        sys.exit(1)
    if args[4] in fixture['move_failures']:
        print('workspace not found', file=sys.stderr)
        sys.exit(1)
    # Response shape of herdr 0.9.5 (`herdr api schema --json`): the pane gets a new ID.
    workspace = 'elsewhere' if args[4] in fixture['unmoved'] else args[4]
    moved = {'pane_id': f'{workspace}:p99', 'tab_id': f'{workspace}:t99', 'workspace_id': workspace,
             'terminal_id': 'term_9', 'focused': False, 'agent_status': 'idle', 'revision': 1,
             **fixture['move_result'].get('pane', {})}
    if fixture['during_move'] is not None:
        Path(fixture['config_dir'], 'bindings.json').write_text(json.dumps(fixture['during_move']))
    print(json.dumps({'id': 'cli:pane:move', 'result': {'type': 'pane_move', 'move_result': {
        'changed': workspace == args[4], 'reason': None,
        'previous_pane_id': fixture['move_result'].get('previous_pane_id', args[2]),
        'previous_tab_id': 'new:t1', 'previous_workspace_id': 'new', 'pane': moved,
        'target_layout': {}, 'focused_pane_id': moved['pane_id']}}}))
elif args == ['pane', 'list']:
    print(json.dumps({'id': 'cli:pane:list', 'result': {'type': 'pane_list', 'panes': fixture['panes']}}))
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
            'panes': self.panes, 'unmoved': self.unmoved,
            'move_result': self.move_result, 'during_move': self.during_move,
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
        controllers, others = result.stdout.split('Top-level agents without')
        self.assertNotIn('unknown', controllers)
        self.assertEqual(controllers.count('takolu'), 1)
        self.assertNotIn('child', controllers)
        self.assertIn('unknown', others)
        self.assertNotIn('outside', result.stdout)
        self.assertEqual([call[:2] for call in self.calls()], [['hcom', 'events']] * 3)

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

    def saved_bindings(self):
        return json.loads((self.config_dir / 'bindings.json').read_text())['bindings']

    def test_moving_a_resumed_controller_updates_its_binding_for_the_next_stop(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('other', 'other-sid', 'work-b')
        before = {sid: dict(entry) for sid, entry in self.bindings.items()}
        self.events = [stop(1, 'takolu', SID)]

        self.cli('--resume')

        after = self.saved_bindings()
        confirmed = datetime.fromisoformat(after[SID].pop('pane_confirmed_at'))
        self.assertLess(abs(datetime.now(timezone.utc) - confirmed), timedelta(minutes=1))
        self.assertEqual(after, {'other-sid': before['other-sid'], SID: {
            **before[SID], 'herdr_workspace': 'work-a', 'herdr_tab': 'work-a:t99',
            'herdr_pane': 'work-a:p99', 'launch_pane': 'new:takolu'}})
        self.bindings = after
        self.events += [started(2, 'takolu'), stop(3, 'takolu', SID, '2026-12-23T01:00:00+00:00')]
        result = self.cli(start='2026-12-23T00:00:00Z', end='2026-12-23T02:00:00Z')
        self.assertIn('takolu\twork-a\t2026-12-23T01:00:00Z\texit:other\tpending live check', result.stdout)

    def test_pane_moved_by_hand_and_then_stopped_goes_back_to_the_new_workspace(self):
        # The incident: resumed into one workspace, moved by hand to another, stopped again.
        self.controller('takolu', SID, 'work-wrong')
        self.panes = [pane('work-own', 5), pane('work-wrong', 6, 'someone-else')]
        self.events = [stop(1, 'takolu', SID)]
        self.assertIn('takolu\twork-wrong\t', self.cli().stdout)
        subprocess.run([sys.executable, '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import bindings; '
                        'assert bindings.follow_pane(sys.argv[2])', str(PANEL), SID],
                       env=self.env, cwd=self.root, check=True, timeout=10)
        self.bindings, self.panes = self.saved_bindings(), []

        result = self.cli('--resume')

        self.assertIn('takolu: resumed and moved to work-own', result.stdout)
        self.assertIn(['herdr', 'pane', 'move', 'new:takolu', '--workspace', 'work-own', '--new-tab'],
                      self.calls())

    def test_pane_left_in_another_workspace_is_a_failure_and_keeps_the_binding(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.unmoved = ['work-a']

        result = self.cli('--resume', code=1)

        self.assertIn('takolu: resumed, but could not move to work-a', result.stdout)
        self.assertEqual(self.saved_bindings(), self.bindings)

    def test_move_answer_about_another_pane_or_session_is_a_failure_and_keeps_the_binding(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        for answer in ({'previous_pane_id': 'someone:p1'},
                       {'pane': {'agent': 'claude', 'agent_session': {'value': 'other-sid'}}},
                       {'pane': {'agent': 'codex'}}):
            with self.subTest(answer=answer):
                self.move_result = answer
                result = self.cli('--resume', code=1)
                self.assertIn('takolu: resumed, but could not move to work-a', result.stdout)
                self.assertEqual(self.saved_bindings(), self.bindings)

    def test_move_answer_naming_the_same_session_is_recorded(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.move_result = {'pane': {'agent': 'claude', 'agent_session': {'value': SID}}}
        self.cli('--resume')
        self.assertEqual(self.saved_bindings()[SID]['herdr_pane'], 'work-a:p99')

    def test_binding_changed_during_the_move_is_kept(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        newer = dict(self.bindings[SID], herdr_workspace='work-new', herdr_pane='work-new:p3')
        self.during_move = {'version': 2, 'bindings': {SID: newer}}
        result = self.cli('--resume')
        self.assertIn('takolu: resumed and moved to work-a; its binding got a newer location meanwhile, which was kept',
                      result.stdout)
        self.assertEqual(self.saved_bindings(), {SID: newer})

    def test_binding_deleted_during_the_move_is_not_recreated(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.during_move = {'version': 2, 'bindings': {}}
        result = self.cli('--resume', code=1)
        self.assertIn('takolu: resumed and moved to work-a, but its binding no longer exists', result.stdout)
        self.assertEqual(self.saved_bindings(), {})

    def test_session_hook_binding_of_the_launch_pane_during_the_move_gets_the_new_location(self):
        # The resumed client's session hook writes the pane it was launched in, which has just moved.
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.during_move = {'version': 2, 'bindings': {SID: dict(
            self.bindings[SID], herdr_workspace='new', herdr_pane='new:takolu', launch_pane='new:takolu')}}
        self.cli('--resume')
        self.assertEqual(self.saved_bindings()[SID]['herdr_pane'], 'work-a:p99')

    def test_controller_resumed_under_another_name_is_marked_and_skipped(self):
        transcript = f'/home/u/.gemini/antigravity-cli/brain/{SID}/.system_generated/logs/transcript_full.jsonl'
        self.controller('kelova', SID, 'work-new', client='agy')
        self.controller('takolu', 'claude-sid', 'work-a')
        self.controller('down', 'down-sid', 'work-c')
        self.events = [session_status(1, 'before', 'down-sid'),
                       stop(2, 'kelova', None, tool='antigravity', transcript_path=transcript),
                       stop(3, 'takolu', 'claude-sid'), stop(4, 'down', 'down-sid'), stop(5, 'plain', 'plain-sid'),
                       session_status(6, 'down', 'down-sid'),  # A late report of the stopped agent itself.
                       session_status(7, 'disu', SID), session_status(8, 'verume', SID, '2026-12-22T07:00:00+00:00'),
                       session_status(9, 'second', 'claude-sid'), session_status(10, 'third', 'plain-sid')]
        result = self.cli('--resume')
        note = 'already resumed at 2026-12-22T06:13:25.603187Z as '
        for name, later in (('kelova', 'disu'), ('takolu', 'second')):
            self.assertRegex(result.stdout, rf'{name}\t.*{note}{later}, so this workspace may not be the original')
        self.assertRegex(result.stdout, rf'plain\t.*{note}third')
        self.assertRegex(result.stdout, r'down\twork-c\t.*\tpending live check')
        self.assertIn('takolu: skipped (resumed later as second)', result.stdout)
        self.assertEqual([call[2] for call in self.calls() if call[:2] == ['hcom', 'r']], ['down'])

    def test_listing_shows_when_the_pane_was_last_confirmed(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('older', 'older-sid', 'work-b')
        self.controller('unbound', 'unbound-sid')
        self.bindings[SID]['pane_confirmed_at'] = '2026-12-21T18:45:01Z'
        self.events = [stop(1, 'takolu', SID), stop(2, 'older', 'older-sid'), stop(3, 'unbound', 'unbound-sid')]
        result = self.cli()
        self.assertRegex(result.stdout, r'Controller\t.*\tPane last confirmed \(UTC\)\n')
        self.assertRegex(result.stdout, r'takolu\twork-a\t.*\t2026-12-21T18:45:01Z\n')
        self.assertRegex(result.stdout, r'older\twork-b\t.*\tunconfirmed\n')
        self.assertRegex(result.stdout, r'unbound\tunknown\t.*\t-\n')

    def test_full_start_history_warns_that_resumes_may_be_missing(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID), stop(2, 'busy', 'busy-sid'), started(3, 'takolu')]
        self.assertNotIn('Warning', self.cli().stderr)
        self.events += [started(4 + n, 'busy', action='ready') for n in range(10_000)]
        result = self.cli()
        self.assertIn('Warning: HCOM reached the event limit', result.stderr)

    def test_controller_resumed_after_the_listed_stop_has_an_uncertain_workspace(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('older', 'older-sid', 'work-b')
        self.controller('down', 'down-sid', 'work-c')
        self.events = [started(1, 'down', '2026-12-21T10:00:00+00:00'), stop(2, 'takolu', SID),
                       stop(3, 'older', 'older-sid'), stop(4, 'down', 'down-sid'),
                       started(5, 'takolu'), started(6, 'takolu', '2026-12-22T04:14:49+00:00', 'ready'),
                       started(7, 'older', action='ready'),
                       stop(8, 'older', 'older-sid', '2026-12-22T05:00:00+00:00')]
        self.running = [{'name': 'takolu', 'base_name': 'takolu', 'session_id': SID}]

        result = self.cli()

        note = 'already resumed at 2026-12-22T04:14:43.053998Z, so this workspace may not be the original'
        for name, workspace in (('takolu', 'work-a'), ('older', 'work-b')):
            self.assertIn(f'{name}\t{workspace}\t2026-12-21T18:45:42.025000Z\texit:other\t{note}', result.stdout)
        self.controller('takolu', SID, 'work-a', status='inactive')
        self.assertIn(f'exit:other\tskipped (LAT session deactivated); {note}', self.cli().stdout)
        self.assertIn('down\twork-c\t2026-12-21T18:45:42.025000Z\texit:other\tpending live check', result.stdout)

    def test_top_level_agents_without_lat_record_are_listed_apart_and_never_touched(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID), stop(2, 'plain', 'plain-sid'),
                       stop(3, 'again', 'again-sid'), started(4, 'again'),
                       stop(5, 'worker', 'worker-sid', tag='takolu-r1-2'),
                       stop(6, 'sub', 'sub-sid', parent_name='plain'),
                       stop(7, 'nosid', None, tool='codex'), stop(8, 'script', None, tool='adhoc')]
        for args in ((), ('--resume',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                controllers, others = result.stdout.split('Top-level agents without a matching LAT session record')
                self.assertNotIn('plain', controllers)
                self.assertIn('plain\t2026-12-21T18:45:42.025000Z\texit:other\thcom r plain --go\t', others)
                self.assertRegex(others, r'again\t.*\thcom r again --go\talready resumed at 2026-12-22T04:14:43')
                self.assertRegex(others, r'nosid\t.*\tHCOM stop record has no session ID')
                self.assertRegex(others, r'worker\t.*\thcom r worker --go\tuncertain: tagged takolu-r1-2')
                self.assertNotIn('worker', controllers)
                for hidden in ('sub\t', 'script'):
                    self.assertNotIn(hidden, result.stdout)
        self.assertEqual([call[2] for call in self.calls() if call[:2] == ['hcom', 'r']], ['takolu'])

    def test_window_with_only_plain_agents_still_lists_them(self):
        self.events = [stop(1, 'plain', 'plain-sid')]
        result = self.cli('--resume')
        self.assertIn('No LAT controllers stopped in this window.', result.stdout)
        self.assertIn('hcom r plain --go', result.stdout)
        self.assertFalse(any(call[1] == 'r' for call in self.calls()))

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
