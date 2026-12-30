"""The workspace choice, through the command line, the launch hook and spawn.py, with a fake
herdr and hcom. Projects are real temporary Git repositories."""
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_spawn_guard import install_agy_hooks

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
GIT = shutil.which('git')

HERDR = r'''#!%s
import fcntl, json, sys, time
from pathlib import Path
here = Path(sys.argv[0]).parent
args = sys.argv[1:]
with open(here / 'herdr.txt', 'a') as calls:
    calls.write(' '.join(args) + '\n')
file = here / 'herdr.json'
state = json.loads(file.read_text())
def done(result):
    print(json.dumps({'id': 'cli', 'result': result}))
    sys.exit(0)
if state.get('broken'):
    print(state['broken'])
    sys.exit(state.get('code', 0))
if args[:2] == ['workspace', 'list']:
    done({'type': 'workspace_list', 'workspaces': state['workspaces']})
if args[:2] == ['pane', 'list']:
    done({'type': 'pane_list', 'panes': state['panes']})
if args[:2] == ['pane', 'get']:
    where = state.get('landed', args[2].split(':')[0])
    done({'pane': {'pane_id': args[2], 'workspace_id': where, 'tab_id': where + ':t9'}})
if args[:2] == ['pane', 'move']:
    if state.get('move_error'):
        sys.exit(state['move_error'])
    assert args[3:5] == ['--new-tab', '--workspace'] and args[6:] == ['--no-focus'], args
    where = state['landed'] = args[5]
    file.write_text(json.dumps(state))
    done({'move_result': {'previous_pane_id': args[2], 'pane': {
        'pane_id': args[2], 'workspace_id': where, 'tab_id': where + ':t9'}}})
if args[:2] == ['agent', 'list']:
    done({'agents': state.get('agents', [])})
if args[:2] == ['tab', 'list']:
    done({'tabs': state.get('tabs', [])})
if args[:2] == ['tab', 'rename']:
    if state.get('rename_error'):
        sys.exit(state['rename_error'])
    done({'tab': {'tab_id': args[2], 'label': args[3]}})
if args[:2] == ['workspace', 'create']:
    time.sleep(0.2)  # long enough for a second launch to be choosing too
    with open(here / 'lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(file.read_text())
        number = len(state['workspaces']) + 1
        made = {'workspace_id': f'w{number}', 'number': number,
                'label': args[args.index('--label') + 1]}
        state['workspaces'].append(made)
        file.write_text(json.dumps(state))
    done({'type': 'workspace_created', 'workspace': made})
sys.exit('unknown command')
''' % sys.executable

HCOM = r'''#!%s
import json, os, sys
from pathlib import Path
here = Path(sys.argv[0]).parent
args = sys.argv[1:]
if args[:1] == ['status']:
    file = here / 'terminal-status.txt'
    if not file.exists():
        sys.exit('terminal status unavailable')
    print(file.read_text())
    sys.exit(0)
if args[:1] == ['list']:
    rows = here / 'rows.json'
    print(rows.read_text() if rows.exists() else '[]')
    sys.exit(0)
if args[:1] == ['events']:
    print((here / 'event.json').read_text() if (here / 'event.json').exists() else '{"id": 1}')
    notice = here / 'events-notice.txt'
    if notice.exists():
        print(notice.read_text(), end='')
    sys.exit(0)
if args[0] in ('r', 'f') and args[1].startswith('-'):
    sys.exit(f"Error: No agent named '{args[1]}' to resume")  # as hcom 0.7.31 answers
rest = args[2:]  # after `1 <client>` or `r <target>`
values = {'--terminal', '--tag', '--dir', '--name', '--hcom-prompt', '--model', '--effort', '-c'}
flags = {'--go', '--no-run-here', '--dangerously-skip-permissions', '--yolo'}
terminal = os.environ.get('HCOM_TERMINAL')
tag = os.environ.get('HCOM_TAG')
if args[0] == 'r':
    saved_tag = json.loads((here / 'event.json').read_text())['data']['snapshot'].get('tag')
    tag = saved_tag or tag
while rest:
    word = rest.pop(0)
    if word in values and rest:
        value = rest.pop(0)
        terminal = value if word == '--terminal' else terminal
        tag = value if word == '--tag' else tag
    elif word.startswith('--tag='):
        tag = word[len('--tag='):] or tag  # a child hook can fall back to its inherited tag
    elif word not in flags:
        sys.exit(f'Error: unknown option {word}')
if terminal == 'herdr' and not os.environ.get('HERDR_WORKSPACE_ID'):
    sys.exit('Launch failed: herdr tab create: no workspace')
with open(here / 'hcom.txt', 'a') as calls:
    calls.write(json.dumps({'args': args, 'tag': tag, 'herdr': {k: v for k, v in os.environ.items()
                                                    if k.startswith('HERDR_')}}) + '\n')
workspace = os.environ.get('HERDR_WORKSPACE_ID', 'w1')
board = Path(os.environ['XDG_STATE_HOME']) / 'lat/board/seen-agents.json'
if args[0] == 'r' and board.is_file():
    board.write_text(json.dumps({'agents': [
        {'sessionId': 's1', 'tab': 'kiwi', 'workspace': workspace},
    ]}))
(here / 'rows.json').write_text(json.dumps([{'name': 'lead-kiwi', 'status': 'listening',
    'session_id': 's1', 'launch_context': {'pane_id': workspace + ':p9',
                                           'terminal_preset_effective': 'herdr'}},
    {'name': 'kiwi', 'status': 'listening', 'session_id': 's1',
     'launch_context': {'pane_id': workspace + ':p9'}}]))
print('Names: kiwi\nBatch id: b1')
''' % sys.executable


