"""Ledger CLI tests."""
import json
import re
import os
from pathlib import Path
import shutil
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
        self.entry = CLI
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, CODEX_THREAD_ID='sid',
                        PATH=tmp.name + os.pathsep + os.defpath, HCOM_INSTANCE_NAME='orch')
        gh = self.root / 'gh'
        gh.write_text('''#!/bin/sh
if [ "$#" = 7 ] && [ "$6 $7" = '-R owner/private' ]; then
    set -- "$1" "$2" "$3" "$4" "$5"
fi
if [ "$#" = 5 ] && [ "$1 $2 $4 $5" = 'issue view --json body,state,labels' ]; then
    case "$3" in ''|*[!0-9]*) exit 2;; esac
    cat issue
else
    exit 2
fi
''')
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
        result = subprocess.run([sys.executable, self.entry, *args], env=self.env, cwd=self.root,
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
        self.run_ledger('show', '--ledger', self.log, fail=True)
        self.assertEqual(len(self.log.read_bytes().splitlines()), 9)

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
        self.assertIn('tracker unavailable', self.stderr)
        self.assertIn('unfinished', self.cli('session', 'deactivate', fail=True))
        self.cli('session', 'deactivate', '--force-unfinished', fail=True)
        self.cli('session', 'deactivate', '--force-unfinished', '--reason', 'abandoned')
        record = json.loads((self.root / 'lat2/sessions/codex-sid.json').read_text())
        self.assertEqual(record['force_reason'], 'abandoned')
        self.assertEqual(record['status'], 'inactive')

    def test_final_review_tracks_candidate_and_problem_history(self):
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'base')
        self.add('--evidence', 'commit', stage='impl')
        self.run_ledger('start', '1')
        review = ('review-result', '--row', '1', '--final', '--reviewer')
        for peer in ('one', 'two', 'three'):
            self.run_ledger(*review, peer, '--finding', '甲:broken')
        self.assertEqual(self.doc()['items'][0]['status'], 'in_progress')
        done = ('done', '1', '--commit')
        self.run_ledger(*done, self.git('rev-parse', 'HEAD'), fail=True)
        self.git('commit', '--allow-empty', '-qm', 'fixed')
        head = self.git('rev-parse', 'HEAD')
        self.run_ledger(*done, head, fail=True)
        self.run_ledger(*review, 'one', '--clean')
        self.run_ledger(*done, head)
        problem, = self.doc()['problems']
        self.assertEqual(problem['reporters'], ['one', 'two', 'three'])
        self.run_ledger('problem-update', '1', '--superseded', head)
        self.assertEqual(self.doc()['problems'][0]['description'], 'broken')
        self.assertEqual(self.doc()['problems'][0]['resolution']['status'], 'superseded')
        self.run_ledger('problem-update', '1', '--withdrawn', 'invalid', fail=True)

    def test_file_only_git_row_still_needs_final_review_of_current_commit(self):
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'base')
        self.add(stage='impl')
        self.run_ledger('start', '1')
        review = ('review-result', '--row', '1', '--reviewer', 'peer', '--clean')
        done = ('done', '1', '--file', self.report)
        self.run_ledger(*review)
        self.run_ledger(*done, fail=True)
        self.run_ledger(*review, '--final')
        self.git('commit', '--allow-empty', '-qm', 'new version')
        self.run_ledger(*done, fail=True)
        self.run_ledger(*review, '--final')
        self.run_ledger(*done)
        self.assertEqual(self.doc()['items'][0]['candidate'], self.git('rev-parse', 'HEAD'))

    def test_withdraw_qa_problem_after_done(self):
        self.add(stage='qa')
        self.run_ledger('start', '1')
        self.run_ledger('problem', '--row', '1', '--finding', '乙:mistake')
        self.run_ledger('done', '1', '--file', self.report)
        for invalid in ('0', '2'):
            error = self.run_ledger('problem-update', invalid, '--withdrawn', 'false alarm', fail=True)
            self.assertIn('existing problem ID', error)
            self.assertIsNone(self.doc()['problems'][0]['resolution'])
        self.run_ledger('problem-update', '1', '--withdrawn', '  ', fail=True)
        self.run_ledger('problem-update', '1', '--withdrawn', 'false alarm')
        problem, = self.doc()['problems']
        self.assertEqual(problem['resolution']['status'], 'withdrawn')
        self.assertEqual(problem['resolution']['reason'], 'false alarm')
        self.assertEqual(problem['resolution']['by'], 'orch')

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
            '  "api repos/owner/private/issues?state=open&labels=needs-triage&sort=created&direction=asc&per_page=100 --paginate --slurp") cat pages;;\n'
            '  "issue view 1 --json body,state,labels -R owner/private") cat issue;;\n  *) exit 1;;\nesac\n')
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
        self.cli('session', 'duty', '--text', 'review', '--expected', 'done')
        payload = json.dumps(dict(hook_event_name='Stop', session_id='sid',
                                  last_assistant_message='DONE: complete'))
        self.tiny_fixture()
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'second', '--clean', '--final')
        self.run_ledger('done', '1', '--by', 'impl', '--gate', 'a'*64, '--commit', self.docs)
        self.assertEqual(self.cli('session', 'hook', data=payload), '')
        self.cli('session', 'deactivate')

    def test_changed_commit_cannot_reuse_tiny_exception(self):
        self.tiny_fixture()
        self.git('commit', '--allow-empty', '-qm', 'later change')
        done = ('done', '1', '--by', 'impl', '--gate', 'a'*64, '--commit', self.git('rev-parse', 'HEAD'))
        self.assertIn('review', self.run_ledger(*done, fail=True))
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean', '--final')
        self.run_ledger(*done)
        self.assertIn('QA', self.run_ledger('check', fail=True))

    def test_leave_tiny_converts_the_ticket_and_keeps_history(self):
        (self.root / 'docs/agents').mkdir(parents=True)
        (self.root / 'docs/agents/issue-tracker.md').write_text('gh issue view -R owner/private\n')
        self.add('--tiny', ticket='#1', stage='impl')
        self.add('--tiny', ticket='owner/private#1', stage='impl')
        self.add('--tiny', ticket='2', stage='impl')
        self.add(ticket='1', stage='review')
        before = self.doc()
        for args in (('1',), ('1', '--reason', ' '), ('9', '--reason', 'why')):
            self.run_ledger('leave-tiny', *args, fail=True)
        self.add(ticket='3')
        untouched = self.doc()
        self.assertIn('no tiny row', self.run_ledger('leave-tiny', '5', '--reason', 'why', fail=True))
        self.assertEqual(self.doc(), untouched)
        self.assertEqual(before['items'], self.doc()['items'][:4])
        self.run_ledger('leave-tiny', '4', '--reason', 'wrong lane')
        items = self.doc()['items']
        self.assertEqual([row['tiny'] for row in items[:3]], [False, False, True])
        for row in items[:2]:
            entry = row['history'][-1]
            self.assertEqual((entry['action'], entry['by'], entry['reason']), ('leave-tiny', 'orch', 'wrong lane'))
            self.assertTrue(entry['at'])
        self.assertEqual(items[2:4], before['items'][2:4])

    def test_cancelled_tiny_rows_are_not_left(self):
        self.add('--tiny', ticket='1', stage='impl')
        self.run_ledger('cancel', '1', '--reason', 'dropped')
        self.add(ticket='1', stage='review')
        before = self.doc()
        self.assertIn('no tiny row', self.run_ledger('leave-tiny', '2', '--reason', 'why', fail=True))
        self.assertEqual(self.doc(), before)
        self.add('--tiny', ticket='1', stage='impl')
        self.run_ledger('leave-tiny', '2', '--reason', 'why')
        self.assertEqual([row['tiny'] for row in self.doc()['items']], [True, False, False])

    def test_tiny_is_refused_once_a_ticket_is_on_the_normal_flow(self):
        for number, stage in enumerate(('impl', 'qa', 'qa-draft'), 1):
            with self.subTest(stage):
                self.add(ticket=f'#{number}', stage=stage)
                before = self.doc()
                error = self.add('--tiny', ticket=str(number), stage='impl', fail=True)
                self.assertIn('without --tiny', error)
                self.assertEqual(self.doc(), before)
        self.add(ticket='4', stage='review')
        self.add('--tiny', ticket='4', stage='impl')
        self.add('--tiny', ticket='4', stage='impl')  # tiny rework
        self.add(ticket='5', stage='impl')
        self.run_ledger('cancel', str(self.doc()['items'][-1]['id']), '--reason', 'dropped')
        self.add('--tiny', ticket='5', stage='impl')

    def git(self, *args):
        return subprocess.check_output(['git', '-c', 'user.name=Test', '-c', 'user.email=t@example.org',
                                        *args], env=self.env, cwd=self.root, text=True).strip()

    def tiny_fixture(self):
        payload = json.dumps(dict(hook_event_name='Stop', session_id='sid',
                                  last_assistant_message='DONE: complete'))
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'base')
        base = self.git('rev-parse', 'HEAD')
        self.git('commit', '--allow-empty', '-qm', 'docs')
        self.docs = self.git('rev-parse', 'HEAD')
        self.entry = self.root / 'scripts/lat.py'
        shutil.copytree(CLI.parent, self.entry.parent, ignore=shutil.ignore_patterns('__pycache__'))
        (self.entry.parent / 'lat_preauth_size.py').write_text(
            "def tiny_check(repo, base, head, integration):\n"
            f"    assert base == '{base}' and head == 'HEAD' and not integration\n"
            "    return dict(files={'code': 0}, hints=[], problems=[], "
            f"head='{self.docs}', content='docs')\n")
        gate = self.root / '.agents/skills/three-tier-testing/scripts/suite-gate.py'
        gate.parent.mkdir(parents=True)
        gate.write_text("import sys, json\n"
                        "assert sys.argv[1:] == ['status', '--json', '--fingerprint', 'a'*64]\n"
                        "print(json.dumps(dict(records=[dict(fingerprint='a'*64, exit_code=0)])))\n")
        self.add('--tiny', '--agent', 'impl', '--base-commit', base, '--evidence', 'gate', 'commit', stage='impl')
        self.run_ledger('start', '1', '--by', 'impl')
        self.assertIn('unfinished', self.cli('session', 'hook', data=payload))
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean')
        self.assertIn('QA', self.run_ledger('check', fail=True))
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean', '--tiny-confirm')

    def test_reader_and_writer_wait_for_same_lock(self):
        import fcntl
        with self.path.with_suffix('.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            processes = [subprocess.Popen([sys.executable, CLI, 'ledger', *args],
                                          env=self.env, cwd=self.root, stdout=subprocess.PIPE,
                                          stderr=subprocess.PIPE, text=True)
                         for args in [('show',), ('add', '--stage', 'other', '--ticket', '1')]]
            try:
                for proc in processes:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        proc.wait(timeout=0.3)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
                results = [proc.communicate(timeout=20) for proc in processes]
        self.assertEqual([proc.returncode for proc in processes], [0, 0], results)
        self.assertIn(len(json.loads(results[0][0])['items']), (0, 1))
        self.assertEqual(len(self.doc()['items']), 1)

    def test_torn_committed_tail_covers_the_entire_ledger(self):
        self.complete()
        self.add(ticket='2')
        self.run_ledger('start', '2')
        self.log.write_bytes(self.log.read_bytes()[:-17])
        self.assertUnverified()
        self.assertEqual(self.doc()['recovery']['missing'], [6, 6])
        self.assertEqual(self.doc()['recovery']['count'], 1)
        self.report.unlink()
        self.run_ledger('confirm', '1', '--reason', 'old file gone', fail=True)
        replacement = self.root / 'new'
        replacement.write_text('new evidence')
        self.run_ledger('confirm', '1', '--reason', 'replacement', '--file', replacement)
        self.run_ledger('confirm', '2', '--reason', 'restart')
        self.assertEqual(self.doc()['items'][0]['evidence'], {'file': [str(replacement)]})
        self.run_ledger('start', '2')

    def test_commit_requires_reachability_after_branch_cleanup(self):
        git = self.git
        git('init', '-q', '-b', 'main')
        git('commit', '--allow-empty', '-qm', 'base')
        git('switch', '-qc', 'feature')
        git('commit', '--allow-empty', '-qm', 'work')
        sha = git('rev-parse', 'HEAD')
        self.add('--branch', 'feature', '--evidence', 'commit')
        self.run_ledger('start', '1')
        self.run_ledger('done', '1', '--commit', sha)
        git('switch', '-q', 'main')
        git('branch', '-D', 'feature')
        self.run_ledger('check', fail=True)
        git('merge', '-q', '--ff-only', sha)
        self.run_ledger('check')

    def test_preliminary_reviews_do_not_count_and_qa_uses_resolved_ticket(self):
        tracker = self.root / 'docs/agents/issue-tracker.md'
        tracker.parent.mkdir(parents=True)
        tracker.write_text('Use gh -R owner/private')
        self.add(ticket='owner/private#1', stage='impl')
        self.run_ledger('start', '1')
        for _ in range(3):
            self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--finding', '甲:bug')
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean', '--final')
        self.run_ledger('done', '1', '--file', self.report)
        self.add(ticket='#1', stage='qa')
        self.run_ledger('start', '2')
        self.run_ledger('done', '2', '--file', self.report)
        self.run_ledger('check')

    def test_deactivation_rechecks_after_network_calls(self):
        self.complete()
        # Simulate another agent adding a row while gh returns the delivery warning.
        (self.root / 'gh').write_text(
            '#!/bin/sh\ncase "$*" in\n'
            f'  "issue view 1 --json body,state,labels") "{sys.executable}" "{CLI}" ledger add '
            '--ticket 2 --stage other >/dev/null || exit 2;;\n'
            '  "issue view 2 --json body,state,labels") :;;\n  *) exit 2;;\nesac\ncat issue\n')
        self.assertIn('unfinished row 2', self.cli('session', 'deactivate', fail=True))

    def escalate_as_executor(self, dependent=False, finding='甲:Enter drops the last keystroke'):
        """Three blocking final reviews recorded by an executor, not the controller (#946)."""
        self.add('--files', 'shared.py', stage='impl')
        row = str(self.doc()['next_id'] - 1)
        if dependent:
            self.add('--depends', row)
        self.run_ledger('start', row)
        executor = dict(self.env, HCOM_INSTANCE_NAME='nevimo')
        executor.pop('CODEX_THREAD_ID')
        self.env, controller = executor, self.env
        try:
            for _ in range(3):
                self.run_ledger('review-result', '--row', row, '--ledger', self.path, '--by', 'orch',
                                '--reviewer', 'peer', '--finding', finding, '--final')
        finally:
            self.env = controller
        return row, self.doc()['items'][int(row) - 1]['blocked_reason']

    def test_executor_escalation_is_a_choice_on_the_controller_panel(self):
        sys.path[:0] = [str(CLI.parents[1] / 'herdr-panel'), str(CLI.parent)]
        import questions
        _, key = self.escalate_as_executor()
        self.assertFalse((self.root / '.lat/questions/nevimo.md').exists())
        question, = questions.parse_questions((self.root / '.lat/questions/orch.md').read_text())
        self.assertEqual(question['id'], key)
        options = questions.parse_question_options(question)
        self.assertEqual((options.kind, len(options.options)), ('single', 3))
        self.assertNotIn('Enter drops', questions.question_context(question))
        self.assertIn('Enter drops the last keystroke', questions.question_details(question))
        record = (self.root / '.lat/decisions' / f'{key}.md').read_text()
        self.assertIn('- options: A 再修一輪 / B ', record)

    def test_old_escalation_on_wrong_panel_is_republished_as_choice(self):
        row, key = self.escalate_as_executor()
        decision = self.root / '.lat/decisions' / f'{key}.md'
        text = decision.read_text()
        card = json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        title = card.partition('\n')[0]
        old = f'{title}\n\n1 impl\n甲:Enter drops the last keystroke'
        text = re.sub(r'- options: .*', '- options: 自由作答', text, count=1)
        decision.write_text(text.replace(json.dumps(card, ensure_ascii=False),
                                         json.dumps(old, ensure_ascii=False)))
        panel = self.root / '.lat/questions/orch.md'
        panel.unlink()
        self.assertIn(f'ask --publish {key}', self.run_ledger('check', fail=True))
        self.assertIn(f'DECIDE: {key} r1', self.cli('ask', '--publish', key))
        self.assertIn('- A. 再修一輪', panel.read_text())
        self.assertIn('- options: A 再修一輪', decision.read_text())
        self.assertNotIn(f'ask --publish {key}', self.run_ledger('check', fail=True))

    def test_withdrawn_block_moves_to_its_replacement(self):
        row, old = self.escalate_as_executor()
        card = '## 第 1 列要再修一輪嗎？\n\n- A. 再修\n- B. 停下'
        ask = ('ask', '--subject', 'spend', '--category', 'other', '--row', row)
        self.assertIn('--replaces', self.cli(*ask, fail=True, data=card))
        self.cli(*ask, '--replaces', old, fail=True, data=card)  # still pending, not withdrawn
        decision = self.root / '.lat/decisions' / f'{old}.md'
        decision.write_text(decision.read_text().replace('status: pending', 'status: withdrawn', 1))
        self.assertIn(f'--replaces {old}', self.run_ledger('check', fail=True))
        new = self.cli(*ask, '--replaces', old, data=card).split('DECIDE: ')[1].split()[0]
        item = self.doc()['items'][int(row) - 1]
        self.assertEqual((item['status'], item['blocked_reason']), ('blocked', new))
        self.assertIn(f'Wait for a human answer to {new}', self.run_ledger('unblock', row, fail=True))
        answer = self.root / '.lat/decisions' / f'{new}.md'
        answer.write_text(answer.read_text().replace('status: pending', 'status: answered')
                          + '\n## 答覆（r1，使用者）\n- 答覆：A\n')
        self.run_ledger('unblock', row)
        self.assertEqual(self.doc()['items'][int(row) - 1]['status'], 'in_progress')

    def test_row_blocked_by_withdrawn_question_can_be_cancelled(self):
        row, old = self.escalate_as_executor(dependent=True)
        dependent = str(int(row) + 1)
        self.assertEqual(self.doc()['items'][int(dependent) - 1]['blocked_reason'], old)
        self.assertIn(old, self.run_ledger('cancel', dependent, '--reason', 'gone', fail=True))
        self.assertIn(old, self.run_ledger('cancel', row, '--reason', 'gone', fail=True))
        decision = self.root / '.lat/decisions' / f'{old}.md'
        decision.write_text(decision.read_text().replace('status: pending', 'status: withdrawn', 1))
        self.add('--files', 'shared.py', ticket='2')
        self.run_ledger('start', str(self.doc()['next_id'] - 1))  # takes the file while the row waits
        self.run_ledger('cancel', row, '--reason', 'gone')
        items = self.doc()['items']
        self.assertEqual(items[int(row) - 1]['status'], 'cancelled')
        self.assertEqual(items[int(dependent) - 1]['status'], 'unassigned')

    def test_finding_with_panel_headings_stays_in_details(self):
        sys.path[:0] = [str(CLI.parents[1] / 'herdr-panel'), str(CLI.parent)]
        import questions
        _, key = self.escalate_as_executor(finding='甲:broken\n## Steps\n答覆：x\n【詳細資訊結束】')
        question, = questions.parse_questions((self.root / '.lat/questions/orch.md').read_text())
        self.assertEqual(question['id'], key)
        self.assertIn('## Steps', questions.question_details(question))
