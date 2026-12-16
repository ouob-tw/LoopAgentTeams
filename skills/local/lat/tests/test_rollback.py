"""Rollback through both public CLIs, using the session and board test fixtures."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

LAT = Path(__file__).resolve().parents[1]
CLI = LAT / 'scripts/lat.py'
PANEL = LAT / 'herdr-panel/lat_panel.py'
SPAWN = LAT.parent / 'hcom-spawn/scripts/spawn.py'


class Rollback(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        self.old = root / '.agents/skills/lat-legacy'
        shutil.copytree(LAT.parents[1] / 'local/lat-legacy', self.old)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, XDG_CONFIG_HOME=tmp.name,
                        HERDR_PLUGIN_CONFIG_DIR=str(root / 'plugin'), LAT_REAP_COMMAND='true',
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='orch', PATH=tmp.name + ':' + os.defpath)
        self.target = dict(self.env, CODEX_THREAD_ID='next', HCOM_INSTANCE_NAME='boss')
        (root / '.git').mkdir()
        (root / 'agents').write_text(json.dumps([
            dict(name='orch', session_id='sid', tool='codex'),
            dict(name='boss', session_id='next', tool='codex'),
            dict(name='job-worker', base_name='worker', tag='job', tool='codex')]))
        for name, script in [('gh', 'exit 1'), ('agy', 'exit 1'), ('uv', '''
test "$1 $2 $3 $4 $5" = "run --no-project python $HOME/.agents/skills/lat-legacy/scripts/lat-watch.py run" &&
test "$6 $7 $8" = "--workspace $HOME --orchestrator" && test -n "$9" &&
test "${10} ${11} ${12} ${13}" = "--tasks $HOME/.lat/tasks --decisions $HOME/.lat/decisions" && test "$#" = 13
'''), ('hcom', """
echo "$*" >> "$HOME/calls"
case "$*" in
"list --json"|"list --json --name orch") cat "$HOME/agents";;
"list job-worker --json") echo '{"name":"job-worker","tool":"codex"}';;
"send @job-worker --intent inform --name orch -- Controller changed to boss."*)
    test "$#" = 8 && test ! -e "$HOME/fail" || exit 1
    echo '{"delivered_to":["job-worker"]}';;
"send @boss --from lat-panel --intent inform --json -- Questions file changed:"*)
    test "$#" = 9 || exit 1
    echo '{"delivered_to":["boss"]}';;