def space(number, label):
    return {'workspace_id': f'w{number}', 'number': number, 'label': label}


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        for name, text in (('herdr', HERDR), ('hcom', HCOM)):
            (self.bin / name).write_text(text)
            (self.bin / name).chmod(0o700)
        (self.bin / 'git').symlink_to(GIT)
        (self.bin / 'env').symlink_to(shutil.which('env'))
        self.project = self.repo('Kiosk')
        self.herdr([space(1, 'STUDY'), space(2, 'kiosk')])
        # HOME is a folder of its own, so the temporary projects are not "the home folder".
        (self.root / 'home').mkdir()
        self.env = dict(PATH=str(self.bin), HOME=str(self.root / 'home'),
                        XDG_STATE_HOME=str(self.root / 'state'),
                        XDG_CONFIG_HOME=str(self.root / 'config'),
                        HERDR_ENV='1', HERDR_WORKSPACE_ID='w1', HERDR_PANE_ID='w1:p1',
                        HERDR_TAB_ID='w1:t1', HERDR_SOCKET_PATH='/sock')

    def repo(self, name):
        path = self.root / name
        path.mkdir()
        self.git(path, 'init', '-q')
        self.git(path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q',
                 '--allow-empty', '-m', 'x')
        return path

    def git(self, path, *args):
        subprocess.run([GIT, '-C', str(path), *args], check=True, capture_output=True)

    def herdr(self, workspaces, panes=(), **more):
        (self.bin / 'herdr.json').write_text(json.dumps(
            dict(workspaces=workspaces, panes=list(panes), **more)))

    def panes(self, workspace, folder, count):
        return [{'pane_id': f'{workspace}:p{i}', 'workspace_id': workspace,
                 'cwd': str(folder), 'foreground_cwd': str(folder)} for i in range(count)]

    def calls(self, name):
        file = self.bin / name
        return file.read_text().splitlines() if file.exists() else []

    def cli(self, *args, **env):
        return subprocess.run([sys.executable, str(SCRIPTS / 'workspace.py'), *args],
                              env={**self.env, **env}, capture_output=True, text=True, timeout=60)

    def chosen(self, folder, **env):
        done = self.cli('ensure', str(folder), **env)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.strip(), done.stderr


