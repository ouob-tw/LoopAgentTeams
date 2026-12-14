"""LAT2 CLI tests adapted from local/lat/tests/test_lat_ledger.py."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / 'scripts/lat.py'


class Ledger(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, CODEX_THREAD_ID='sid',
                        PATH=tmp.name + os.pathsep + os.defpath, HCOM_INSTANCE_NAME='orch')
        gh = self.root / 'gh'
        gh.write_text('#!/bin/sh\ncat issue\n')
        gh.chmod(0o755)
        self.issue = self.root / 'issue'
        self.issue.write_text('{"body":"- [ ] test","state":"OPEN"}')
        self.cli('session', 'activate')
        self.path = self.root / '.lat/v2/ledgers/sid-r1.json'
        self.log = self.path.with_suffix('.jsonl')
        self.tip = self.path.with_suffix('.tip')
        self.report = self.root / 'report'
        self.report.write_text('result')

    def cli(self, *args, fail=False, data=''):
        result = subprocess.run([sys.executable, CLI, *args], env=self.env, cwd=self.root,
                                input=data, capture_output=True, text=True)
        self.stderr = result.stderr
        self.assertEqual(result.returncode == 0, not fail, (args, result.stdout, result.stderr))
        return result.stderr if fail else result.stdout

    def run_ledger(self, *args, **kwargs):
        return self.cli('ledger', *args, **kwargs)

    def doc(self):
        return json.loads(self.path.read_text())

    def add(self, *args, ticket='1', stage='other', **kwargs):
        return self.run_ledger('add', '--ticket', ticket, '--stage', stage, *args, **kwargs)

    def test_concurrent_writers_all_land(self):
        writers = [subprocess.Popen([sys.executable, CLI, 'ledger', 'add', '--ledger',
                                     self.path, '--ticket', f'#{n}', '--stage', 'impl',
                                     '--evidence', 'file'], env=self.env, cwd=self.root,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                   for n in range(1, 9)]
        ids = []
        for writer in writers:
            out, err = writer.communicate(timeout=60)
            self.assertEqual(writer.returncode, 0, err)
            ids.append(int(out))
        self.assertEqual(sorted(ids), list(range(1, 9)))
        self.assertEqual(len(self.doc()['items']), 8)
        lines = list(map(json.loads, self.log.read_bytes().splitlines()))
        self.assertEqual([line['seq'] for line in lines], list(range(1, 10)))
        for a, b in zip(lines, lines[1:]):
            self.assertEqual(a['hash'], b['prev'])
        self.assertEqual(json.loads(self.tip.read_text()), {'seq': 9, 'hash': lines[-1]['hash']})
        self.assertEqual(self.doc(), json.loads(self.run_ledger('show')))

    def test_add_start_and_independent_review(self):
        self.add('--files', 'a', './b', '--model', 'm', '--preflight', 'ready',
                 '--visual-acceptance', 'desktop', '--owned-resources', 'port',
                 '--live-actions', 'one', '--full-suite', 'gate', '--runs', 'results', stage='impl')
        self.run_ledger('start', '1')
        row, = self.doc()['items']
        self.assertEqual([row[k] for k in ('model', 'preflight', 'visual_acceptance', 'owned_resources',
                                          'live_actions', 'full_suite', 'runs', 'files')],
                         ['m', 'ready', 'desktop', 'port', 'one', 'gate', 'results', ['a', './b']])
        self.assertFalse((self.root / '.lat/tasks').exists())
        self.add('--files', 'b', ticket='2')
        self.assertIn('b', self.run_ledger('start', '2', fail=True))
        done = ('done', '1', '--file', self.report)
        self.assertIn('review', self.run_ledger(*done, fail=True))
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'orch', '--clean', fail=True)
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean')
        self.run_ledger(*done)
        self.run_ledger('start', '2')
        self.run_ledger('cancel', '2', '--reason', 'obsolete')
        self.assertIn('QA', self.run_ledger('check', fail=True))
        self.add(stage='qa-draft')
        self.run_ledger('start', '3')
        self.run_ledger('done', '3', '--file', self.report)
        self.run_ledger('check')
        self.report.unlink()
        self.assertIn('evidence', self.run_ledger('check', fail=True))

    def test_tracker_and_delivery(self):
        self.add(ticket='#1,#2', fail=True)
        self.issue.write_text('{"body":"none"}')
        self.add(fail=True)
        self.issue.unlink()
        self.add()
        self.assertIn('unfinished', self.cli('session', 'deactivate', fail=True))
        self.cli('session', 'deactivate', '--force-unfinished', fail=True)
        self.cli('session', 'deactivate', '--force-unfinished', '--reason', 'abandoned')
        record = json.loads((self.root / 'lat2/sessions/codex-sid.json').read_text())
        self.assertEqual(record['force_reason'], 'abandoned')
        self.assertEqual(record['status'], 'inactive')

    def test_review_limit_blocks_transitive_dependents(self):
        for stage in ('impl', 'spec-review'):
            first = self.doc()['next_id']
            self.add(stage=stage)
            self.add('--depends', str(first))
            self.add('--depends', str(first + 1))
            self.add()
            self.run_ledger('start', str(first))
            for _ in range(3):
                self.run_ledger('review-result', '--row', str(first), '--reviewer', 'peer',
                                '--finding', '甲:broken', '--final')
            items = self.doc()['items'][-4:]
            decision = items[0]['blocked_reason']
            self.assertTrue(decision)
            for row in items[:3]:
                self.assertEqual((row['status'], row['blocked_reason']), ('blocked', decision))
            self.run_ledger('start', str(first + 3))
            self.assertIn(decision, self.run_ledger('check', fail=True))
            unblock = ('unblock', str(first))
            self.run_ledger(*unblock, fail=True)
            question = self.root / '.lat/decisions' / f'{decision}.md'
            text = question.read_text().replace('status: pending', 'status: answered')
            question.write_text(text)
            self.run_ledger(*unblock, fail=True)
            question.write_text(text + '\n## 答覆（r1，使用者）\n- 答覆：繼續\n')
            self.run_ledger(*unblock)
            self.assertEqual([r['status'] for r in self.doc()['items'][-4:]],
                             ['in_progress', 'unassigned', 'unassigned', 'in_progress'])

    def test_interrupted_append_at_both_commit_boundaries(self):
        old = self.tip.read_bytes()
        self.add()
        safe = self.log.read_bytes()
        tip = self.tip.read_bytes()
        with self.log.open('ab') as out:
            out.write(b'{"partial":"\xe5\xb7')
        self.run_ledger('show')
        self.assertIn('partial', self.stderr)
        self.assertEqual(self.log.read_bytes(), safe)
        self.tip.write_bytes(old)
        self.path.write_text('{}')
        self.run_ledger('show')
        self.assertEqual(self.tip.read_bytes(), tip)
        self.assertEqual(len(self.doc()['items']), 1)
        self.assertFalse(self.path.with_suffix('.recovery').exists())

    def complete(self):
        self.add()
        self.run_ledger('start', '1')
        self.run_ledger('done', '1', '--file', self.report)

    def test_corrupt_suffix_is_archived_and_replayed_only_to_last_trusted_line(self):
        self.complete()
        valid = self.log.read_bytes().splitlines(keepends=True)
        original = self.tip.read_bytes()
        snapshot = self.path.read_bytes()
        for index, lines in [
            (2, valid[:2] + [valid[2].replace(b'start', b'wrong')] + valid[3:]),
            (2, valid[:2] + valid[3:]),
            (2, valid[:2] + [valid[1]] + valid[2:]),
            (2, valid[:2] + valid[2:][::-1]),
            (3, valid[:3] + [valid[3].replace(b'done', b'fake')]),
        ]:
            with self.subTest(lines=len(lines), index=index):
                self.tip.write_bytes(original)
                self.path.write_bytes(snapshot)
                self.log.write_bytes(b''.join(lines))
                before = set(self.path.parent.glob('*.discarded-*'))
                errors = self.run_ledger('check', fail=True)
                self.assertIn('unverified', errors.lower())
                for number in range(index + 1, len(lines) + 1):
                    self.assertIn(f'line {number}:', errors)
                saved, = set(self.path.parent.glob('*.discarded-*')) - before
                self.assertEqual(saved.read_bytes(), b''.join(lines[index:]))
                self.assertEqual(self.log.read_bytes(), b''.join(valid[:index]))
                self.assertUnverified()
                self.run_ledger('confirm', '1', '--reason', 'checked surviving state')
                self.run_ledger('check', fail=True)
                if index == 2:
                    self.run_ledger('start', '1')
                self.run_ledger('done', '1', '--file', self.report)
                self.run_ledger('check')
                self.assertEqual(self.doc(), json.loads(self.run_ledger('show')))

    def assertUnverified(self):
        doc = json.loads(self.run_ledger('show'))
        self.assertEqual(doc, self.doc())
        self.assertEqual(doc['authorization'], 'unverified')
        self.assertEqual(doc['items'][0]['verification'], 'unverified')
        self.assertFalse(doc['items'][0]['evidence'])
        self.run_ledger('check', fail=True)
        # A sibling command exercises the public authorization reader in the same CLI.
        probe = subprocess.run([sys.executable, '-c',
                                'from lat_ledger import read; from pathlib import Path; '
                                'import sys; read(Path(sys.argv[1]))', self.path],
                               cwd=CLI.parent, env=self.env, text=True, capture_output=True)
        self.assertIn('ValueError: Unverified', probe.stderr)

    def test_tail_loss_needs_every_confirmation(self):
        self.complete()
        self.add(ticket='2')
        prefix = self.log.read_bytes()
        self.run_ledger('start', '2')
        self.run_ledger('done', '2', '--file', self.report)
        old = self.tip.read_bytes()
        self.log.write_bytes(prefix)
        self.assertUnverified()
        self.assertEqual(self.doc()['recovery']['missing'], [6, 7])
        self.assertEqual(self.doc()['recovery']['count'], 2)
        self.run_ledger('confirm', '1', '--reason', 'rechecked evidence')
        self.assertUnverified()
        self.add(fail=True)
        self.assertEqual(self.tip.read_bytes(), old)
        self.assertEqual(self.log.read_bytes(), prefix)
        self.run_ledger('confirm', '2', '--reason', 'restart')
        self.run_ledger('start', '2')
        self.run_ledger('done', '2', '--file', self.report)
        self.run_ledger('check')
        self.assertEqual(self.doc(), json.loads(self.run_ledger('show')))

    def test_deactivation_warns_for_open_ticket_and_paginated_triage_backlog(self):
        from datetime import datetime, timedelta, timezone
        tracker = self.root / 'docs/agents/issue-tracker.md'
        tracker.parent.mkdir(parents=True)
        tracker.write_text('Use gh -R owner/private')
        created = (datetime.now(timezone.utc) - timedelta(days=12)).isoformat()
        oldest = dict(number=3, created_at=created, html_url='https://example.org/3')
        (self.root / 'pages').write_text(json.dumps([[{'pull_request': {}}, oldest], [dict(oldest, number=9)]]))
        (self.root / 'gh').write_text(
            '#!/bin/sh\ncase "$*" in\n'
            '  *needs-triage*--paginate*--slurp*) cat pages;;\n'
            '  *owner/private*) cat issue;;\n  *) exit 1;;\nesac\n')
        self.complete()
        self.cli('session', 'deactivate')
        self.assertIn('2 張待分流', self.stderr)
        self.assertIn('owner/private#3', self.stderr)
        self.assertIn('12 天', self.stderr)
        self.assertIn('ticket 1 is open', self.stderr)
        self.cli('session', 'activate')
        (self.root / 'pages').write_text('bad')
        self.cli('session', 'deactivate')
        self.assertIn('needs-triage', self.stderr)

    def test_addition_lost_at_tail_must_be_registered_again(self):
        initial = self.log.read_bytes()
        self.add()
        self.log.write_bytes(initial)
        self.run_ledger('confirm', '1', '--reason', 'forgotten', fail=True)
        self.run_ledger('add', '--recover', '1', '--ticket', '1', '--stage', 'impl')
        self.assertIn('unfinished', self.run_ledger('check', fail=True))
        self.assertEqual(self.doc()['items'][0]['stage'], 'impl')

    def test_block_does_not_allow_overlapping_resume(self):
        self.add('--files', 'README')
        self.run_ledger('start', '1')
        self.run_ledger('block', '1', '--reason', 'waiting')
        self.add('--depends', '1')
        self.assertEqual(self.doc()['items'][1]['status'], 'blocked')
        self.add('--files', self.root / 'README')
        self.run_ledger('start', '3')
        self.assertIn('README', self.run_ledger('unblock', '1', fail=True))
        self.run_ledger('cancel', '3', '--reason', 'duplicate')
        self.run_ledger('unblock', '1')
        self.assertEqual(self.doc()['items'][1]['status'], 'unassigned')

    def test_done_hook_and_tiny_coverage(self):
        payload = json.dumps(dict(hook_event_name='Stop', session_id='sid',
                                  last_assistant_message='DONE: complete'))
        self.add('--tiny', stage='impl')
        self.run_ledger('start', '1')
        self.assertIn('unfinished', self.cli('session', 'hook', data=payload))
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean')
        self.run_ledger('done', '1', '--file', self.report)
        self.assertEqual(self.cli('session', 'hook', data=payload), '')
        self.cli('session', 'deactivate')
