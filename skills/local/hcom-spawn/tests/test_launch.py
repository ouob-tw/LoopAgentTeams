"""spawn.py against a fake hcom that gives launches up the way hcom 0.7.31 does."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import launch as module  # noqa: E402

LOCKED = ('Failed to spawn PTY: failed to persist PTY process: database is locked: '
          'Error code 5: database is locked')
# plan.json: `fails` launches fail with `detail`; `code` is hcom's exit code for them (1: it
# waited); `late` lists still say `launching` first; `unnamed` prints no name; `stays`: stop does nothing.
FAKE = r'''#!%s
import json, os, sys
from pathlib import Path
root = Path(sys.argv[0]).parent
plan, args = json.loads((root / 'plan.json').read_text()), sys.argv[1:]
rows_file = root / 'rows.json'
rows = json.loads(rows_file.read_text()) if rows_file.exists() else []
with open(root / 'calls.txt', 'a') as calls:
    calls.write(' '.join(args[:2]) + '\n')
if args[0] == 'events':
    print(json.dumps({'id': 7}))
elif args[0] == 'list':
    for row in rows:
        if row.get('late', 0) > 0:
            row['late'] -= 1
        elif 'detail' in row:
            row.update(status='inactive', status_context='launch_failed', status_detail=row['detail'])
    rows_file.write_text(json.dumps(rows))
    print(json.dumps(rows))
elif args[0] == 'stop':
    if not plan.get('stays'):
        rows_file.write_text(json.dumps([row for row in rows if row['name'] != args[1]]))
elif args[0] == '1':
    count = (root / 'calls.txt').read_text().count('1 codex')
    name, tag = f'ag{count}', args[args.index('--tag') + 1]
    fails = count <= plan['fails']
    if fails and plan.get('unnamed'):
        sys.exit('Error: No instances launched (0/1): ' + plan['detail'])
    row = dict(name=f'{tag}-{name}', base_name=name, tag=tag, session_id='', status='launching',
               status_context='new', launch_context={'process_id': f'p{count}'})
    if fails:
        row.update(detail=plan['detail'], late=plan.get('late', 0))
        runner = root / 'hcom-dir/.tmp/launch'
        panes = root / 'hcom-dir/.tmp/terminal_ids'
        runner.mkdir(parents=True, exist_ok=True)
        panes.mkdir(parents=True, exist_ok=True)
        (runner / f'codex_{name}_1.sh').write_text(
            f'export HCOM_LAUNCH_BATCH_ID=b{count}; export HCOM_INSTANCE_NAME={name}; export HCOM_PROCESS_ID=p{count};')
        (panes / f'p{count}').write_text(f'w1:p{count}')
    else:
        row['launch_context']['pid_identity'] = 'linux:1'
    rows_file.write_text(json.dumps([*rows, row]))
    print(f'Started the launch process for 1 Codex agent\nNames: {name}\nBatch id: b{count}\n', flush=True)
    if fails and plan.get('code'):
        print(f'Launch failed: {name}: {plan["detail"]} (batch: b{count}).')
        sys.exit(plan['code'])
''' % sys.executable
HERDR = r'''#!%s
import sys
from pathlib import Path
with open(Path(sys.argv[0]).parent / 'herdr.txt', 'a') as calls:
    calls.write(' '.join(sys.argv[1:]) + '\n')
sys.exit('pane_not_found')
''' % sys.executable


class Retry(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name, text in (('hcom', FAKE), ('herdr', HERDR)):
            (self.root / name).write_text(text)
            (self.root / name).chmod(0o700)
        (self.root / 'job.md').write_text('task\n')
        # The real spawn.py with short waits; the watcher is only noted.
        (self.root / 'run.py').write_text(f'''
import sys
sys.path.insert(0, {str(SCRIPTS)!r})
import launch, spawn
launch.WAITS, launch.CLEAN_TRIES, launch.CLEAN_POLL, launch.POLL = (.01, .02, .03), 3, .01, .01
spawn.guard.start_watch = lambda launch, after: open({str(self.root / 'watch.txt')!r}, 'a').write(f"{{launch['tag']}} {{after}}\\n")
sys.exit(spawn.main())
''')

    def spawn(self, expect, **plan):
        (self.root / 'plan.json').write_text(json.dumps(plan))
        env = dict(PATH=str(self.root), HOME=str(self.root), XDG_STATE_HOME=str(self.root),
                   HCOM_DIR=str(self.root / 'hcom-dir'))
        done = subprocess.run(
            [sys.executable, str(self.root / 'run.py'), 'spawn', 'review', '--name', 'me',
             '--tag', 'me-job', '--brief', str(self.root / 'job.md')],
            env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, expect, done.stdout + done.stderr)
        return done

    def read(self, name):
        path = self.root / name
        return path.read_text().splitlines() if path.exists() else []

    def launches(self):
        return self.read('calls.txt').count('1 codex')

    def listed(self):
        return [row['name'] for row in json.loads((self.root / 'rows.json').read_text())]

    def test_locked_once_then_started(self):
        for plan in ({}, {'code': 1}, {'late': 3}):
            with self.subTest(plan=plan):
                for name in ('calls.txt', 'rows.json', 'watch.txt', 'herdr.txt'):
                    (self.root / name).unlink(missing_ok=True)
                done = self.spawn(0, fails=1, detail=LOCKED, **plan)
                self.assertEqual(self.launches(), 2)
                self.assertEqual(self.listed(), ['me-job-ag2'])
                self.assertIn('retry 1 of 3', done.stderr)
                # The failed launch's own pane, and one watcher, for the launch that stands.
                self.assertEqual(self.read('herdr.txt'), ['pane process-info --pane w1:p1'])
                self.assertEqual(self.read('watch.txt'), ['me-job 7'])

    def test_locked_every_time_stops_after_three_retries(self):
        done = self.spawn(1, fails=9, detail=LOCKED)
        self.assertEqual(self.launches(), 4)
        self.assertEqual(self.listed(), [])
        self.assertIn('failed after 3 retries', done.stderr)
        self.assertIn('database is locked', done.stderr)
        self.assertEqual(self.read('watch.txt'), [])

    def test_a_lock_before_hcom_names_the_agent_is_retried(self):
        self.spawn(0, fails=2, detail='database is locked', unnamed=True)
        self.assertEqual(self.launches(), 3)

    def test_other_failures_are_not_retried(self):
        for plan in (dict(detail="exited 0s after spawn\nerror: unknown option '--bogus'"),
                     dict(detail='Failed to spawn PTY: No such file or directory', code=1),
                     dict(detail="'codex' is not installed or not in PATH", unnamed=True)):
            with self.subTest(plan=plan):
                for name in ('calls.txt', 'rows.json', 'watch.txt'):
                    (self.root / name).unlink(missing_ok=True)
                done = self.spawn(1, fails=9, **plan)
                self.assertEqual(self.launches(), 1)
                self.assertNotIn('retr', done.stderr)
                self.assertEqual(len(self.read('watch.txt')), 1)  # it closes the pane and reports

    def test_an_entry_that_stays_stops_the_retries(self):
        done = self.spawn(1, fails=1, detail=LOCKED, stays=True)
        self.assertEqual(self.launches(), 1)
        self.assertIn('me-job-ag1 is still in hcom list', done.stderr)


class Clean(unittest.TestCase):
    def clean(self, row, close=('closed', None)):
        with mock.patch.object(module.watch, 'listing', side_effect=[{row['name']: row}, {}] * 3), \
                mock.patch.object(module.watch, 'launch_pane', return_value='w1:p1'), \
                mock.patch.object(module.watch, 'guarded_close', return_value=close) as closed, \
                mock.patch.object(module.watch, 'hcom') as hcom, \
                mock.patch.multiple(module, CLEAN_TRIES=1, CLEAN_POLL=0):
            return module.clean('ag', 't', 'codex', 'b1'), closed, hcom

    def test_an_agent_that_runs_is_left_alone(self):
        row = dict(name='t-ag', status_context='new', launch_context={'pid_identity': 'linux:1'})
        left, closed, hcom = self.clean(row)
        self.assertIn('running after all', left)
        closed.assert_not_called()
        hcom.assert_not_called()

    def test_a_pane_in_use_is_kept_and_named(self):
        row = dict(name='t-ag', status_context='launch_failed')
        left, _, hcom = self.clean(row, ('kept', '`vim` runs in it'))
        self.assertEqual(left, 'Herdr pane w1:p1 is still open: `vim` runs in it')
        hcom.assert_not_called()

    def test_another_terminal_is_not_touched(self):
        row = dict(name='t-ag', status_context='launch_failed',
                   launch_context={'terminal_preset_effective': 'tmux'})
        left, closed, hcom = self.clean(row)
        self.assertIsNone(left)
        closed.assert_not_called()
        hcom.assert_called_once_with('stop', 't-ag')


if __name__ == '__main__':
    unittest.main()