class Choice(Case):
    def test_name_matches_without_case_and_takes_the_lowest_number(self):
        self.herdr([space(3, 'KIOSK'), space(2, 'kiosk')])
        self.assertEqual(self.chosen(self.project)[0], 'w2')

    def test_worktree_counts_as_its_main_project(self):
        tree = self.root / 'elsewhere' / 'job-1'
        self.git(self.project, 'worktree', 'add', '-q', str(tree))
        self.assertEqual(self.chosen(tree)[0], 'w2')

    def test_user_mapping_wins_over_the_name(self):
        self.herdr([space(2, 'kiosk'), space(5, 'Shop')])
        config = self.root / 'config/hcom-spawn'
        config.mkdir(parents=True)
        for key in (str(self.project), 'kiosk'):
            (config / 'workspaces.json').write_text(json.dumps({key: 'shop'}))
            self.assertEqual(self.chosen(self.project)[0], 'w5')

    def test_missing_mapped_workspace_is_reported_and_skipped(self):
        config = self.root / 'config/hcom-spawn'
        config.mkdir(parents=True)
        (config / 'workspaces.json').write_text(json.dumps({'Kiosk': 'Nowhere'}))
        found, said = self.chosen(self.project)
        self.assertEqual(found, 'w2')
        self.assertIn('Nowhere', said)
        self.assertNotIn('workspace create', ' '.join(self.calls('herdr.txt')))

    def test_pane_majority_needs_half_and_two_panes(self):
        other = self.repo('other')
        # w3 holds more project panes than w4 but they are under half; w4 is exactly half.
        self.herdr([space(3, 'a'), space(4, 'b'), space(5, 'c')],
                   self.panes('w3', self.project, 3) + self.panes('w3', other, 4)
                   + self.panes('w4', self.project, 2) + self.panes('w4', other, 2)
                   + self.panes('w5', self.project, 1))
        self.assertEqual(self.chosen(self.project)[0], 'w4')

    def test_name_wins_over_pane_count(self):
        self.herdr([space(2, 'kiosk'), space(3, 'a')], self.panes('w3', self.project, 4))
        self.assertEqual(self.chosen(self.project)[0], 'w2')

    def test_two_launches_at_once_make_one_workspace_without_focus(self):
        self.herdr([space(1, 'STUDY')])
        both = [subprocess.Popen([sys.executable, str(SCRIPTS / 'workspace.py'), 'ensure',
                                  str(self.project)], env=self.env, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True) for _ in range(2)]
        self.assertEqual([p.communicate(timeout=60)[0].strip() for p in both], ['w2', 'w2'])
        made = [c for c in self.calls('herdr.txt') if c.startswith('workspace create')]
        self.assertEqual(made, [f'workspace create --cwd {self.project} --label Kiosk --no-focus'])

    def test_plain_folder_in_a_temporary_place_stays(self):
        plain = self.root / 'scratch'
        plain.mkdir()
        found, said = self.chosen(plain)
        self.assertEqual(found, 'w1')
        self.assertIn('temporary', said)

    def test_values_of_the_wrong_type_never_stop_a_launch(self):
        for workspaces, panes in (([space(1, None)], []), ([{**space(1, 'a'), 'number': None},
                                                           space(2, 'b')], []),
                                  ([space(1, 'a')], [{'workspace_id': 'w1', 'cwd': 5}]),
                                  ([space(1, 'a')], [{'workspace_id': ['w1']}])):
            self.herdr(workspaces, panes)
            done = self.cli('lead', str(self.project), '--client', 'claude', '--prompt', 'hi')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn('could not be read', done.stderr)
        config = self.root / 'config/hcom-spawn'
        config.mkdir(parents=True)
        (config / 'workspaces.json').write_text('{"~nobody-here/x": "a"}')
        self.herdr([space(2, 'kiosk')])
        self.assertEqual(self.cli('ensure', str(self.project)).returncode, 0)

    def test_explicit_stay(self):
        self.assertEqual(self.chosen(self.project, HCOM_WORKSPACE='current')[0], 'w1')

    def test_unreadable_herdr_or_outside_it_keeps_the_current_one_with_a_line(self):
        for broken in ({'broken': 'no server', 'code': 1}, {'broken': 'not json'},
                       {'broken': '{"result": {}}'}):
            self.herdr([], **broken)
            found, said = self.chosen(self.project)
            self.assertEqual(found, 'w1', broken)
            self.assertIn('could not be read', said)
        done = self.cli('ensure', str(self.project), HERDR_ENV='', HERDR_WORKSPACE_ID='')
        self.assertEqual((done.returncode, done.stdout.strip()), (0, ''))
        self.assertIn('not inside Herdr', done.stderr)


