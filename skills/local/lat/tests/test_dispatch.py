"""Dispatch CLI contracts adapted from local LAT dispatch and review-size tests."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

NEXT = Path(__file__).resolve().parents[2]


class Dispatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='dispatch test ')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root / 'work tree'
        self.work.mkdir()
        scripts = self.root / 'lat/scripts'
        scripts.mkdir(parents=True)
        for name in ('lat.py', 'lat_session.py', 'lat_links.py', 'lat_autostart.py', 'lat_duty.py',
                     'lat_ledger.py', '_journal.py', 'lat_dispatch*.py', 'lat_unattended_start.py',
                     'lat_ask.py', 'lat_ask_grants.py', 'lat_preauth.py', '_lat_common.py'):
            for source in (NEXT / 'lat/scripts').glob(name):
                shutil.copy(source, scripts)
        (scripts / 'lat_watch.py').write_text("""
from pathlib import Path
def ensure_running(record):
    Path(record['workspace'], 'watch').write_text(record['ledger'])
""")
        shutil.copytree(NEXT / 'hcom-spawn/scripts', self.root / 'hcom-spawn/scripts')
        self.cli = scripts / 'lat.py'
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, TMPDIR=tmp.name,
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='boss',
                        PATH=tmp.name + os.pathsep + os.defpath)
        for name, script in [('gh', '''
[ "$#" = 5 ] && [ "$*" = "issue view 897 --json body,state,labels" ] || exit 2
cat "$HOME/issue"
'''), ('hcom', r'''
[ "$#" = 3 ] && [ "$1" = events ] && [ "$2" = --last ] && [ "$3" = 1 ] && exit 0
[ "$#" = 14 ] && [ "$1" = 1 ] && [ "$3" = --tag ] && [ -n "$4" ] || exit 2
[ "$5 $6 $7 $8" = "--go --name boss --model" ] && [ -n "$9" ] || exit 2
[ "${13}" = --hcom-prompt ] && [ -n "${14}" ] || exit 2
case "$2 ${10} ${11} ${12}" in
    'codex -c model_reasoning_effort="medium" --yolo'|'claude --effort medium --dangerously-skip-permissions') ;;
    *) exit 2 ;;
esac
printf '%s\n' "$@" > "$HOME/launch"
echo "$CLAUDE_CONFIG_DIR$CODEX_HOME" > "$HOME/home"
''')]:
            tool = self.root / name
            tool.write_text('#!/bin/sh\n' + script)
            tool.chmod(0o755)
        (self.root / 'issue').write_text('{"body":"- [ ] pass"}')
        self.record = Path(self.run_cli('session', 'activate', '--integration-branch', 'main').strip())
        self.path = self.work / '.lat/v2/ledgers/sid-r1.json'

    def run_cli(self, *args, fail=False, data=''):
        result = subprocess.run([sys.executable, self.cli, *args], cwd=self.work,
                                env=self.env, input=data, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, not fail, (result.stdout, result.stderr))
        return result.stderr if fail else result.stdout

    def dispatch(self, *args, stage='qa', **kwargs):
        return self.run_cli('dispatch', '--ticket', '#897', '--stage', stage,
                            '--goal', 'Check delivery', '--skills', 'lat', *args, **kwargs)

    def test_brief_and_start(self):
        out = self.dispatch('--preflight', 'Check log', '--live-actions', 'One run',
                            '--files', 'a.py', '--visual-acceptance', 'mobile')
        row, = json.loads(self.path.read_text())['items']
        self.assertEqual(row['files'], ['a.py'])
        self.assertEqual(row['model'], 'gpt-6.1-terra')
        brief = Path(row['brief'])
        self.assertIn('--hcom-prompt', out)
        self.assertIn(str(brief), out)
        self.assertFalse((self.root / 'launch').exists())
        text = brief.read_text()
        for token in ('Check delivery', 'One run', 'Check log', 'mobile', 'lat',
                      'load-env.py', 'pd run', 'English', 'hcom send @boss',
                      'three failed', row['runs'], 'product state files'):
            self.assertIn(token, text)
        self.assertNotIn('only read', text.lower())
        for action in ('wait', 'alarm'):
            line, = [x for x in text.splitlines() if f'watch {action}' in x]
            words = shlex.split(line)
            self.assertEqual(words[4], str(self.cli))
            self.assertEqual(words[words.index('--workspace') + 1], str(self.work))
        self.run_cli('ledger', 'start', '1', '--ledger', self.path, '--by', 'worker')
        self.assertEqual(json.loads(self.path.read_text())['items'][0]['agent'], 'worker')

    def test_reactivate_in_original_workspace_and_restore_stop(self):
        self.run_cli('session', 'deactivate')
        self.work = self.root
        out = self.dispatch()
        self.assert_round(out)
        event = dict(session_id='sid', hook_event_name='Stop', last_assistant_message='DONE: done')
        reason = self.run_cli('session', 'hook', data=json.dumps(event))
        self.assertIn('unfinished row', json.loads(reason)['reason'])
        self.assertIn('sid-r2.json', self.dispatch())

    def assert_round(self, out):
        new = self.path.with_name('sid-r2.json')
        self.assertIn(str(new), out)
        self.assertEqual((self.path.parents[3] / 'watch').read_text(), str(new))
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        self.assertEqual(json.loads(self.path.read_text())['items'], [])

    def test_direct_spawn_reactivates_but_plan_does_not(self):
        self.run_cli('session', 'deactivate')
        self.cli = self.root / 'hcom-spawn/scripts/spawn.py'
        self.run_cli('plan', 'review')
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        out = self.run_cli('spawn', 'review', '--name', 'boss', '--tag', 'boss-review',
                           '--brief', self.root / 'issue')
        self.assert_round(out)
        self.assertIn('--hcom-prompt', (self.root / 'launch').read_text())

    def test_vendor_calibration_isolation_and_runnable_launch(self):
        for vendor, tool in [('claude', 'CLAUDE_CONFIG_DIR'), ('codex', 'CODEX_HOME')]:
            self.env['TMPDIR'] = str(self.work / '.lat')
            out = self.dispatch('--vendor', vendor, '--isolate-home', stage='review')
            row = json.loads(self.path.read_text())['items'][-1]
            home = Path(row['client_home'])
            self.addCleanup(shutil.rmtree, home)
            self.assertNotIn('.lat', home.parts)
            self.assertIn(str(home), row['temp_paths'])
            text = Path(row['brief']).read_text()
            self.assertEqual('Severity calibration' in text, vendor == 'claude')
            self.assertNotIn('product state files', text)
            if vendor == 'claude':
                self.assertIs(json.loads((home / 'settings.json').read_text())['promptSuggestionEnabled'], False)
            line, = [x for x in out.splitlines() if 'spawn.py' in x]
            words = shlex.split(line)
            self.assertEqual(words[:3], ['cd', str(self.work), '&&'])
            words = words[3:]
            self.assertEqual(words[0], f'{tool}={home}')
            subprocess.run([sys.executable, *words[5:]], cwd=self.work, check=True,
                           env={**self.env, tool: str(home)}, capture_output=True)
            self.assertEqual((self.root / 'home').read_text().strip(), str(home))
            launch = (self.root / 'launch').read_text().splitlines()
            self.assertEqual(launch[1], vendor)
            self.assertEqual(launch[8], row['model'])
            self.assertIn(row['brief'], launch[-1])

    def test_dispatch_reserves_before_launch_and_skips_impl_sizing(self):
        out = self.dispatch('--files', 'a.py', '--base-commit', 'HEAD', stage='impl')
        self.assertNotIn('Recommended reviewers', out)
        self.assertIn('Overlapping', self.dispatch('--files', './a.py', stage='impl', fail=True))
        self.assertEqual(len(json.loads(self.path.read_text())['items']), 1)
        self.run_cli('ledger', 'cancel', '1', '--reason', 'replaced')
        self.dispatch('--files', 'a.py', stage='impl')

    def test_tiny_dispatch_of_a_normal_flow_ticket_leaves_nothing_behind(self):
        self.dispatch()
        runs = self.work / '.lat/runs/issue-897'
        before = json.loads(self.path.read_text()), sorted(runs.iterdir())
        self.assertIn('without --tiny', self.dispatch('--tiny', stage='impl', fail=True))
        self.assertEqual((json.loads(self.path.read_text()), sorted(runs.iterdir())), before)

    def test_large_impl_ticket_warns_and_complex_needs_reason(self):
        def run(*args, stage='impl'):
            return subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897',
                                   '--stage', stage, '--goal', 'Build', '--skills', 'lat', *args],
                                  cwd=self.work, env=self.env, capture_output=True, text=True)
        (self.root / 'issue').write_text(json.dumps({'body': '- [ ] a\n' * 7}))
        result = run('--files', 'a.py')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('7 acceptance items', result.stderr)
        self.assertNotIn('acceptance items', run('--files', 'b.py', stage='qa').stderr)
        (self.root / 'issue').write_text(json.dumps({'body': '- [ ] a\n' * 6}))
        self.assertNotIn('acceptance items', run('--files', 'c.py').stderr)
        refused = run('--files', 'd.py', '--task', 'backend-complex')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('--complex-reason', refused.stderr)
        self.assertEqual(run('--files', 'e.py', '--task', 'backend-complex',
                             '--complex-reason', 'modules').returncode, 0)

    def test_review_sizing_from_committed_diff(self):
        def git(*args):
            return subprocess.check_output(['git', '-c', 'user.name=t', '-c', 'user.email=t@t',
                                            *args], cwd=self.work, env=self.env, text=True).strip()
        git('init', '-q')
        git('commit', '--allow-empty', '-qm', 'base')
        base = git('rev-parse', 'HEAD')
        for name in ('README.md', 'app.test.ts', 'test_a.py'):
            (self.work / name).write_text('test\n' * 300)
        for count, expected in ((60, 1), (61, 2)):
            (self.work / 'app.py').write_text('pass\n' * count)
            git('add', 'README.md', 'app.test.ts', 'test_a.py', 'app.py')
            git('commit', '-qm', 'feature')
            out = self.dispatch('--base-commit', base, stage='review')
            self.assertIn(f'Recommended reviewers: {expected}', out)
        self.assertIn('base', self.dispatch('--base-commit', 'missing', stage='review', fail=True))
        self.assertEqual(len(json.loads(self.path.read_text())['items']), 2)

    def test_session_card_reopens_and_preserves_integration_branch(self):
        self.run_cli('session', 'deactivate')
        add = ('ledger', 'add', '--ticket', '897', '--stage', 'qa')
        self.run_cli(*add, '--recover', '1', fail=True)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        self.assert_round(self.run_cli(*add))
        doc = json.loads(self.path.with_name('sid-r2.json').read_text())
        self.assertEqual(doc['integration_branch'], 'main')
        self.assertEqual(doc['items'][0]['ticket'], '897')

    def test_explicit_ledger_does_not_reactivate(self):
        self.run_cli('session', 'deactivate')
        self.run_cli('ledger', 'add', '--ticket', '897', '--stage', 'qa', '--ledger', self.path)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        self.assertFalse((self.work / 'watch').exists())
