"""What LAT tells hcom about duties and dispatched work, through the CLI and a fake hcom."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
CLI = SCRIPTS / 'lat.py'
# As strict as the `hcom scope sync` contract: it refuses what the real command refuses.
HCOM = r"""
import json, pathlib, re, subprocess, sys, time
root = pathlib.Path(__file__).parent
args = sys.argv[1:]
mode = (root / 'mode').read_text() if (root / 'mode').exists() else ''
with open(root / 'calls', 'a') as log:
    print(*args, file=log)
if mode == 'hang':  # A grandchild keeps the output open after its parent is killed.
    subprocess.Popen(['sleep', '20'])
    time.sleep(20)
if args == ['list', '--json']:
    if mode == 'no list':
        sys.exit('Error: database is locked')
    print((root / 'agents').read_text())
    sys.exit()
if args[:1] == ['send']:
    if len(args) != 8 or args[1][:1] != '@' or args[2:5:2] != ['--intent', '--name'] or args[3] != 'inform' or args[6] != '--':
        sys.exit('Error: usage')
    names = {n for a in json.loads((root / 'agents').read_text()) for n in (a['name'], a.get('base_name'))}
    sys.exit(0 if {args[1][1:], args[5]} <= names else 'Error: No active agent')
if args[:1] != ['scope'] or mode == 'old':
    sys.exit("Error: Unknown command '%s'" % args[0])
if args == ['scope', '--help']:
    sys.exit()
if mode == 'fail':
    sys.exit('Error: cannot store\n')
if args[1:3] != ['sync', '--source'] or len(args) != 4 or not re.fullmatch(r'lat:[\w-]+-r\d+', args[3]):
    sys.exit('Error: usage')
doc = json.load(sys.stdin)
if doc['version'] != 1:
    sys.exit('Error: version')