class Lead(Case):
    def lead(self, **env):
        return self.cli('lead', str(self.project), '--client', 'claude', '--prompt', 'hello',
                        '--name', 'me', **env)

    def test_opens_in_the_project_workspace_in_a_herdr_tab(self):
        done = self.lead()
        self.assertEqual(done.returncode, 0, done.stderr)
        call = json.loads(self.calls('hcom.txt')[0])
        self.assertEqual(call['herdr'], {'HERDR_WORKSPACE_ID': 'w2', 'HERDR_SOCKET_PATH': '/sock'})
        self.assertEqual(call['args'][:3], ['1', 'claude', '--terminal'])
        self.assertIn('--no-run-here', call['args'])
        self.assertIn(str(self.project), call['args'])
        self.assertIn('workspace kiosk (w2)', done.stderr)
        self.assertIn('pane get w2:p9', self.calls('herdr.txt'))

    def flags(self, client, *more):
        """The approval flags a lead of this client is launched with, and what was said."""
        done = self.cli('lead', str(self.project), '--client', client, '--prompt', 'hello', *more)
        self.assertEqual(done.returncode, 0, done.stderr)
        args = json.loads(self.calls('hcom.txt')[-1])['args']
        return [arg for arg in args if arg in ('--yolo', '--dangerously-skip-permissions')], done.stderr

    def test_approvals_are_off_unless_asked_for(self):
        install_agy_hooks(self.root / 'home')
        for client, flag in (('claude', '--dangerously-skip-permissions'), ('codex', '--yolo'),
                             ('agy', '--dangerously-skip-permissions')):
            with self.subTest(client=client):
                self.assertEqual(self.flags(client)[0], [flag])
                self.assertEqual(self.flags(client, '--skip-permissions')[0], [flag])
                self.assertEqual(self.flags(client, '--ask-approvals')[0], [])

    def test_agy_without_host_guard_keeps_asking_and_says_so(self):
        for more in ((), ('--skip-permissions',)):
            flags, said = self.flags('agy', *more)
            self.assertEqual(flags, [])
            self.assertIn('no working host-guard hook', said)

    def test_a_pane_in_another_workspace_is_not_success(self):
        self.herdr([space(1, 'STUDY'), space(2, 'kiosk')], landed='w1')
        done = self.lead()
        self.assertEqual(done.returncode, 1)
        self.assertIn('is in workspace w1, not w2', done.stderr)

    def test_outside_herdr_launches_as_before(self):
        done = self.lead(HERDR_ENV='', HERDR_WORKSPACE_ID='')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertNotIn('--terminal', json.loads(self.calls('hcom.txt')[0])['args'])
        self.assertIn('not inside Herdr', done.stderr)


