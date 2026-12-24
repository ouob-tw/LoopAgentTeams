"""Exercise #905's public CLI with a temporary controller, verified-ledger fixture and fake tools."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
# #896 provides the shared modules and registers this parser in lat.py.
DRIVER = """
import argparse, json, sys
from pathlib import Path
sys.path.append(sys.argv.pop(1))
import lat_handover as command
import lat_ask
parser = argparse.ArgumentParser()
command.register(parser.add_subparsers(required=True))
args = parser.parse_args()
try:
    sys.exit(args.func(args))
except (ValueError, OSError) as error:
    parser.error(str(error))
"""


class Handover(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        self.environment = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, PATH=tmp.name,
                                CODEX_THREAD_ID='old', HCOM_INSTANCE_NAME='orch', HERDR_PANE_ID='pane1',
                                HERDR_PLUGIN_CONFIG_DIR=tmp.name + '/panel')
        if not (SCRIPTS / 'lat_session.py').exists():
            (root / 'lat_session.py').write_text('from lat import CLIENTS, session_path, write\n')
        (root / 'lat_ledger.py').write_text('import json\ndef read(path): return json.loads(path.read_text())\n')
        (root / 'lat_ask.py').write_text("""
import fcntl
from contextlib import contextmanager
@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(str(path) + '.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield
def close_grant(workspace, sid, number, reason, *, cancel_pending=False):
    (workspace / 'grant').write_text(f'{sid} {number} {reason}')
def hand_over(workspace, sid, successor):
    (workspace / 'moved').write_text(f'{sid} {successor}')
""")
        for name in ('hcom', 'herdr'):
            tool = root / name
            tool.write_text(f'#!{sys.executable}\n' + """
import sys, pathlib
with open('calls', 'a') as log:
    print(pathlib.Path(sys.argv[0]).name, *sys.argv[1:], file=log)
if pathlib.Path(sys.argv[0]).name == 'herdr':
    sys.exit(0 if sys.argv[1:] == ['pane', 'close', 'pane1'] else 2)
if sys.argv[1:] == ['list', '--json', '--name', 'orch']:
    print(pathlib.Path('agents').read_text())
elif (sys.argv[1] == 'send' and sys.argv[2].startswith('@') and
      sys.argv[3:8] == ['--intent', 'inform', '--name', 'orch', '--'] and 'newboss' in sys.argv[8]):
    sys.exit(int(pathlib.Path('fail').exists()))
else:
    sys.exit(2)
""")
            tool.chmod(0o700)
        agents = [dict(name=name, tool='claude', session_id='new') for name in ('newboss','one','two')]
        agents.append(dict(name='team-three', base_name='three'))
        (root / 'agents').write_text(json.dumps(agents))
        self.log = root / 'calls'
        sessions = root / 'lat2/sessions'
        sessions.mkdir(parents=True)
        self.old = sessions / 'codex-old.json'
        self.new = sessions / 'claude-new.json'
        self.ledger = root / 'ledger.json'
        self.doc = dict(items=[dict(id=i, stage='impl', agent=a, status='done') for i, a in
                               enumerate(('one','two','one','orch','newboss','','three'), 1)])
        self.ledger.write_text(json.dumps(self.doc))
        self.record = dict(version=2, workspace=tmp.name, client='codex', session_id='old', agent='orch',
                           status='active', round=1, ledger=str(self.ledger), started_at_utc='2026-01-01T00:00:00+00:00')
        self.old.write_text(json.dumps(self.record))
        self.successor = dict(self.record, client='claude', session_id='new', agent='newboss')
        self.new.write_text(json.dumps(self.successor))

    def cli(self, *args, ok=True):
        p = subprocess.run([sys.executable, '-c', DRIVER, SCRIPTS, *args], env=self.environment,
                           cwd=self.root, text=True, capture_output=True)
        self.assertEqual(p.returncode == 0, ok, p.stderr)
        self.assertNotIn('Traceback', p.stderr)
        return p.stdout if ok else p.stderr

    def transfer(self, ok=True):
        return self.cli('handover', '--successor', 'newboss', '--close-self', ok=ok)

    def test_notify_once_record_and_close(self):
        self.transfer()
        calls = self.log.read_text().splitlines()
        recipients = [line.split()[2] for line in calls if line.startswith('hcom send')]
        self.assertCountEqual(recipients, ['@one', '@two', '@team-three', '@newboss'])
        self.assertEqual(calls[-1], 'herdr pane close pane1')
        self.assertEqual((self.root / 'grant').read_text(), 'old 1 handover')
        record = json.loads(self.old.read_text())
        self.assertEqual((record['status'], record['successor']), ('inactive', 'newboss'))
        self.assertEqual((self.root / 'moved').read_text(), 'old new')

    def seed_bindings(self):
        file = self.root / 'panel/bindings.json'
        file.parent.mkdir(parents=True, exist_ok=True)
        entry = dict(hcom_name='x', client='codex', workspace=str(self.root), questions_path='q',
                     herdr_workspace='w', herdr_tab='t', herdr_pane='p')
        file.write_text(json.dumps(dict(version=2, bindings=dict(old=entry, other=entry))))
        return file

    def test_handover_unbinds_only_the_retired_controller(self):
        file = self.seed_bindings()
        (self.root / 'fail').touch()
        self.transfer(ok=False)
        self.assertEqual(set(json.loads(file.read_text())['bindings']), {'old', 'other'})
        (self.root / 'fail').unlink()
        self.transfer()
        self.assertEqual(set(json.loads(file.read_text())['bindings']), {'other'})

    def test_inactive_or_unrelated_successor_keeps_controller(self):
        for field, bad in [('status','inactive'), ('workspace','/other'), ('agent','wrong'),
                           ('version',1), ('session_id','stale')]:
            self.new.write_text(json.dumps({**self.successor, field:bad}))
            self.transfer(ok=False)
        self.assertNotIn('send', self.log.read_text())
        self.assertFalse((self.root / 'grant').exists())
        self.assertNotIn('close', self.log.read_text())
        self.assertEqual(json.loads(self.old.read_text()), self.record)

    def test_send_failure_keeps_controller(self):
        (self.root / 'fail').touch()
        self.transfer(ok=False)
        self.assertEqual(json.loads(self.old.read_text()), self.record)
        self.assertNotIn('close', self.log.read_text())

    def test_missing_activation_suggests_recovery(self):
        self.new.unlink()
        self.assertIn('activate LAT 2', self.transfer(ok=False))
        self.assertEqual(json.loads(self.old.read_text()), self.record)

    def test_agy_successor_under_hcoms_name_for_it(self):
        agents = self.root / 'agents'
        people = json.loads(agents.read_text())
        people[0]['tool'] = 'antigravity'
        agents.write_text(json.dumps(people))
        self.new.rename(self.new.with_name('agy-new.json'))
        self.transfer(ok=False)  # Its record still names another client.
        self.new.with_name('agy-new.json').write_text(json.dumps(dict(self.successor, client='agy')))
        self.transfer()
        self.assertEqual(json.loads(self.old.read_text())['successor'], 'newboss')

    def test_tagged_successor_with_base_name_in_activation(self):
        agents = self.root / 'agents'
        people = json.loads(agents.read_text())
        people[0].update(name='team-newboss', base_name='newboss')
        agents.write_text(json.dumps(people))
        self.cli('handover', '--successor', 'team-newboss')
        self.assertIn('send @team-newboss', self.log.read_text())
        self.assertNotIn('herdr', self.log.read_text())

    def test_retro_delivery_gate(self):
        # Delivery cases through the public callback supplied to #896.
        def check(expected):
            self.ledger.write_text(json.dumps(self.doc))
            result = subprocess.run([sys.executable, '-c', """
import sys,json
sys.path.append(sys.argv[1])
from lat_handover import retro_gate
print(retro_gate(json.load(open('lat2/sessions/codex-old.json')),json.load(open('ledger.json'))))
""", SCRIPTS], cwd=self.root, env=self.environment, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(expected, result.stdout)

        self.doc.update(problems=[dict(stage='review')], reviews=[dict(final=False, findings=['甲:early']),
                         dict(final=True, findings=['丙:minor'])])
        check('None')
        self.doc['problems'].append(dict(stage='qa'))
        check('problem')
        self.doc['problems'].pop()
        self.doc['items'][1]['stage'] = 'spec-review'
        self.doc['reviews'].append(dict(row=2, final=True, findings=['乙:spec']))
        check('None')
        self.doc['reviews'].append(dict(row=1, final=True, findings=['乙:lost']))
        check('reopen')
        self.doc['reviews'][-1] = dict(decision='D1')
        check('review limit')
        self.doc['reviews'].pop()
        log = self.root / '.lat/v2/watch/orch/nudges.jsonl'
        log.parent.mkdir(parents=True)
        log.write_text('{"at":1,"nudges":["stall"]}\n{"at":1800000000,"nudges":["alarm-ring"]}\n')
        check('None')
        with log.open('a') as stream:
            stream.write('broken\n{"at":"invalid"}\n')
            stream.write('{"at":1800000000,"nudges":["stall"]}\n')
        check('nudge')
        self.cli('retro-done', '--by', 'orch', '--summary', 'self', ok=False)
        self.cli('retro-done', '--skip-retro', '--reason', ' ', ok=False)
        self.cli('retro-done', '--by', 'reviewer', '--summary', 'checked', '--entry', 'retro #3')
        check('None')
        self.assertEqual(json.loads(self.old.read_text())['retro']['entries'], ['retro #3'])