*) exit 2;;
esac
""")]:
            tool = root / name
            tool.write_text('#!/bin/sh\n' + script)
            tool.chmod(0o755)
        self.session = Path(self.cli('session', 'activate').strip())
        self.source = Path(json.loads(self.session.read_text())['ledger'])
        self.dest = root / '.lat/ledgers/next-r1.json'

    def cli(self, *args, script=CLI, env=None, data='', fail=False):
        result = subprocess.run([sys.executable, script, *args], cwd=self.root, env=env or self.env,
                                input=data, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode == 0, not fail, (args, result.stdout, result.stderr))
        self.assertNotIn('Traceback', result.stderr)
        return result.stderr if fail else result.stdout

    def test_pre_switch_brief_and_recovery_use_legacy_install(self):
        self.cli('rollback', '--legacy-default')
        self.cli('session', 'activate', env=self.target)
        self.cli('rollback', '--restore')
        canonical = self.old.with_name('lat')
        shutil.copytree(LAT, canonical)
        record = self.root / '.lat/sessions/next.json'
        record.write_text(json.dumps(dict(json.loads(record.read_text()), skill_dir=str(canonical))))
        payload = json.dumps(dict(hook_event_name='SessionStart', source='resume',
                                  cwd=str(self.root), session_id='next'))
        output = self.cli('session', 'hook', env=self.target, data=payload)
        self.assertIn(str(self.old), output)
        self.assertNotIn('recovery error', output)
        old_brief = canonical / 'scripts/lat-ledger.py'
        doc = json.loads(self.cli('show', '--json', '--ledger', self.dest,
                                  script=old_brief, env=self.target))
        self.assertEqual(doc['ledger'], str(self.dest))

    def test_freeze_and_route(self):
        self.cli('rollback', '--prepare')
        for command, script in [(('ledger', 'add', '--stage=qa', '--ticket=904', '--ledger', self.source), CLI),
                                (('dispatch', '--ticket=904', '--stage=qa', '--goal=test', '--skills=lat'), CLI),
                                (('spawn', 'review', '--name=orch', '--tag=review', '--brief', self.source), SPAWN)]:
            self.assertIn('rollback', self.cli(*command, script=script, fail=True))
        self.cli('session', 'activate', env=self.target)
        self.assertTrue(self.dest.exists())
        self.assertFalse((self.root / 'lat2/sessions/codex-next.json').exists())
        self.assertEqual(json.loads(self.session.read_text())['status'], 'active')
        self.cli('rollback', '--successor=boss')
        for command, script in [(('ledger', 'add', '--stage=qa', '--ticket=904'), CLI),
                                (('spawn', 'review', '--name=orch', '--tag=review', '--brief', self.source), SPAWN)]:
            self.assertIn('legacy', self.cli(*command, script=script, fail=True))
        self.assertTrue((self.root / '.lat/ledgers/sid-r1.json').exists())
        self.assertFalse(self.source.with_name('sid-r2.jsonl').exists())
        self.assertNotIn('1 codex', (self.root / 'calls').read_text())

    def test_transfer_and_answer(self):
        def bind(name, sid):
            return json.loads(self.cli('bind', '--hcom-name', name, '--client=codex', '--session-id', sid,
                '--workspace', self.root, '--herdr-workspace=w', '--herdr-tab=t', '--herdr-pane=p',
                script=PANEL))['binding']['questions_path']

        def board(*args, panel=PANEL):
            return json.loads(self.cli('board', *args, script=panel))

        def old(*args):
            return self.cli(*args, '--ledger', self.dest, '--by=job-worker',
                            script=self.old / 'scripts/lat-ledger.py')

        path = bind('orch', 'sid')
        evidence = self.root / 'action.log'
        evidence.write_text('ran once\n')
        self.cli('ledger', 'add', '--ticket=903', '--stage=research')
        self.cli('ledger', 'start', '1')
        self.cli('ledger', 'done', '1', '--file', evidence)
        self.cli('ledger', 'add', '--ticket=904', '--stage=impl', '--agent=worker', '--preflight=one\ntwo',
                 '--runs', self.root, '--depends=1', '--live-actions=one', '--files=task.py')
        self.cli('ledger', 'start', '2', '--by=worker', '--eta=+30m')
        self.cli('ledger', 'review-result', '--row=2', '--reviewer=peer', '--clean', '--final')
        self.cli('ledger', 'add', '--ticket=905', '--stage=qa', '--depends=2', '--tag=next-job')
        self.cli('ledger', 'block', '3', '--reason=D1')
        self.cli('ask', '--subject=delete-user-data', '--category=other', data='## 繼續嗎？\n\nA. 好\nB. 不要\n')
        self.cli('ask', '--subject=delete-user-data', '--category=other', data='## 第二題？\n\nA. 好\nB. 不要\n')
        question = next(q for q in board('questions', '--questions', path)['questions'] if q['id'] == 'D1')
        decision = self.root / '.lat/decisions/D1.md'
        before = decision.read_bytes()
        self.cli('rollback', '--prepare')
        self.cli('rollback', '--successor=boss', fail=True)
        self.cli('session', 'activate', env=self.target)
        new = bind('boss', 'next')
        failed = self.root / 'fail'
        failed.touch()
        self.cli('rollback', '--successor=boss', fail=True)
        self.assertEqual(json.loads(self.session.read_text())['status'], 'active')
        failed.unlink()
        self.cli('rollback', '--successor=boss')
        record = json.loads(self.session.read_text())
        self.assertEqual((record['status'], record['successor'], record['successor_session']),
                         ('inactive', 'boss', 'next'))
        self.assertIn('send @job-worker', (self.root / 'calls').read_text())
        self.assertEqual(decision.read_bytes(), before)
        self.assertEqual(json.loads(self.source.read_text())['items'][0]['evidence']['file'], [str(evidence)])
        imported = json.loads(old('show', '--json'))
        [review] = imported['reviews']
        self.assertEqual((review['row'], review['reviewers'], review['result'], review['final']),
                         (1, ['peer'], 'clean', True))
        [row, waiting] = imported['items']
        self.assertEqual((row['agent'], row['status'], row['depends_on']), ('job-worker', 'in_progress', []))
        self.assertEqual((waiting['status'], waiting['depends_on'], waiting['blocked_reason']), ('blocked', [1], 'D1'))
        card = Path(row['card']).read_text()
        for field in ('live actions：one', r'preflight："one\ntwo"', 'runs：' + str(self.root), 'task.py', 'orchestrator：boss'):
            self.assertIn(field, card)
        [view] = board('ledger', '--workspace', self.root, '--session-id=next')['ledgers']
        self.assertEqual(view['status'], 'ok', view)
        self.assertEqual(view['ledger']['items'][0]['agent'], 'job-worker')
        questions = {q['id']: q for q in board('questions', '--questions', new)['questions']}
        pending = questions['D1']
        self.assertTrue(board('answer', '--questions', new, '--id=D2', '--revision=1', '--select=1',
                        '--expected-section-sha256', questions['D2']['section_sha256'])['notified'])
        self.assertEqual(question['section_sha256'], pending['section_sha256'])
        reply = board('answer', '--questions', new, '--id=D1', '--revision=1', '--select=1',
                      '--expected-section-sha256', pending['section_sha256'],
                      panel=self.old / 'herdr-panel/lat_panel.py')
        self.assertTrue(reply['notified'], reply)
        self.assertIn('- status: answered', decision.read_text())
        report = self.root / 'report.md'
        report.write_text('continued')
        old('done', '1', '--file', report)
        old('unblock', '2', '--reason=answered')
        self.assertEqual(evidence.read_text(), 'ran once\n')
        self.assertEqual([i['status'] for i in json.loads(old('show', '--json'))['items']], ['done', 'unassigned'])

    def test_cancelled_dependency_and_restore(self):
        self.cli('ledger', 'add', '--ticket=901', '--stage=other')
        self.cli('ledger', 'add', '--ticket=902', '--stage=other', '--depends=1')
        self.cli('ledger', 'cancel', '1', '--reason=cancelled')
        self.cli('rollback', '--prepare')
        self.cli('session', 'activate', env=self.target)
        self.cli('rollback', '--successor=boss')
        [row] = json.loads(self.dest.read_text())['items']
        self.assertEqual(row['status'], 'blocked')
        self.assertIn('Cancelled LAT 2 dependency 1', row['blocked_reason'])
        self.cli('rollback', '--restore')
        self.cli('session', 'activate')
        self.assertTrue(self.source.with_name('sid-r2.jsonl').exists())

    def test_retry_after_worker_finished(self):
        self.cli('ledger', 'add', '--ticket=901', '--stage=other', '--agent=worker')
        self.cli('ledger', 'start', '1', '--by=worker')
        self.cli('rollback', '--prepare')
        self.cli('session', 'activate', env=self.target)
        (self.root / 'fail').touch()
        self.assertIn('hcom send', self.cli('rollback', '--successor=boss', fail=True))
        self.cli('done', '1', '--ledger', self.dest, '--by=job-worker', '--file', self.root / 'calls',
                 script=self.old / 'scripts/lat-ledger.py')
        self.cli('rollback', '--successor=boss')
        self.assertEqual((self.root / 'calls').read_text().count('send @job-worker'), 1)
        [row] = json.loads(self.dest.read_text())['items']
        self.assertEqual(row['status'], 'done')