class Resume(Case):
    def resume(self, snapshot=None, code=0, **env):
        (self.bin / 'event.json').write_text(json.dumps({'data': {'snapshot': {
            'tool': 'claude', 'name': 'kiwi', 'session_id': 's1', 'directory': str(self.project),
            'launch_args': ['--model', 'claude-opus-5-6'], **(snapshot or {})}}}))
        done = subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'resume', 'kiwi',
                              '--name', 'me'], env={**self.env, **env}, capture_output=True, text=True,
                              timeout=60)
        self.assertEqual(done.returncode, code, done.stderr)
        return done, json.loads(self.calls('hcom.txt')[0]) if code == 0 else None

    def test_recovers_the_last_claude_model_from_the_stopped_transcript(self):
        path = self.root / 'claude.jsonl'
        path.write_text('\n'.join(map(json.dumps, [
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-6'}},
            {'type': 'assistant', 'message': {'model': 'claude-opus-5-6'}},
            {'type': 'assistant', 'isSidechain': True, 'message': {'model': 'claude-haiku-5-5'}},
            {'type': 'assistant', 'message': {'model': '<synthetic>'}},
            {'type': 'user', 'message': {'model': 'claude-haiku-5-5'}},
        ])) + '\n{"partial"')
        _, call = self.resume({'launch_args': '[]', 'transcript_path': str(path)})
        self.assertEqual(call['args'][-2:], ['--model', 'claude-opus-5-6'])

    def test_sidechain_model_alone_cannot_select_the_main_conversations_model(self):
        path = self.root / 'claude.jsonl'
        path.write_text(json.dumps({
            'type': 'assistant', 'isSidechain': True, 'message': {'model': 'claude-haiku-5-5'},
        }))
        done, _ = self.resume({'launch_args': [], 'transcript_path': str(path)}, code=2)
        self.assertIn('Cannot verify the original model', done.stderr)
        self.assertFalse(self.calls('hcom.txt'))

    def test_resume_replays_attached_codex_model_once(self):
        path = self.root / 'codex.jsonl'
        path.write_text(json.dumps({'type': 'turn_context', 'payload': {'model': 'gpt-6.1-terra'}}))
        for option in ('-mgpt-6.2-sol', '-m=gpt-6.2-sol'):
            for transcript in (None, str(path)):
                with self.subTest(option=option, transcript=transcript):
                    _, call = self.resume({'tool': 'codex', 'launch_args': [option],
                                           'transcript_path': transcript})
                    (self.bin / 'hcom.txt').unlink()
                    self.assertEqual(call['args'], ['r', 'kiwi', '--terminal', 'herdr',
                                                    '--no-run-here', '--go', '--name', 'me', '--tag='])

    def test_caller_tag_cannot_leak_into_an_untagged_resume_with_or_without_herdr(self):
        for has_herdr in (True, False):
            with self.subTest(has_herdr=has_herdr):
                if not has_herdr:
                    self.herdr([], broken='socket unavailable', code=1)
                _, call = self.resume(HCOM_TAG='caller')
                self.assertFalse(call['tag'])
                (self.bin / 'hcom.txt').unlink()

    def test_resume_keeps_the_original_tag(self):
        _, call = self.resume({'tag': 'lead'}, HCOM_TAG='caller')
        self.assertEqual(call['tag'], 'lead')

    def test_resume_refuses_before_launch_when_the_model_is_unavailable(self):
        done, _ = self.resume({'launch_args': [], 'transcript_path': str(self.root / 'missing.jsonl')},
                              code=2)
        self.assertIn('saved launch arguments or transcript', done.stderr)
        self.assertIn('manually with --model ID', done.stderr)
        self.assertFalse(self.calls('hcom.txt'))

    def remember(self, tab, where='w1'):
        path = Path(self.env['XDG_STATE_HOME']) / 'lat/board/seen-agents.json'
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({'agents': [
            {'sessionId': 's1', 'client': 'claude', 'hcomName': 'kiwi', 'tab': tab,
             'workspace': where, 'workspaceLabel': 'STUDY', 'seenAt': 1},
        ]}))
        return path

    def test_resumed_agent_opens_in_its_project_workspace(self):
        done, call = self.resume()
        self.assertEqual(call['args'], ['r', 'kiwi', '--terminal', 'herdr', '--no-run-here',
                                        '--go', '--name', 'me', '--tag='])
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w2')
        self.assertIn('previous tab name is unknown', done.stderr)

    def test_board_snapshot_restores_tab_and_workspace_from_a_service(self):
        self.remember('剪髮')
        self.env = {k: v for k, v in self.env.items() if not k.startswith('HERDR_')}
        _, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w1')
        self.assertIn('--terminal', call['args'])
        self.assertIn('tab rename w1:t9 剪髮', self.calls('herdr.txt'))

    def test_resume_ignores_the_pending_notification_after_the_event(self):
        self.remember('My tab')
        shutil.copyfile(Path(__file__).with_name('hcom-events-notice.txt'), self.bin / 'events-notice.txt')
        self.resume()
        self.assertIn('tab rename w1:t9 My tab', self.calls('herdr.txt'))

    def test_resume_moves_the_pane_before_renaming_the_destination_tab(self):
        self.remember('My tab')
        self.herdr([space(1, 'STUDY'), space(2, 'kiosk'), space(3, 'Explicit')], landed='w2')
        self.resume(HCOM_WORKSPACE='current', HERDR_WORKSPACE_ID='w3')
        calls = self.calls('herdr.txt')
        self.assertLess(calls.index('pane move w3:p9 --new-tab --workspace w3 --no-focus'),
                        calls.index('tab rename w3:t9 My tab'))

    def test_live_tab_wins_over_the_board_snapshot_even_with_an_explicit_destination(self):
        self.remember('Old label', 'w2')
        self.herdr([space(1, 'STUDY'), space(2, 'kiosk')], agents=[
            {'agent': 'claude', 'agent_session': {'value': 's1'},
             'workspace_id': 'w1', 'tab_id': 'w1:t2'}],
            tabs=[{'tab_id': 'w1:t2', 'label': 'Live label'}])
        _, call = self.resume(HCOM_WORKSPACE='current', HERDR_WORKSPACE_ID='w2')
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w2')
        self.assertIn('tab rename w2:t9 Live label', self.calls('herdr.txt'))

    def test_a_deleted_workspace_falls_back_to_the_project_with_the_saved_label(self):
        self.remember('My tab', 'w9')
        self.herdr([space(1, 'OTHER'), space(2, 'kiosk')])
        done, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w2')
        self.assertIn('former Herdr workspace w9 was not found', done.stderr)
        self.assertIn('tab rename w2:t9 My tab', self.calls('herdr.txt'))

    def test_a_recycled_workspace_id_is_replaced_by_the_unique_saved_workspace_label(self):
        self.remember('My tab')
        self.herdr([space(1, 'OTHER'), space(2, 'kiosk'), space(3, 'STUDY')])
        _, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w3')
        self.assertIn('tab rename w3:t9 My tab', self.calls('herdr.txt'))

    def test_a_workspace_renamed_in_place_keeps_its_id(self):
        self.remember('My tab')
        self.herdr([space(1, 'READING'), space(2, 'kiosk')])
        _, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w1')

    def test_a_missing_workspace_id_uses_the_unique_saved_workspace_label(self):
        self.remember('My tab', 'w9')
        _, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w1')

    def test_the_agent_name_needs_no_rename(self):
        self.remember('kiwi')
        done, _ = self.resume()
        self.assertNotIn('previous tab name is unknown', done.stderr)
        self.assertFalse(any(line.startswith('tab rename') for line in self.calls('herdr.txt')))

    def test_a_bad_board_file_is_treated_as_unknown(self):
        self.remember('My tab').write_bytes(b'\xff')
        done, call = self.resume()
        self.assertEqual(call['herdr']['HERDR_WORKSPACE_ID'], 'w2')
        self.assertIn('previous tab name is unknown', done.stderr)

    def test_rename_and_placement_problems_are_reported_after_success(self):
        self.remember('My tab')
        self.herdr([space(1, 'STUDY'), space(2, 'kiosk')],
                   landed='w2', move_error='move denied', rename_error='tab vanished')
        done, _ = self.resume()
        self.assertIn('could not restore workspace w1 (move denied)', done.stderr)
        self.assertIn("could not restore tab name 'My tab' (tab vanished)", done.stderr)

    def test_unreachable_default_socket_leaves_terminal_selection_to_hcom(self):
        self.herdr([], broken='socket unavailable', code=1)
        self.env = {k: v for k, v in self.env.items() if not k.startswith('HERDR_')}
        done, call = self.resume(HCOM_TERMINAL='gnome-terminal')
        self.assertNotIn('--terminal', call['args'])
        self.assertIn('Herdr could not be reached (socket unavailable); opening in gnome-terminal',
                      done.stderr)

    def test_unreachable_socket_reports_the_effective_terminal_from_hcom(self):
        self.herdr([], broken='socket unavailable', code=1)
        self.env = {k: v for k, v in self.env.items() if not k.startswith('HERDR_')}
        (self.bin / 'terminal-status.txt').write_text('terminal:  default (fallback: gnome-terminal)\n')
        done, call = self.resume()
        self.assertNotIn('--terminal', call['args'])
        self.assertIn('opening in gnome-terminal', done.stderr)

    def test_unreachable_socket_and_unreadable_terminal_print_location_commands(self):
        self.herdr([], broken='socket unavailable', code=1)
        done, _ = self.resume()
        self.assertIn('resume destination is unknown', done.stderr)
        self.assertIn('hcom list kiwi -v', done.stderr)
        self.assertIn('hcom term kiwi', done.stderr)