ids = set()
for e in doc['entries']:
    for key in ('id', 'agent', 'role', 'project', 'summary', 'controller', 'stage', 'state', 'directory', 'progress_at'):
        if not isinstance(e[key], str) or not e[key]:
            sys.exit('Error: ' + key)
    for key in ('session_id', 'resources'):
        if e[key] is not None and not isinstance(e[key], str):
            sys.exit('Error: ' + key)
    if (e['id'] in ids or e['role'] not in ('controller', 'worker') or not all(isinstance(t, str) for t in e['tickets'])
            or e['state'] not in ('in_progress', 'blocked', 'standby', 'former')
            or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', e['progress_at'])):
        sys.exit('Error: entry')
    ids.add(e['id'])
stored = root / 'stored'
state = json.loads(stored.read_text()) if stored.exists() else {}
if state.get(args[3], []) != doc['entries']:  # the same state again writes nothing
    state[args[3]] = doc['entries']
    stored.write_text(json.dumps(state))
    with open(root / 'writes', 'a') as log:
        print(args[3], file=log)
"""


class Scope(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat-scope-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.work = self.root / 'shop'
        self.work.mkdir()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.tool('hcom', f'#!{sys.executable}\n{HCOM}')
        self.tool('gh', '''#!/bin/sh
case "$3" in ''|*[!0-9]*) exit 2;; esac
case "$*" in
    "issue view $3 --json body,state,labels,title"|"issue view $3 --json body,state,labels,title -R owner/api")
        cat "${0%/*}/issue";;
    *) exit 2;;
esac
''')
        self.title('Pay by card')
        self.agents()
        self.env = dict(HOME=str(self.root), XDG_STATE_HOME=str(self.root), CODEX_THREAD_ID='sid',
                        PATH=f'{self.bin}:/usr/bin:/bin', HCOM_INSTANCE_NAME='boss')
        self.report = self.root / 'report'
        self.report.write_text('result')

    def tool(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def title(self, text):
        (self.bin / 'issue').write_text(json.dumps(dict(body='- [ ] test', state='OPEN', title=text)))

    def agents(self, *agents):
        """What hcom lists besides the controller."""
        (self.bin / 'agents').write_text(json.dumps([
            dict(name='boss', base_name='boss', tool='codex', session_id='sid', status='active', created_at=1), *agents]))

    def mode(self, text):
        (self.bin / 'mode').write_text(text)

    def cli(self, *args, fail=False, **env):
        result = subprocess.run([sys.executable, CLI, *map(str, args)], env={**self.env, **env}, cwd=self.work,
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode == 0, not fail, (args, result.stdout, result.stderr))
        self.stderr = result.stderr
        return result.stdout

    def agent(self, name, *, sid=None, tag=None, created=1):
        return dict(name=f'{tag}-{name}' if tag else name, base_name=name, tag=tag, tool='codex',
                    session_id=sid or f'{name}-sid', status='active', created_at=created)

    def ledger(self, *args, by='boss', **kwargs):
        """As the agent `by`, whose session is `<name>-sid`."""
        env = {} if by == 'boss' else dict(HCOM_INSTANCE_NAME=by, CODEX_THREAD_ID=f'{by}-sid')
        return self.cli('ledger', *args, '--ledger', self.work / '.lat/v2/ledgers/sid-r1.json', **env, **kwargs)

    def add(self, agent, ticket='7', stage='other', *args):
        return self.ledger('add', '--ticket', ticket, '--stage', stage, '--agent', agent, *args).strip()

    def activate(self, *args, **env):
        return self.cli('session', 'activate', '--workspace', self.work, *args, **env)

    def watch(self):
        self.cli('watch', 'run', '--once', '--workspace', self.work, '--orchestrator', 'boss')

    def stored(self, source='lat:sid-r1'):
        path = self.bin / 'stored'
        found = json.loads(path.read_text()).get(source, []) if path.exists() else []
        self.assertTrue(all(e['session_id'] for e in found), found)  # hcom would guess who a null one is
        return found

    def states(self):
        return {(e['agent'], e['id'].split('-')[1]): e['state'] for e in self.stored() if e['role'] == 'worker'}

    def count(self, name, text):
        path = self.bin / name
        return path.read_text().count(text) if path.exists() else 0

    def test_the_duty_is_the_controllers_summary_until_it_deactivates(self):
        self.activate('--duty-text', '帶 [結帳](https://example.com) 改版', '--duty-expected', '上線')
        entry, = self.stored()
        self.assertEqual({k: entry[k] for k in ('agent', 'session_id', 'role', 'project', 'summary', 'directory')},
                         dict(agent='boss', session_id='sid', role='controller', project='shop',
                              summary='帶 結帳 改版', directory=str(self.work)))
        self.cli('session', 'duty', '--workspace', self.work, '--text', '修退款', '--expected', '通過')
        self.assertEqual([e['summary'] for e in self.stored()], ['修退款'])
        self.cli('session', 'deactivate')
        self.assertEqual(self.stored(), [])

    def test_closing_the_controller_on_the_board_removes_its_duty(self):
        self.activate('--duty-text', '結帳', '--duty-expected', '上線')
        code = ("import sys; sys.path[:0] = sys.argv[1:3]; import bindings; "
                "bindings.bind_controller('boss', 'codex', 'sid', sys.argv[3], 'w', 't', 'p'); "
                "print(bindings.close_controller('sid'))")
        closed = subprocess.run([sys.executable, '-c', code, SCRIPTS, SCRIPTS.parent / 'herdr-panel', self.work],
                                env=dict(self.env, HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'panel')),
                                capture_output=True, text=True, timeout=60)
        self.assertIn("'closed'", closed.stdout, closed.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_row_shows_each_step_and_never_its_goal(self):
        self.activate()
        self.add('peer', 'owner/api#12', 'research', '--owned-resources', 'port 7120')
        self.ledger('start', '1', by='peer')
        entry, = self.stored()
        self.assertTrue(entry.pop('progress_at'))
        self.assertEqual(entry, dict(
            id='row-1', agent='peer', session_id='peer-sid', role='worker', project='api', tickets=['12'],
            summary='Pay by card', controller='boss', stage='research', state='in_progress',
            directory=str(self.work), resources='port 7120'))
        for step, state in ((('block', '1', '--reason', 'key'), 'blocked'), (('unblock', '1'), 'in_progress'),
                            (('done', '1', '--file', self.report), 'standby')):
            self.ledger(*step, by='peer')
            self.assertEqual(self.states(), {('peer', '1'): state})
        self.cli('session', 'deactivate')
        self.assertEqual(self.states(), {('peer', '1'): 'standby'})

    def test_the_summary_is_a_short_title_or_the_ticket_and_stage(self):
        self.activate()
        for title, shown in (('長' * 41, '長' * 39 + '…'), ('', '#7 other'), ('a\nb', 'a b')):
            self.title(title)
            row = self.add('peer')
            self.ledger('start', row, by='peer')
            self.assertEqual(self.stored()[-1]['summary'], shown)

    def test_reassigning_makes_the_first_agent_former_and_keeps_its_other_row(self):
        self.activate()
        self.add('first')
        self.add('first', '8')
        self.ledger('start', '1', by='first')
        self.ledger('start', '2', by='first')
        # Launched after the first agent started, and before it got the row.
        self.agents(self.agent('second', sid='s2', tag='team', created=time.time()))
        self.ledger('reassign', '1', '--to', 'team-second', '--reason', 'quota')
        self.assertEqual(self.states(), {('second', '1'): 'in_progress', ('first', '1'): 'former',
                                         ('first', '2'): 'in_progress'})
        self.assertEqual({e['agent']: e['session_id'] for e in self.stored() if e['id'].startswith('row-1')},
                         dict(first='first-sid', second='s2'))
        self.ledger('cancel', '1', '--reason', 'dropped')
        self.assertEqual(self.states(), {('first', '2'): 'in_progress'})

    def test_a_done_row_is_current_until_its_ticket_gets_a_new_open_row(self):
        self.activate()
        self.add('first')
        self.ledger('start', '1', by='first')
        self.ledger('done', '1', '--file', self.report, by='first')
        self.assertEqual(self.states()['first', '1'], 'standby')
        self.add('second')
        self.ledger('start', '2', by='second')
        self.assertEqual(self.states(), {('first', '1'): 'former', ('second', '2'): 'in_progress'})
        self.ledger('cancel', '2', '--reason', 'dropped')
        self.assertEqual(self.states(), {('first', '1'): 'standby'})

    def test_the_next_stage_of_a_ticket_replaces_the_row_of_the_same_worker(self):
        self.activate()
        self.add('first')
        self.ledger('start', '1', by='first')
        self.ledger('done', '1', '--file', self.report, by='first')
        self.add('first', '#7', 'research')
        self.assertEqual(self.states(), {('first', '1'): 'standby'})
        self.ledger('start', '2', by='first')
        self.assertEqual(self.states(), {('first', '2'): 'in_progress'})
        self.ledger('cancel', '2', '--reason', 'dropped')
        self.assertEqual(self.states(), {('first', '1'): 'standby'})

    def test_a_broken_hcom_costs_one_line_and_at_most_two_seconds(self):
        self.activate()
        for mode, lines in (('old', 0), ('fail', 1), ('hang', 1)):
            with self.subTest(mode):
                self.mode(mode)
                start = time.monotonic()
                row = self.add('peer')
                self.assertLess(time.monotonic() - start, 3.5)  # two seconds and the command itself
                self.assertTrue(row)
                self.assertEqual(self.stderr.count('\n'), lines, self.stderr)
        (self.bin / 'hcom').unlink()
        self.add('peer')
        self.assertEqual(self.stderr, '')

    def test_the_watcher_repairs_missed_writes_and_then_nothing_is_written(self):
        self.activate()
        for agent, ticket in (('ends', '1'), ('moves', '2'), ('drops', '3')):
            self.add(agent, ticket)
            self.ledger('start', ticket, by=agent)
        self.mode('hang')
        self.agents(self.agent('fresh'))
        self.ledger('done', '1', '--file', self.report, by='ends')
        self.ledger('reassign', '2', '--to', 'fresh', '--reason', 'quota')
        self.ledger('cancel', '3', '--reason', 'dropped')
        self.assertEqual(set(self.states().values()), {'in_progress'})
        self.mode('')
        self.watch()
        self.assertEqual(self.states(), {('ends', '1'): 'standby', ('moves', '2'): 'former',
                                         ('fresh', '2'): 'in_progress'})
        writes, syncs = self.count('writes', 'lat:'), self.count('calls', 'scope sync')
        self.watch()
        self.assertEqual((self.count('writes', 'lat:'), self.count('calls', 'scope sync')), (writes, syncs + 1))

    def test_the_watcher_restores_what_hcom_lost(self):
        self.activate('--duty-text', '結帳', '--duty-expected', '上線')
        kept = self.stored()
        (self.bin / 'stored').unlink()
        self.watch()
        self.assertEqual(self.stored(), kept)

    def test_a_row_is_left_out_until_its_agent_is_known(self):
        self.activate()
        self.add('peer', '7', 'other', '--tag', 'boss-r1-1')
        self.add('plain', '8')
        # A failed list, another agent that got the name since, and one that merely has the tag.
        self.mode('no list')
        self.watch()
        self.assertEqual(self.states(), {})
        self.mode('')
        later = time.time() + 60
        self.agents(self.agent('peer', sid='stranger', created=later), self.agent('plain', sid='stranger2', created=later),
                    self.agent('extra', tag='boss-r1-1'))
        self.watch()
        self.assertEqual(self.states(), {})
        self.agents(self.agent('peer', tag='boss-r1-1', created=later))
        self.watch()
        self.assertEqual([(e['agent'], e['session_id']) for e in self.stored()], [('peer', 'peer-sid')])
        self.mode('no list')
        self.ledger('start', '2', by='plain')
        self.assertEqual({e['session_id'] for e in self.stored()}, {'peer-sid', 'plain-sid'})

    def test_a_reassigned_row_never_goes_to_a_later_namesake(self):
        self.activate()
        self.add('first', '7', 'other', '--tag', 'boss-r1-1')
        self.ledger('start', '1', by='first')
        self.ledger('reassign', '1', '--to', 'second', '--reason', 'quota')
        for tag in (None, 'boss-r1-1'):  # the row keeps the tag it was launched with
            self.agents(self.agent('second', tag=tag, created=time.time() + 60))
            self.watch()
            self.assertEqual(self.states(), {('first', '1'): 'former'})

    def test_fill_sends_running_controllers_and_leaves_reused_names_out(self):
        self.mode('old')
        self.activate('--duty-text', '結帳', '--duty-expected', '上線')
        for row, name in (('1', 'stays'), ('2', 'reused')):
            self.add(name, row, 'other', '--tag', f'boss-r1-{row}')
            # A ledger from before sessions were recorded: the caller's session is unknown.
            self.ledger('start', row, '--by', name)
        path = self.work / '.lat/v2/ledgers/sid-r1.json'
        self.assertNotIn('session_id', json.loads(path.read_text())['items'][0])
        self.agents(self.agent('stays', sid='s1', tag='boss-r1-1'), self.agent('reused', sid='s2'))
        stale = json.loads((self.root / 'lat2/sessions/codex-sid.json').read_text())
        stale.update(session_id='gone', agent='gone')
        (self.root / 'lat2/sessions/codex-gone.json').write_text(json.dumps(stale))
        # A handover from before the successor's client was recorded.
        stale.update(session_id='old', status='inactive', successor_session='sid')
        (self.root / 'lat2/sessions/codex-old.json').write_text(json.dumps(stale))
        self.assertIn('no scope command', self.cli('scope', 'fill', fail=True))
        self.mode('')
        self.assertIn('gone: not running', self.cli('scope', 'fill'))
        self.assertEqual([(e['agent'], e['session_id']) for e in self.stored()], [('boss', 'sid'), ('stays', 's1')])

    def test_fill_stops_when_hcom_cannot_list_its_agents(self):
        self.activate()
        for mode in ('no list', 'hang'):
            with self.subTest(mode):
                self.mode(mode)
                start = time.monotonic()
                self.assertEqual(self.cli('scope', 'fill', fail=True), '')
                self.assertLess(time.monotonic() - start, 7)
                self.assertIn('nothing was sent', self.stderr)

    def test_after_a_handover_the_rows_name_the_successor(self):
        self.activate('--duty-text', '結帳', '--duty-expected', '上線')
        self.add('peer')
        self.ledger('start', '1', by='peer')
        self.activate('--duty-text', '接手結帳', '--duty-expected', '上線', CODEX_THREAD_ID='next', HCOM_INSTANCE_NAME='heir')
        self.agents(dict(name='heir', tool='codex', session_id='next', status='active'),
                    dict(name='peer', tool='codex', session_id='peer-sid', status='active'))
        self.cli('handover', '--successor', 'heir')
        self.assertEqual([(e['agent'], e['controller']) for e in self.stored()], [('peer', 'heir')])
        self.assertEqual([e['summary'] for e in self.stored('lat:next-r1')], ['接手結帳'])
        self.mode('fail')
        self.ledger('done', '1', '--file', self.report, by='peer')
        self.mode('')
        self.cli('watch', 'run', '--once', '--workspace', self.work, '--orchestrator', 'heir')
        self.assertEqual(self.states(), {('peer', '1'): 'standby'})


if __name__ == '__main__':
    unittest.main()
