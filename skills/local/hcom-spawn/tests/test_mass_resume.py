from datetime import datetime, timedelta, timezone
import json
import shutil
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
                'launch_args': ['--model', 'claude-opus-5-6'],
                'parent_name': None, 'parent_session_id': None, **snapshot}}}


def started(number, name, sid, time='2026-12-22T04:14:43.053998+00:00', context='start'):
    """HCOM's status row when a client starts or resumes a session. Its `created` row names no session."""
    return {'id': number, 'instance': name, 'ts': time, 'type': 'status',
            'data': {'context': context, 'position': 1, 'session': sid, 'status': 'listening'}}


def pane(workspace, number, sid=SID):
    return {'pane_id': f'{workspace}:p{number}', 'tab_id': f'{workspace}:t{number}',
            'workspace_id': workspace, 'terminal_id': 'term_1', 'focused': False, 'revision': 1,
            'agent_status': 'idle', 'agent': 'claude',
            'agent_session': {'agent': 'claude', 'kind': 'id', 'source': 'herdr:claude', 'value': sid}}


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
        self.moved = {}
        self.new_names = {}
        self.move_result = {}
        self.during_move = None
        self.panes = []
        self.workspaces = None
        self.notice = ''
        self.focused_workspace = None
        self.starts_during_stop_check = {}
        self.missing_stops = []
        self.stop_errors = []
        self.bindings_text = None
        self.config_dir = self.root
        for tool in ('hcom', 'herdr'):
            fake = self.root / tool
            fake.write_text(f'#!{sys.executable}\n' + r'''
import json, os
from pathlib import Path
import re
import sys

tool = Path(sys.argv[0]).name
args = sys.argv[1:]
with Path('calls.jsonl').open('a') as out:
    print(json.dumps([tool, *args]), file=out)
fixture = json.loads(Path('fixture.json').read_text())
if tool == 'hcom':
    if args != ['list', '--json']:
        assert args[-2] == '--name', args
        if args[-1] != 'operator' and args[-1] not in [row['name'] for row in fixture['running']]:
            print(f"Error: Instance '{args[-1]}' not found.", file=sys.stderr)
            sys.exit(1)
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
            if match[1] in fixture['stop_errors']:
                sys.exit(1)
            events = [] if match[1] in fixture['missing_stops'] else [
                row for row in events if row['instance'] == match[1]]
            limit = 1
            if row := fixture['starts_during_stop_check'].pop(match[1], None):
                fixture['running'].append(row)
                Path('fixture.json').write_text(json.dumps(fixture))
        else:
            raise AssertionError(args)
        for row in sorted(events, key=lambda event: event['id'])[-limit:]:
            print(json.dumps(row))
        print(fixture['notice'], end='')
    elif args[:4] == ['events', '--type', 'status', '--sql']:
        assert len(args) == 8 and args[5] == '--last' and args[7] == '--full' and int(args[6]) > 0, args
        one = (r"SELECT MIN\(id\) FROM events WHERE type = 'status' AND id > (\d+) "
               r"AND json_extract\(data, '\$\.context'\) = 'start' "
               r"AND json_extract\(data, '\$\.session'\) = '([\w-]+)'")
        assert re.fullmatch(rf"id IN \({one}(?: UNION ALL {one})*\)", args[4]), args
        found = {}
        for first, sid in re.findall(one, args[4]):
            for row in sorted(fixture['events'], key=lambda event: event['id']):
                if (row['type'] == 'status' and row['id'] > int(first) and row['data']['context'] == 'start'
                        and row['data']['session'] == sid):
                    found[row['id']] = row
                    break
        for number in sorted(found)[-int(args[6]):]:
            print(json.dumps(found[number]))
        print(fixture['notice'], end='')
    elif args == ['list', '--json']:
        if fixture['running'] is None:
            sys.exit(1)
        print(json.dumps(fixture['running']))
    elif args[0] == 'r':
        options = args[2:]
        if options[:3] == ['--terminal', 'herdr', '--no-run-here']:
            options = options[3:]
        assert options.pop(0) == '--go', args
        clear_tag = bool(options and options[0] == '--tag=')
        if clear_tag:
            options.pop(0)
        assert not options or len(options) == 2 and options[0] == '--model', args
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
        base = fixture['new_names'].get(args[1], args[1])
        tag = snapshot['tag'] or os.environ.get('HCOM_TAG')
        name = f'{tag}-{base}' if tag else base
        where = fixture['focused_workspace'] or os.environ.get('HERDR_WORKSPACE_ID')
        pane = f"{where or 'new'}:{args[1]}"
        if where:
            fixture['panes'].append({'pane_id': pane, 'tab_id': where + ':t9', 'workspace_id': where})
        fixture['running'].append({
            'name': name, 'base_name': base, 'session_id': snapshot['session_id'],
            'tool': snapshot['tool'], 'status': 'listening',
            'launch_context': {'pane_id': pane, 'terminal_preset_effective': 'herdr'}})
        Path('fixture.json').write_text(json.dumps(fixture))
    else:
        raise AssertionError(args)
elif args == ['plugin', 'config-dir', 'lat.panel']:
    print(fixture['config_dir'])
elif args[:2] == ['pane', 'move']:
    assert args[3:5] == ['--new-tab', '--workspace'] and args[6:] == ['--no-focus'], args
    known = [row['launch_context']['pane_id'] for row in fixture['running'] if row.get('launch_context')]
    if args[2] not in known + [row['pane_id'] for row in fixture['panes']]:
        print(json.dumps({'error': {'code': 'pane_not_found', 'message': f'pane {args[2]} not found'},
                          'id': 'cli:pane:move'}))
        sys.exit(1)
    if args[5] in fixture['move_failures']:
        print('workspace not found', file=sys.stderr)
        sys.exit(1)
    # Response shape of herdr 0.9.5 (`herdr api schema --json`): the pane gets a new ID.
    workspace = 'elsewhere' if args[5] in fixture['unmoved'] else args[5]
    moved = {'pane_id': f'{workspace}:p99', 'tab_id': f'{workspace}:t99', 'workspace_id': workspace,
             'terminal_id': 'term_9', 'focused': False, 'agent_status': 'idle', 'revision': 1,
             **fixture['move_result'].get('pane', {})}
    if fixture['during_move'] is not None:
        Path(fixture['config_dir'], 'bindings.json').write_text(json.dumps(fixture['during_move']))
    fixture['panes'].append(moved)
    Path('fixture.json').write_text(json.dumps(fixture))
    print(json.dumps({'id': 'cli:pane:move', 'result': {'type': 'pane_move', 'move_result': {
        'changed': workspace == args[5], 'reason': None,
        'previous_pane_id': fixture['move_result'].get('previous_pane_id', args[2]),
        'previous_tab_id': 'new:t1', 'previous_workspace_id': 'new', 'pane': moved,
        'target_layout': {}, 'focused_pane_id': moved['pane_id']}}}))
elif args[:2] == ['pane', 'get'] and len(args) == 3:
    found = [row for row in fixture['panes'] if row['pane_id'] == fixture['moved'].get(args[2], args[2])]
    if not found:
        print(json.dumps({'error': {'code': 'pane_not_found'}, 'id': 'cli:pane:get'}))
        sys.exit(1)
    print(json.dumps({'id': 'cli:pane:get', 'result': {'type': 'pane_info', 'pane': found[0]}}))
elif args == ['pane', 'list']:
    print(json.dumps({'id': 'cli:pane:list', 'result': {'type': 'pane_list', 'panes': fixture['panes']}}))
elif args[:2] == ['tab', 'rename']:
    print(json.dumps({'id': 'cli:tab:rename', 'result': {'tab': {'tab_id': args[2], 'label': args[3]}}}))
elif args == ['workspace', 'list']:
    if fixture['workspaces'] is None:
        sys.exit('socket unavailable')
    print(json.dumps({'result': {'workspaces': fixture['workspaces']}}))
elif args == ['agent', 'list']:
    print(json.dumps({'result': {'agents': []}}))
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
        workspaces = self.workspaces
        if workspaces is None:
            bound = {b['herdr_workspace'] for b in self.bindings.values()
                     if isinstance(b, dict) and isinstance(b.get('herdr_workspace'), str)}
            workspaces = [{'workspace_id': where, 'label': where, 'number': number}
                          for number, where in enumerate(sorted(bound), 1)]
        (self.root / 'fixture.json').write_text(json.dumps({
            'events': self.events, 'running': self.running, 'missing_stops': self.missing_stops,
            'stop_errors': self.stop_errors,
            'starts_during_stop_check': self.starts_during_stop_check,
            'config_dir': str(self.config_dir),
            'panes': self.panes, 'workspaces': workspaces,
            'notice': self.notice, 'focused_workspace': self.focused_workspace,
            'unmoved': self.unmoved, 'moved': self.moved, 'new_names': self.new_names,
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
        self.assertTrue(all(call[:2] in (['hcom', 'events'], ['hcom', 'list']) for call in self.calls()))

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
        self.running = [{'name': 'already', 'base_name': 'already', 'session_id': 'running-sid', 'tool': 'claude'}]

        result = self.cli('--resume')

        commands = [call for call in self.calls() if call[1] in ('r', 'pane')]
        self.assertEqual(commands, [
            ['hcom', 'r', 'takolu', '--terminal', 'herdr', '--no-run-here', '--go', '--tag=',
             '--name', 'operator'],
            ['herdr', 'pane', 'move', 'new:takolu', '--new-tab', '--workspace', 'work-a', '--no-focus'],
            ['hcom', 'r', 'unbound', '--terminal', 'herdr', '--no-run-here', '--go', '--tag=',
             '--name', 'operator'],
        ])
        self.assertIn('takolu: resumed and moved to work-a', result.stdout)
        self.assertIn('already: skipped (already running)', result.stdout)
        self.assertIn('older: skipped (a newer stop exists)', result.stdout)
        self.assertIn('unbound: resumed (original workspace unknown)', result.stdout)

    def test_mass_resume_uses_the_last_codex_model_and_clears_the_caller_tag(self):
        self.controller('takolu', SID, 'work-a', client='codex')
        transcript = self.root / 'codex.jsonl'
        transcript.write_text('\n'.join(map(json.dumps, [
            {'type': 'turn_context', 'payload': {'model': 'gpt-6.1-terra'}},
            {'type': 'token_usage_record', 'payload': {'model': 'gpt-6.2-sol'}},
            {'type': 'event_msg', 'payload': {'model': 'ignored-model'}},
        ])))
        self.events = [stop(0, 'takolu', SID, tool='codex', launch_args=[],
                            transcript_path=str(transcript))]
        self.env['HCOM_TAG'] = 'caller'
        result = self.cli('--resume')
        self.assertIn('takolu: resumed and moved to work-a', result.stdout)
        self.assertIn(['hcom', 'r', 'takolu', '--terminal', 'herdr', '--no-run-here',
                       '--go', '--tag=', '--model', 'gpt-6.2-sol', '--name', 'operator'], self.calls())
        running = json.loads((self.root / 'fixture.json').read_text())['running']
        self.assertEqual(running[0]['name'], 'takolu')

    def test_manual_preview_resolves_models_before_offering_commands(self):
        transcript = self.root / 'claude.jsonl'
        transcript.write_text(json.dumps({'type': 'assistant', 'message': {'model': 'claude-opus-5-6'}}))
        self.events = [
            stop(1, 'plain', 'plain-sid', launch_args=None, transcript_path=str(transcript)),
            stop(2, 'unknown', 'unknown-sid', launch_args=[]),
        ]
        result = self.cli()
        self.assertIn('hcom r plain --go --tag= --model claude-opus-5-6', result.stdout)
        self.assertIn('Cannot verify the original model', result.stdout)
        self.assertNotIn('hcom r unknown --go', result.stdout)

    def saved_bindings(self):
        return json.loads((self.config_dir / 'bindings.json').read_text())['bindings']

    def test_restores_the_tab_name_after_moving_to_the_saved_workspace(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        board = self.root / 'lat/board'
        board.mkdir(parents=True)
        (board / 'seen-agents.json').write_text(json.dumps({'agents': [
            {'sessionId': SID, 'client': 'claude', 'tab': 'Mac input stuck', 'seenAt': 1},
        ]}))

        self.cli('--resume')

        self.assertIn(['herdr', 'tab', 'rename', 'work-a:t99', 'Mac input stuck'], self.calls())

    def test_recovers_with_a_notification_after_each_events_result(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.notice = Path(__file__).with_name('hcom-events-notice.txt').read_text()
        self.assertIn('takolu: resumed and moved to work-a', self.cli('--resume').stdout)

    def test_board_workspace_wins_over_the_binding_from_a_service(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.workspaces = [{'workspace_id': 'work-b', 'number': 2, 'label': 'STUDY'}]
        board = self.root / 'lat/board'
        board.mkdir(parents=True)
        (board / 'seen-agents.json').write_text(json.dumps({'agents': [
            {'sessionId': SID, 'client': 'claude', 'tab': 'My tab', 'workspace': 'work-b',
             'workspaceLabel': 'STUDY', 'seenAt': 1},
        ]}))

        self.cli('--resume')

        self.assertIn(['hcom', 'r', 'takolu', '--terminal', 'herdr', '--no-run-here', '--go', '--tag=',
                       '--name', 'operator'], self.calls())
        self.assertIn(['herdr', 'tab', 'rename', 'work-b:t9', 'My tab'], self.calls())
        self.assertFalse(any(call[:3] == ['herdr', 'pane', 'move'] for call in self.calls()))

    def test_moves_from_the_focused_workspace_before_restoring_the_board_tab_name(self):
        self.controller('takolu', SID)
        self.events = [stop(1, 'takolu', SID)]
        self.workspaces = [
            {'workspace_id': 'work-a', 'number': 1, 'label': 'Focus'},
            {'workspace_id': 'work-b', 'number': 2, 'label': 'STUDY'},
        ]
        self.focused_workspace = 'work-a'
        board = self.root / 'lat/board'
        board.mkdir(parents=True)
        (board / 'seen-agents.json').write_text(json.dumps({'agents': [
            {'sessionId': SID, 'client': 'claude', 'tab': 'My tab', 'workspace': 'work-b',
             'workspaceLabel': 'STUDY', 'seenAt': 1},
        ]}))

        self.cli('--resume')

        self.assertIn(['herdr', 'pane', 'move', 'work-a:takolu', '--new-tab', '--workspace',
                       'work-b', '--no-focus'], self.calls())
        self.assertIn(['herdr', 'tab', 'rename', 'work-b:t99', 'My tab'], self.calls())

    def test_a_deleted_binding_falls_back_to_the_project_workspace(self):
        project = self.root / 'Project'
        project.mkdir()
        git = shutil.which('git')
        (self.root / 'git').symlink_to(git)
        subprocess.run([git, 'init', '-q', str(project)], check=True)
        self.controller('takolu', SID, 'work-deleted')
        self.events = [stop(1, 'takolu', SID, directory=str(project))]
        self.workspaces = [{'workspace_id': 'work-project', 'number': 2, 'label': 'Project'}]
        self.move_failures = ['work-deleted']

        result = self.cli('--resume')

        self.assertIn('opening in Herdr workspace Project (work-project)', result.stderr)
        self.assertFalse(any(call[:3] == ['herdr', 'pane', 'move'] for call in self.calls()))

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
        self.events += [started(2, 'takolu', SID), stop(3, 'takolu', SID, '2026-12-23T01:00:00+00:00')]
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
        self.assertIn(['herdr', 'pane', 'move', 'new:takolu', '--new-tab', '--workspace', 'work-own',
                       '--no-focus'],
                      self.calls())

    def test_pane_left_in_another_workspace_warns_and_keeps_the_binding(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.unmoved = ['work-a']

        result = self.cli('--resume')

        self.assertIn('takolu: resumed, but could not move to work-a', result.stdout)
        self.assertEqual(self.saved_bindings(), self.bindings)

    def test_move_answer_about_another_pane_or_session_warns_and_keeps_the_binding(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        for answer in ({'previous_pane_id': 'someone:p1'},
                       {'pane': {'agent': 'claude', 'agent_session': {'value': 'other-sid'}}},
                       {'pane': {'agent': 'codex'}}):
            with self.subTest(answer=answer):
                self.move_result = answer
                result = self.cli('--resume')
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
        self.events = [started(1, 'before', 'down-sid'),
                       stop(2, 'kelova', None, tool='antigravity', transcript_path=transcript),
                       stop(3, 'takolu', 'claude-sid'), stop(4, 'down', 'down-sid'), stop(5, 'plain', 'plain-sid'),
                       started(6, 'down', 'down-sid', context='exit:other'),  # A late report of the stopped agent itself.
                       started(7, 'disu', SID), started(8, 'verume', SID, '2026-12-22T07:00:00+00:00'),
                       started(9, 'second', 'claude-sid'), started(10, 'third', 'plain-sid')]
        result = self.cli('--resume')
        note = 'already resumed at 2026-12-22T04:14:43.053998Z as '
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

    def test_later_starts_of_another_session_cannot_hide_a_resume(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID), stop(2, 'busy', 'busy-sid'), started(3, 'takolu', SID)]
        self.events += [started(4 + n, 'busy', 'busy-sid') for n in range(10_000)]
        self.assertRegex(self.cli().stdout, r'takolu\t.*already resumed at 2026-12-22T04:14:43')

    def test_whole_chain_resume_under_a_new_name_move_poll_and_second_stop(self):
        workspace = self.root / 'project'
        (workspace / '.lat').mkdir(parents=True)
        for tool, client in (('claude', 'claude'), ('codex', 'codex'), ('antigravity', 'agy')):
            with self.subTest(client=client):
                sid, old, new = f'{client}-sid', f'{client}old', f'{client}new'
                self.controller(old, sid, 'work-wrong', client=client, ledger='r1.json')
                path = self.root / f'lat2/sessions/{client}-{sid}.json'
                path.write_text(json.dumps(dict(json.loads(path.read_text()), workspace=str(workspace))))
                self.bindings[sid]['workspace'] = str(workspace)
                # 1. Stop. HCOM knows only the transcript of an agy conversation here.
                first = stop(1, old, sid, tool=tool)
                if client == 'agy':
                    first['data']['snapshot'].update(session_id=None, transcript_path=
                        f'/home/u/.gemini/antigravity-cli/brain/{sid}/.system_generated/logs/transcript_full.jsonl')
                # 2. Resume under a new name. 3. Move by hand.
                self.events = [first, started(2, new, sid)]
                self.running = [{'name': new, 'base_name': new, 'tool': tool, 'session_id': sid, 'status': 'listening'}]
                moved = dict(pane('work-own', 5, sid), agent=client)
                moved['agent_session'] = dict(moved['agent_session'], agent=client)
                if client == 'agy':
                    del moved['agent_session']
                self.panes, self.moved = [moved], {'old:pane': 'work-own:p5'}
                self.assertRegex(self.cli().stdout, rf'{old}\twork-wrong\t.*already resumed at .* as {new}')
                # 4. Watcher poll, started under the old name.
                poll = subprocess.run([sys.executable, str(PANEL.parent / 'scripts/lat.py'), 'watch', 'run', '--once',
                                       '--workspace', str(workspace), '--orchestrator', old],
                                      env=self.env, cwd=self.root, text=True, capture_output=True, timeout=20)
                self.assertEqual(poll.returncode, 0, poll.stderr)
                self.bindings = self.saved_bindings()
                self.assertEqual(self.bindings[sid]['herdr_workspace'], 'work-own')
                # 5. Second stop, under the new name. 6. Preview.
                self.running, self.panes = [], []
                self.events.append(stop(3, new, sid, '2026-12-23T01:00:00+00:00', tool=tool))
                window = dict(start='2026-12-23T00:00:00Z', end='2026-12-23T02:00:00Z')
                preview = self.cli(**window).stdout
                self.assertIn(f'{new}\twork-own\t2026-12-23T01:00:00Z\texit:other\tpending live check\t'
                              + self.bindings[sid]['pane_confirmed_at'], preview)
                self.assertNotIn('without a matching LAT', preview)
                # 7. Recovery.
                before = len(self.calls())
                result = self.cli('--resume', **window)
                self.assertIn(f'{new}: resumed and moved to work-own', result.stdout)
                self.assertEqual([call for call in self.calls()[before:] if call[1] in ('r', 'pane')], [
                    ['hcom', 'r', new, '--terminal', 'herdr', '--no-run-here', '--go', '--tag=',
                     '--name', 'operator'],
                    ['herdr', 'pane', 'move', f'new:{new}', '--new-tab', '--workspace', 'work-own',
                     '--no-focus']])
                self.bindings = self.saved_bindings()
                self.assertEqual(self.bindings[sid]['herdr_pane'], 'work-own:p99')
                self.running = []

    def test_pane_is_found_when_hcom_names_the_resumed_session_anew(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID)]
        self.new_names = {'takolu': 'fresh'}
        self.assertIn('takolu: resumed and moved to work-a', self.cli('--resume').stdout)

    def test_both_names_of_one_session_in_a_window_are_one_controller(self):
        self.controller('first', SID, 'work-a')
        self.events = [stop(1, 'first', SID), started(2, 'second', SID), stop(3, 'second', SID)]
        result = self.cli('--resume')
        self.assertNotIn('first', result.stdout)
        self.assertIn('second: resumed and moved to work-a', result.stdout)

    def test_another_session_reusing_a_controller_name_does_not_match(self):
        self.controller('takolu', SID, 'work-a')
        self.events = [stop(1, 'takolu', SID), started(2, 'takolu', 'other-sid'), stop(3, 'takolu', 'other-sid'),
                       stop(4, 'reused', 'one-sid'), stop(5, 'reused', 'two-sid')]
        result = self.cli('--resume')
        controllers, others = result.stdout.split('Top-level agents without a matching LAT session record')
        self.assertIn('takolu\twork-a\t2026-12-21T18:45:42.025000Z\texit:other\tpending live check', controllers)
        self.assertEqual(controllers.count('takolu\t'), 1)
        self.assertRegex(others, r'takolu\t.*\tHCOM_WORKSPACE=current env -u HCOM_TAG hcom r takolu --go --tag=\t\n')
        self.assertRegex(others, r'reused\t.*\t-\ta newer stop exists')
        self.assertRegex(others, r'reused\t.*\tHCOM_WORKSPACE=current env -u HCOM_TAG hcom r reused --go --tag=\t\n')
        self.assertIn('takolu: skipped (a newer stop exists)', others)
        self.events = self.events[:2]
        self.running = [{'name': 'takolu', 'base_name': 'takolu', 'tool': 'claude', 'session_id': 'other-sid'}]
        result = self.cli('--resume', code=1)
        self.assertIn('takolu: not resumed (another session now uses this HCOM name)', result.stdout)
        self.assertFalse(any(call[1] in ('r', 'pane') for call in self.calls()))

    def test_manual_command_checks_name_reuse_after_the_window(self):
        self.events = [stop(1, 'reused', 'plain-sid'), started(2, 'reused', 'other-sid', END),
                       stop(3, 'reused', 'other-sid', '2026-12-21T18:47:00Z', tool='codex')]

        result = self.cli()

        self.assertNotIn('hcom r reused --go', result.stdout)
        self.assertIn('reused\t2026-12-21T18:45:42.025000Z\texit:other\t-\ta newer stop', result.stdout)
        self.assertNotIn('18:47:00', result.stdout)

    def test_manual_commands_check_excluded_stops_and_current_holders(self):
        self.events = [stop(1, 'parent', 'plain'), stop(2, 'parent', 'child', parent_session_id=SID),
                       stop(3, 'busy', 'old'), stop(4, 'renamed', 'live'), stop(5, 'free', 'free-sid'),
                       stop(6, 'hidden', 'hidden-sid'), stop(7, 'hidden', None, tool='adhoc')]
        self.running = [{'name': 'new', 'base_name': 'new', 'tool': 'claude', 'session_id': 'live'}]
        self.starts_during_stop_check['busy'] = {
            'name': 'tag-busy', 'base_name': 'busy', 'tool': 'codex', 'session_id': 'different'}

        result = self.cli()

        self.assertRegex(result.stdout, r'parent\t.*\t-\ta newer stop')
        self.assertRegex(result.stdout, r'hidden\t.*\t-\ta newer stop')
        self.assertRegex(result.stdout, r'busy\t.*\t-\tanother session now uses this HCOM name')
        self.assertRegex(result.stdout, r'renamed\t.*\t-\talready running')
        self.assertIn('hcom r free --go', result.stdout)
        self.assertEqual(result.stdout.count('hcom r '), 1)

    def test_manual_commands_require_verifiable_stops_and_live_list(self):
        self.events = [stop(1, 'missing', 'gone'), stop(2, 'nosid', None, tool='codex'),
                       stop(3, 'unknown', 'sid', tool='unknown'), stop(4, 'plain', 'valid'),
                       stop(5, 'same', 'repeat'), stop(6, 'same', 'repeat', END),
                       stop(7, 'failed', 'err')]
        self.missing_stops = ['missing']
        self.stop_errors = ['failed']
        result = self.cli()
        self.assertRegex(result.stdout, r'missing\t.*\t-\tstop record no longer available')
        self.assertRegex(result.stdout, r'failed\t.*\t-\tcannot verify the newest stop')
        self.assertRegex(result.stdout, r'nosid\t.*\t-\tHCOM stop record has no session ID')
        self.assertRegex(result.stdout, r'unknown\t.*\t-\tcannot verify')
        self.assertRegex(result.stdout, r'same\t.*\t-\ta newer stop exists')
        self.assertIn('hcom r plain --go', result.stdout)
        self.assertEqual(result.stdout.count('hcom r '), 1)

        self.running = None
        result = self.cli()
        self.assertRegex(result.stdout, r'plain\t.*\t-\tcannot verify running agents')
        self.assertNotIn('hcom r ', result.stdout)

    def test_manual_command_requires_a_valid_live_name(self):
        self.events = [stop(1, 'busy', 'one')]
        for fields in ({'base_name': None}, {}):
            with self.subTest(fields=fields):
                self.running = [{'name': 'tag-busy', 'session_id': 'two', 'tool': 'codex', **fields}]
                result = self.cli()
                self.assertNotIn('hcom r busy --go', result.stdout)
                self.assertIn('cannot verify running agents', result.stdout)

    def test_controller_resumed_after_the_listed_stop_has_an_uncertain_workspace(self):
        self.controller('takolu', SID, 'work-a')
        self.controller('older', 'older-sid', 'work-b')
        self.controller('down', 'down-sid', 'work-c')
        self.events = [started(1, 'down', 'down-sid', '2026-12-21T10:00:00+00:00'), stop(2, 'takolu', SID),
                       stop(3, 'older', 'older-sid'), stop(4, 'down', 'down-sid'),
                       started(5, 'takolu', SID), started(6, 'takolu', SID, '2026-12-22T04:14:49+00:00'),
                       started(7, 'older', 'older-sid'),
                       stop(8, 'older', 'older-sid', '2026-12-22T05:00:00+00:00')]
        self.running = [{'name': 'takolu', 'base_name': 'takolu', 'session_id': SID, 'tool': 'claude'}]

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
                       stop(3, 'again', 'again-sid'), started(4, 'again', 'again-sid'),
                       stop(5, 'worker', 'worker-sid', tag='takolu-r1-2'),
                       stop(6, 'sub', 'sub-sid', parent_name='plain'),
                       stop(7, 'nosid', None, tool='codex'), stop(8, 'script', None, tool='adhoc')]
        for args in ((), ('--resume',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                controllers, others = result.stdout.split('Top-level agents without a matching LAT session record')
                self.assertNotIn('plain', controllers)
                self.assertIn('plain\t2026-12-21T18:45:42.025000Z\texit:other\tHCOM_WORKSPACE=current env -u HCOM_TAG hcom r plain --go --tag=\t', others)
                self.assertRegex(others, r'again\t.*\tHCOM_WORKSPACE=current env -u HCOM_TAG hcom r again --go --tag=\talready resumed at 2026-12-22T04:14:43')
                self.assertRegex(others, r'nosid\t.*\tHCOM stop record has no session ID')
                self.assertRegex(others, r'worker\t.*\tHCOM_WORKSPACE=current env -u HCOM_TAG hcom r worker --go\tuncertain: tagged takolu-r1-2')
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
            'name': 'takolu', 'base_name': 'takolu', 'session_id': SID, 'tool': 'claude'}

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