class Hook(Case):
    FLAGS = '--go --name me --model claude-opus-5-6 --effort medium --dangerously-skip-permissions'

    def hook(self, command, cwd=None, **env):
        payload = {'tool_input': {'command': command}, 'cwd': str(cwd or self.project)}
        return subprocess.run([sys.executable, str(SCRIPTS / 'spawn-guard.py')],
                              env={**self.env, **env}, input=json.dumps(payload),
                              capture_output=True, text=True, timeout=60)

    def launch(self, prefix=''):
        return f'{prefix}HCOM_TASK=mechanical HCOM_USER_MODEL=claude-opus-5-6 hcom 1 claude {self.FLAGS}'

    def seen(self, done):
        """The lines the user is shown for a launch the hook passed."""
        self.assertEqual(done.stderr, '')
        return json.loads(done.stdout)['systemMessage'].splitlines() if done.stdout else []

    def printed(self, done):
        return done.stderr.split('Run this instead:\n', 1)[1].strip()

    def test_wrong_workspace_is_refused_and_the_printed_command_is_accepted(self):
        done = self.hook(self.launch())
        self.assertEqual(done.returncode, 2, done.stderr)
        fixed = self.printed(done)
        self.assertIn('HERDR_WORKSPACE_ID=w2', fixed)
        self.assertIn('--terminal herdr', fixed)
        self.assertEqual(self.hook(fixed).returncode, 0)
        ran = subprocess.run(['/bin/sh', '-c', fixed], env=self.env, cwd=self.project,
                             capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(json.loads(self.calls('hcom.txt')[0])['herdr'],
                         {'HERDR_WORKSPACE_ID': 'w2', 'HERDR_SOCKET_PATH': '/sock'})

    def test_printed_command_creates_a_workspace_that_does_not_exist_yet(self):
        self.herdr([space(1, 'STUDY')])
        done = self.hook(self.launch())
        self.assertEqual(done.returncode, 2, done.stderr)
        self.assertNotIn('workspace create', ' '.join(self.calls('herdr.txt')))
        fixed = self.printed(done)
        self.assertEqual(self.hook(fixed).returncode, 0)
        env = {**self.env, 'PATH': f"{self.bin}:{Path(shutil.which('uv')).parent}:/usr/bin:/bin",
               'UV_CACHE_DIR': str(self.root / 'uv'), 'UV_PYTHON': sys.executable}
        env['PATH'] = f"{self.bin}:{env['PATH']}"
        ran = subprocess.run(['/bin/sh', '-c', fixed], env=env, cwd=self.project,
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(json.loads(self.calls('hcom.txt')[0])['herdr']['HERDR_WORKSPACE_ID'], 'w2')

    def test_right_workspace_stay_and_other_terminals_pass(self):
        for command, env in ((self.launch(), {'HERDR_WORKSPACE_ID': 'w2'}),
                             (self.launch('HCOM_WORKSPACE=current '), {}),
                             (self.launch() + ' --terminal tmux', {}),
                             (self.launch().replace(' --go', ''), {}),
                             (self.launch(), {'HERDR_ENV': '', 'HERDR_WORKSPACE_ID': ''})):
            done = self.hook(command, **env)
            self.assertEqual(done.returncode, 0, f'{command}: {done.stderr}')

    def test_every_client_resume_and_fork_are_checked(self):
        (self.bin / 'event.json').write_text(json.dumps(
            {'data': {'snapshot': {'directory': str(self.project)}}}))
        elsewhere = self.repo('elsewhere')
        self.herdr([space(1, 'elsewhere'), space(2, 'kiosk')])
        for command in ('hcom 1 gemini --go', 'hcom opencode --go --name me', 'hcom r kiwi --go',
                        'hcom f kiwi --go --name me', f'cd {self.project} && hcom grok --go'):
            done = self.hook(command, cwd=elsewhere if command.startswith(('hcom r', 'cd'))
                             else self.project)
            self.assertEqual(done.returncode, 2, f'{command}: {done.stderr}')
        self.assertEqual(self.hook('hcom send @x -- hi').returncode, 0)

    def test_anything_but_one_plain_launch_passes_with_one_line(self):
        other = self.repo('elsewhere')
        self.herdr([space(1, 'elsewhere'), space(2, 'kiosk')])
        go = 'hcom 1 gemini --go'
        for command in (
                f'bash -c "HCOM_WORKSPACE=current {go}"', f'bash -c "cd {other} && {go}"',
                f'(cd {other}; true); {go}', f'cd /; cd {other} && {go}',
                f'pushd {other} && {go}', f'cd "$SOMEWHERE" && {go}',
                f'echo "$(cd {other}; pwd)"; {go}', f'cd {other} | cat; {go}',
                f'if true; then cd {other}; fi; {go}', f'{{ cd {other}; }}; {go}',
                f'export HERDR_WORKSPACE_ID=w1; {go}', f'export HERDR_WORKSPACE_ID=w1 && {go}',
                f'HERDR_WORKSPACE_ID=w1 timeout 60 {go}', f'HERDR_WORKSPACE_ID=$WANTED {go}',
                f'HERDR_WORKSPACE_ID="$(cat id)" {go}', f'{go} && echo done', f'{go} > log',
                f"cat > note <<'EOF'\nx\nEOF\n{go}", f'{go}\necho done',
                f'{go} --dir {self.project}; {go} --dir {other}',
                'hcom r nobody --go', 'hcom r kiwi:laptop --go', 'hcom r kiwi --go --run-here',
                self.launch() + ' -p hi', 'hcom 1 gemini --go --headless'):
            done = self.hook(command, HERDR_WORKSPACE_ID='w1')
            self.assertEqual(done.returncode, 0, f'{command}: {done.stderr}')
            said = self.seen(done)
            self.assertEqual(len(said), 1, f'{command}: {said}')
            self.assertIn('workspace not checked', said[0])

    def test_printed_command_runs_in_the_project_workspace(self):
        go = 'hcom 1 gemini --go'
        for command in (f'HERDR_WORKSPACE_ID="w1" HCOM_NOTES="a b" {go} --hcom-prompt "see #1; now"',
                        f'cd {self.project} && {go} --name "$HCOM_INSTANCE_NAME"',
                        f"cd '{self.project}'\nHERDR_WORKSPACE_ID=w1 {go} \\\n  --tag t"):
            done = self.hook(command, HCOM_INSTANCE_NAME='me')
            self.assertEqual(done.returncode, 2, f'{command}: {done.stderr}')
            fixed = self.printed(done)
            self.assertEqual(self.hook(fixed).returncode, 0, fixed)
            (self.bin / 'hcom.txt').unlink(missing_ok=True)
            ran = subprocess.run(['/bin/sh', '-c', fixed], cwd=self.project, timeout=60,
                                 env=self.env, capture_output=True, text=True)
            self.assertEqual(ran.returncode, 0, fixed + ran.stderr)
            self.assertTrue(self.calls('hcom.txt'), fixed + ran.stdout + ran.stderr)
            self.assertEqual(json.loads(self.calls('hcom.txt')[0])['herdr']['HERDR_WORKSPACE_ID'],
                             'w2', fixed)

    def run_printed(self, command):
        done = self.hook(command)
        self.assertEqual(done.returncode, 2, f'{command}: {done.stderr}')
        fixed = self.printed(done)
        (self.bin / 'hcom.txt').unlink(missing_ok=True)
        ran = subprocess.run(['/bin/sh', '-c', fixed], cwd=self.project, env=self.env, timeout=60,
                             capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, fixed + ran.stderr)
        return fixed, json.loads(self.calls('hcom.txt')[0])

    def test_printed_resume_and_fork_keep_the_target_first(self):
        (self.bin / 'event.json').write_text(json.dumps(
            {'data': {'snapshot': {'directory': str(self.project)}}}))
        for verb in ('r', 'f'):
            _, call = self.run_printed(f'hcom {verb} kiwi --go --name me')
            self.assertEqual(call['args'], [verb, 'kiwi', '--terminal', 'herdr', '--no-run-here',
                                            '--go', '--name', 'me'])

    def test_printed_command_keeps_unset_names_and_resolves_the_folder(self):
        for folder in ("--dir '~/../Kiosk'", '--dir=~/../Kiosk'):
            fixed, call = self.run_printed(f'env -u HCOM_NOTES hcom 1 gemini --go {folder}')
            self.assertIn('-u HCOM_NOTES', fixed)
            self.assertIn(str(self.project), call['args'][-1])

    def test_fork_is_judged_by_the_folder_it_runs_in_not_by_the_source_session(self):
        elsewhere = self.repo('elsewhere')
        self.herdr([space(1, 'elsewhere'), space(2, 'kiosk')])
        (self.bin / 'event.json').write_text(json.dumps(
            {'data': {'snapshot': {'directory': str(self.project)}}}))
        self.assertEqual(self.hook('hcom f kiwi --go', cwd=elsewhere).returncode, 0)
        self.assertEqual(self.hook(f'hcom f kiwi --go --dir {elsewhere}').returncode, 0)
        (self.bin / 'event.json').write_text(json.dumps(
            {'data': {'snapshot': {'directory': str(elsewhere)}}}))
        done = self.hook('hcom f kiwi --go')
        self.assertEqual(done.returncode, 2, done.stderr)
        self.assertIn('HERDR_WORKSPACE_ID=w2', self.printed(done))

    def test_outside_herdr_the_launch_passes_with_a_line_the_user_sees(self):
        outside = dict(HERDR_ENV='', HERDR_WORKSPACE_ID='')
        for command in (self.launch(), 'bash -c "hcom 1 gemini --go"'):
            done = self.hook(command, **outside)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(json.loads(done.stdout),
                             {'systemMessage': 'hcom-spawn: not inside Herdr; launching as before'})
        self.assertEqual(self.hook('hcom send @x -- hi', **outside).stdout, '')

    def test_dir_option_names_the_folder(self):
        elsewhere = self.repo('elsewhere')
        self.herdr([space(1, 'elsewhere'), space(2, 'kiosk')])
        self.assertEqual(self.hook(f'hcom 1 gemini --go --dir {self.project}',
                                   cwd=elsewhere).returncode, 2)

    def test_unreadable_herdr_lets_the_launch_through_with_a_line(self):
        self.herdr([], broken='no server', code=1)
        done = self.hook(self.launch())
        self.assertEqual(done.returncode, 0)
        said = self.seen(done)
        self.assertEqual(len(said), 1, said)
        self.assertIn('could not be read', said[0])

    def test_a_missing_mapped_workspace_is_shown_to_the_user(self):
        config = self.root / 'config/hcom-spawn'
        config.mkdir(parents=True)
        (config / 'workspaces.json').write_text(json.dumps({'Kiosk': 'Nowhere'}))
        done = self.hook(self.launch(), HERDR_WORKSPACE_ID='w2')
        self.assertEqual(done.returncode, 0, done.stderr)
        said = self.seen(done)
        self.assertEqual(len(said), 1, said)
        self.assertIn('Nowhere', said[0])


if __name__ == '__main__':
    unittest.main()
