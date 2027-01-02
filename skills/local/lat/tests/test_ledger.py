"""Ledger CLI tests."""
import json
import re
import os
from pathlib import Path
import shlex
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
if [ "$#" = 5 ] && [ "$1 $2 $4 $5" = 'issue view --json body,state,labels,title' ]; then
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
        self.log = self.path.with_suffix('.delta')
        self.tip = self.path.with_suffix('.delta-tip')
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

    def test_controller_reassigns_a_started_row_and_nobody_else_does(self):
        self.add('--agent', 'first')
        self.run_ledger('start', '1', '--by', 'first')
        taken = self.run_ledger('done', '1', '--file', self.report, '--by', 'second', fail=True)
        self.assertIn('Assigned to first. The controller can hand it over: '
                      'ledger reassign 1 --to second --reason TEXT', taken)
        self.assertIn('Only the controller orch', self.run_ledger(
            'reassign', '1', '--to', 'second', '--reason', 'mine now', '--by', 'second', fail=True))
        self.run_ledger('reassign', '1', '--to', 'second', '--reason', 'first ran out of quota')
        row, = self.doc()['items']
        self.assertEqual((row['agent'], row['status']), ('second', 'in_progress'))
        self.assertEqual([(h['was'], h['to'], h['reason']) for h in row['history'] if h['action'] == 'reassign'],
                         [('first', 'second', 'first ran out of quota')])
        self.run_ledger('done', '1', '--file', self.report, '--by', 'second')
        self.assertIn('only an open row moves', self.run_ledger(
            'reassign', '1', '--to', 'third', '--reason', 'late', fail=True))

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
        self.run_ledger('done', '1', '--qa-counts', '1', '0', '0', '--file', self.report)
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

    def test_qa_counts_block_closing_until_the_user_waives_this_ticket(self):
        (self.root / 'gh').write_text("""#!/bin/sh
[ "$*" = 'issue view 1 --json body,state,labels,title' ] && exec cat issue
[ "$*" = 'issue view 1 --json body -q .body' ] && { echo '- [x] test'; exit 0; }
exit 2
""")
        self.add(stage='qa')
        self.run_ledger('start', '1')
        self.assertIn('ledger done 1 --qa-counts <PASS> <FAIL> <UNPROVEN>',
                      self.run_ledger('done', '1', '--file', self.report, fail=True))
        self.run_ledger('done', '1', '--file', self.report, '--qa-counts', '0', '0', '0', fail=True)
        self.run_ledger('done', '1', '--file', self.report, '--qa-counts', '4', '0', '2')
        self.assertEqual(self.doc()['items'][0]['qa_counts'], {'pass': 4, 'fail': 0, 'unproven': 2})

        def close(comment=''):
            data = dict(hook_event_name='PreToolUse', session_id='sid', cwd=str(self.root), tool_name='Bash',
                        tool_input=dict(command='gh issue close 1' + comment))
            return subprocess.run([sys.executable, self.entry, 'session', 'hook'], cwd=self.root, env=self.env,
                                  text=True, input=json.dumps(data), capture_output=True)
        blocked = close()
        self.assertEqual(blocked.returncode, 2, blocked.stderr)
        self.assertIn('QA row 1 for 1 ended with 0 FAIL and 2 UNPROVEN', blocked.stderr)
        self.assertIn("ledger qa-waive <row> --decision '<ID> r<N>'", blocked.stderr)
        answer = self.root / '.lat/decisions/D1.md'
        answer.parent.mkdir(exist_ok=True)
        answer.write_text('- status: answered\n- version: r1\n要不要關 #11？\n## 答覆\n- 答覆：A\n- 來源：聊天\n')
        self.assertEqual(close(' -c "per D1 r1"').returncode, 2)  # an answer about #11 does not cover #1
        self.assertIn('D1 r1 does not mention #1', self.run_ledger('qa-waive', '1', '--decision', 'D1 r1', fail=True))
        answer.write_text(answer.read_text().replace('#11', '1 號'))  # the user's own way of naming it
        self.assertEqual(close(' -c "per D1 r1"').returncode, 0)
        self.assertEqual(close().returncode, 2)
        self.run_ledger('qa-waive', '1', '--decision', 'D1 r1')
        self.assertEqual(close().returncode, 0)
        self.add(stage='qa')
        self.run_ledger('start', '2')
        self.run_ledger('done', '2', '--file', self.report, '--qa-counts', '5', '1', '0')
        self.assertIn('QA row 2 for 1 ended with 1 FAIL', close().stderr)  # the newest QA of a ticket counts

    def test_blocking_review_reminds_every_third_round_without_blocking(self):
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'base')
        for stage in ('impl', 'spec-review'):
            with self.subTest(stage=stage):
                decisions = self.root / '.lat/decisions'
                existing_cards = set(decisions.glob('D*.md'))
                first = self.doc()['next_id']
                self.add(ticket='42', stage=stage)
                self.add('--depends', str(first))
                self.add('--depends', str(first + 1))
                self.run_ledger('start', str(first))
                review = ('review-result', '--row', str(first), '--reviewer', 'peer')
                if stage == 'impl':
                    review += ('--final',)
                finding = ('--finding', '甲:broken')
                for count in range(1, 10):
                    if stage == 'impl':
                        self.git('commit', '--allow-empty', '-qm', f'candidate {count}')
                    output = self.run_ledger(*review, *finding)
                    self.assertNotIn('DECIDE:', output)
                    if count % 3 == 0:
                        self.assertIn(f'第 {first} 列（票號 42，{stage}）', output)
                        self.assertIn(f'第 {count} 輪', output)
                        self.assertIn('此列未鎖定，可以繼續修復', output)
                        self.assertIn(f"lat.py ask --category other --subject none --row {first} "
                                      "--authority '...'", output)
                        self.assertNotIn('decision', self.doc()['reviews'][-1])
                        if stage == 'impl':
                            self.assertEqual(self.run_ledger(*review, *finding), '')
                    else:
                        self.assertEqual(output, '')
                    doc = self.doc()
                    self.assertEqual([r['status'] for r in doc['items'][-3:]],
                                     ['in_progress', 'unassigned', 'unassigned'])
                    self.assertTrue(all(not r.get('blocks') for r in doc['items'][-3:]))
                    self.assertEqual(set(decisions.glob('D*.md')), existing_cards)
                if stage == 'impl':
                    self.git('commit', '--allow-empty', '-qm', 'fixed')
                self.assertEqual(self.run_ledger(*review, '--clean'), '')
                self.run_ledger('done', str(first), '--file', self.report)
                self.run_ledger('start', str(first + 1))
                self.assertEqual(self.doc()['items'][first - 1]['status'], 'done')

    def ask_to_pause(self, row):
        card = f'## 第 {row} 列要再修一輪嗎？\n\n- A. 再修\n- B. 停下'
        output = self.cli('ask', '--subject', 'spend', '--category', 'other',
                          '--confirm-option', 'A', '--row', str(row), data=card)
        return output.split('DECIDE: ')[1].split()[0]

    def test_question_blocks_transitive_dependents(self):
        self.add()
        self.add('--depends', '1')
        self.add('--depends', '2')
        self.add()
        self.run_ledger('start', '1')
        decision = self.ask_to_pause(1)
        for row in self.doc()['items'][:3]:
            self.assertEqual((row['status'], row['blocked_reason']), ('blocked', decision))
        self.run_ledger('start', '4')
        self.assertIn(decision, self.run_ledger('check', fail=True))
        unblock = ('unblock', '1')
        self.run_ledger(*unblock, fail=True)
        question = self.root / '.lat/decisions' / f'{decision}.md'
        text = question.read_text().replace('status: pending', 'status: answered')
        question.write_text(text)
        self.run_ledger(*unblock, fail=True)
        question.write_text(text + '\n## 答覆（r1，使用者）\n- 答覆：繼續\n')
        self.run_ledger(*unblock)
        self.assertEqual([r['status'] for r in self.doc()['items']],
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
        self.assertFalse(self.path.with_suffix('.delta-recovery').exists())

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
            '  "issue view 1 --json body,state,labels,title -R owner/private") cat issue;;\n  *) exit 1;;\nesac\n')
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

    def test_only_a_review_of_a_tiny_ticket_is_given_the_confirmation_row(self):
        self.add(stage='impl')
        self.add(stage='review')
        self.run_ledger('cancel', '1', '--reason', 'replaced')
        self.add('--tiny', stage='impl')
        self.add('--tiny', stage='other')
        self.add(stage='review')
        self.run_ledger('leave-tiny', '3', '--reason', 'grew')
        self.add(stage='review')
        self.assertEqual([r.get('tiny_impl') for r in self.doc()['items']], [None, None, None, None, 3, None])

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

    def gate(self, *records):
        gate = self.root / '.agents/skills/three-tier-testing/scripts/suite-gate.py'
        gate.parent.mkdir(parents=True, exist_ok=True)
        gate.write_text("import sys, json\n"
                        "assert sys.argv[1:4] == ['status', '--json', '--fingerprint']\n"
                        f"records = {list(records)!r}\n"
                        "print(json.dumps(dict(records=[r for r in records "
                        "if r['fingerprint'].startswith(sys.argv[4])])))\n")

    def test_gate_fingerprint_prefix_is_accepted_and_each_refusal_says_why(self):
        good, bad, old, rerun = 'a' * 64, 'b' * 64, 'c' * 64, 'd' * 64
        self.gate(dict(fingerprint=good, exit_code=0), dict(fingerprint=bad, exit_code=1),
                  dict(fingerprint=old, exit_code=0, content_changed=True),
                  dict(fingerprint=rerun, exit_code=0, rerun_only=True),
                  dict(fingerprint='e' * 12 + '1' * 52, exit_code=0), dict(fingerprint='e' * 12 + '2' * 52, exit_code=0))
        self.add('--evidence', 'gate')
        self.run_ledger('start', '1')
        for value, reason in ((good[:11], 'give at least its first 12 characters'), ('f' * 12, 'no gate record'),
                              (bad[:12], 'that run failed with exit code 1'),
                              (old[:12], 'files changed after that run, run the gate again'),
                              (rerun[:12], f'ledger review-result --row 1 --rerun-ack {rerun}'),
                              ('e' * 12, 'several gate records start with it')):
            with self.subTest(value=value):
                self.assertIn(reason, self.run_ledger('done', '1', '--gate', value, fail=True))
        self.run_ledger('done', '1', '--gate', good[:12])
        self.assertEqual(self.doc()['items'][0]['evidence'], dict(gate=[good]))
        self.run_ledger('check')

    def test_the_real_gate_judges_a_fingerprint_past_its_page_of_records(self):
        skill = self.root / '.agents/skills/three-tier-testing'
        skill.parent.mkdir(parents=True)
        skill.symlink_to(CLI.parents[2] / 'three-tier-testing')
        self.env['SUITE_GATE_STATE_DIR'] = str(self.root / 'gate-state')
        good, lacking = 'a' * 64, 'b' * 64
        run = dict(exit_code=0, content_changed=False, time='2999-01-01T00:00:00+00:00')
        records = [dict(run, fingerprint=good, reusable=True), dict(run, fingerprint=lacking),
                   *[dict(kind='reuse', reused_fingerprint=good, exit_code=0, time=run['time'])] * 12]
        subprocess.run([sys.executable, '-c', 'import importlib.util, json, sys\n'
                        's = importlib.util.spec_from_file_location("g", sys.argv[1])\n'
                        'g = importlib.util.module_from_spec(s); s.loader.exec_module(g)\n'
                        'for record in json.load(sys.stdin): g.append_record(record)',
                        str(skill / 'scripts/suite-gate.py')], input=json.dumps(records), text=True, env=self.env, check=True)
        self.add('--evidence', 'gate')
        self.run_ledger('start', '1')
        self.assertIn('its record lacks reusable', self.run_ledger('done', '1', '--gate', lacking, fail=True))
        self.run_ledger('done', '1', '--gate', good[:12])
        self.assertEqual(self.doc()['items'][0]['evidence'], dict(gate=[good]))

    def test_review_names_its_commit_and_qa_names_the_one_it_tested(self):
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'base')
        base = self.git('rev-parse', 'HEAD')
        self.git('commit', '--allow-empty', '-qm', 'code')
        code = self.git('rev-parse', 'HEAD')
        self.add('--agent', 'impl', '--base-commit', base, stage='impl')
        self.add('--agent', 'tester', stage='qa')
        self.run_ledger('start', '1', '--by', 'impl')
        self.run_ledger('start', '2', '--by', 'tester')
        self.git('commit', '--allow-empty', '-qm', 'screenshots')
        shots = self.git('rev-parse', 'HEAD')
        review = ('review-result', '--row', '1', '--reviewer', 'peer', '--clean', '--final', '--commit')
        self.assertIn('is not a commit of this row', self.run_ledger(*review, 'f' * 40, fail=True))
        self.assertIn('is not newer than the base this row started from', self.run_ledger(*review, base, fail=True))
        self.run_ledger(*review, code[:10])
        self.assertEqual(self.doc()['reviews'][-1]['commit'], code)
        refusal = self.run_ledger('done', '2', '--by', 'tester', '--file', self.report, fail=True)
        self.assertIn(f'was at {code[:12]} when this row started and is at {shots[:12]} now', refusal)
        self.assertIn(f'ledger done 2 --commit {code} (you tested the earlier one', refusal)
        self.assertIn(f'or --commit {shots} (you switched to the candidate', refusal)
        self.run_ledger('done', '2', '--by', 'tester', '--file', self.report, '--commit', code, '--qa-counts', '1', '0', '0')
        self.assertEqual(self.doc()['items'][1]['evidence']['commit'], [code])

    def test_commit_is_looked_for_on_the_integration_branch_the_project_names(self):
        self.git('init', '-q', '-b', 'dev')
        self.git('commit', '--allow-empty', '-qm', 'merged work')
        merged = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', '--orphan', 'production')
        self.git('commit', '--allow-empty', '-qm', 'release')
        self.add('--evidence', 'commit')
        self.run_ledger('start', '1')
        refusal = self.run_ledger('done', '1', '--commit', merged, fail=True)
        self.assertIn('neither the ledger nor .lat/preauth.toml names an integration branch', refusal)
        self.assertIn('(production) and is not there', refusal)
        (self.root / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.run_ledger('done', '1', '--commit', merged)
        self.run_ledger('check')

    def printed(self, text, verb):
        """The ledger command a refusal prints, as argument words after `ledger`."""
        command = re.search(rf'ledger ({verb} [^`\n]+?)(?: --reason WHY)?(?=$|`|\n)', text, re.M)
        self.assertIsNotNone(command, text)
        return shlex.split(command[1])

    def commits(self, *names, branch='main'):
        self.git('init', '-q', '-b', branch)
        made = []
        for name in names:
            self.git('commit', '--allow-empty', '-qm', name)
            made.append(self.git('rev-parse', 'HEAD'))
        return made

    def test_qa_in_a_detached_worktree_closes_before_the_merge(self):
        base, = self.commits('base', branch='dev')
        (self.root / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        tree = self.root / 'qa-tree'
        self.git('worktree', 'add', '-q', '--detach', str(tree), base)

        def commit(name):
            self.git('-C', str(tree), 'commit', '--allow-empty', '-qm', name)
            return self.git('-C', str(tree), 'rev-parse', 'HEAD')

        first = commit('started on')
        self.add('--agent', 'tester', '--worktree', str(tree), '--evidence', 'file', stage='qa')
        self.add('--agent', 'tester', '--worktree', str(tree), stage='qa')
        for row in ('1', '2'):
            self.run_ledger('start', row, '--by', 'tester')
        later = commit('candidate')
        done = ('--by', 'tester', '--file', self.report, '--qa-counts', '1', '0', '0', '--commit')
        self.run_ledger('done', '1', *done, first)
        self.run_ledger('done', '2', *done, later)
        self.add('--agent', 'tester', '--evidence', 'commit')
        self.run_ledger('start', '3', '--by', 'tester')
        refusal = self.run_ledger('done', '3', '--by', 'tester', '--commit', later, fail=True)
        self.assertIn(f'invalid commit evidence: {later}: ', refusal)
        self.assertIn('not on `dev`', refusal)

    def test_a_commit_is_not_added_to_a_closed_implementation_row(self):
        base, fix = self.commits('base', 'late fix')
        self.add('--agent', 'impl', '--base-commit', base, '--evidence', 'file', stage='impl')
        self.run_ledger('start', '1', '--by', 'impl')
        self.run_ledger('review-result', '--row', '1', '--reviewer', 'peer', '--clean', '--final')
        self.run_ledger('done', '1', '--by', 'impl', '--file', self.report)
        refusal = self.run_ledger('amend', '1', '--reason', 'late fix', '--commit', fix, '--by', 'impl', fail=True)
        self.assertIn('Row 1 is an implementation row', refusal)
        self.assertIn('ledger add --stage impl --ticket 1 --agent impl', refusal)
        self.assertNotIn('commit', self.doc()['items'][0]['evidence'])
        refusal = self.run_ledger('amend', '1', '--reason', 'rebased', '--replace-commit', base, fix,
                                  '--by', 'impl', fail=True)
        self.assertIn('implementation (impl) row cannot use --replace-commit', refusal)

    def test_tiny_confirmation_records_the_commit_the_reviewer_named(self):
        base, read, moved = self.commits('base', 'read', 'not read')
        self.add('--tiny', '--agent', 'impl', '--base-commit', base, stage='impl')
        self.add(stage='other')
        self.run_ledger('start', '1', '--by', 'impl')
        self.run_ledger('start', '2')
        confirm = ('review-result', '--reviewer', 'peer', '--clean', '--final', '--tiny-confirm', '--commit', read)
        self.run_ledger(*confirm, '--row', '1')
        record = self.doc()['reviews'][-1]
        self.assertEqual((record['commit'], record['tiny']['commit']), (read, read))
        self.assertIn('only read on an implementation row', self.run_ledger(
            'review-result', '--row', '2', '--reviewer', 'peer', '--clean', '--commit', read, fail=True))

    def test_one_printed_command_replaces_every_gone_evidence_file(self):
        first, second = self.root / 'a.md', self.root / 'b.md'
        for path in (first, second):
            path.write_text('evidence')
        self.add('--agent', 'worker')
        self.run_ledger('start', '1', '--by', 'worker')
        self.run_ledger('done', '1', '--by', 'worker', '--file', first, '--file', second)
        first.unlink()
        second.unlink()
        refusal = self.run_ledger('check', fail=True)
        command = self.printed(refusal, 'amend')
        self.assertEqual(command.count('--replace-file'), 2, refusal)
        command = [str(self.report) if word == 'NEW' else word for word in command]
        partial = self.run_ledger('amend', '1', '--reason', 'moved', '--replace-file', first, self.report, fail=True)
        self.assertEqual(self.printed(partial, 'amend').count('--replace-file'), 2, partial)
        self.run_ledger(*command, '--reason', 'moved')
        self.run_ledger('check')

    def test_controller_adds_evidence_to_a_done_row_and_the_row_stays_done(self):
        self.add('--agent', 'worker')
        self.run_ledger('start', '1', '--by', 'worker')
        self.run_ledger('done', '1', '--by', 'worker', '--file', self.report)
        later = self.root / 'room-check.md'
        later.write_text('checked in the real room')
        amend = ('amend', '1', '--reason', 'final room check', '--file')
        self.assertIn('Only the controller orch or the row', self.run_ledger(*amend, later, '--by', 'other', fail=True))
        self.assertIn('invalid file evidence', self.run_ledger(*amend, 'missing.md', fail=True))
        self.assertEqual(self.doc()['items'][0]['evidence'], dict(file=[str(self.report)]))
        self.run_ledger(*amend, later)
        row, = self.doc()['items']
        self.assertEqual((row['status'], row['evidence']), ('done', dict(file=[str(self.report), str(later)])))
        self.assertEqual([(h['action'], h['reason'], h['added']) for h in row['history'] if h['action'] == 'amend'],
                         [('amend', 'final room check', dict(file=[str(later)]))])
        self.run_ledger('check')
        self.add()
        self.assertIn('Give a done row', self.run_ledger('amend', '2', '--reason', 'x', '--file', later, fail=True))

    def test_repeated_evidence_is_kept_once_and_each_amend_stays_in_the_history(self):
        good = 'ab12' * 16
        self.gate(dict(fingerprint=good, exit_code=0))
        later = self.root / 'later.md'
        later.write_text('evidence')
        self.add('--agent', 'worker')
        self.run_ledger('start', '1', '--by', 'worker')
        # A gate given by its first characters and in full is one gate.
        self.run_ledger('done', '1', '--by', 'worker', '--file', self.report, '--file', self.report,
                        '--gate', good[:12], '--gate', good)
        self.assertEqual(self.doc()['items'][0]['evidence'], dict(file=[str(self.report)], gate=[good]))
        self.run_ledger('amend', '1', '--reason', 'same report', '--file', self.report, '--gate', good[:12])
        self.run_ledger('amend', '1', '--reason', 'given twice', '--file', later, '--file', later, '--file', self.report)
        row, = self.doc()['items']
        self.assertEqual(row['evidence'], dict(file=[str(self.report), str(later)], gate=[good]))
        self.assertEqual([h['reason'] for h in row['history'] if h['action'] == 'amend'], ['same report', 'given twice'])
        self.run_ledger('check')

    def test_missing_evidence_file_of_a_done_row_is_replaced_and_the_session_closes(self):
        gone, other, later = self.root / 'gone.md', self.root / 'other.md', self.root / 'later.md'
        for path in (gone, other, later):
            path.write_text('evidence')
        self.add('--agent', 'worker')
        self.run_ledger('start', '1', '--by', 'worker')
        self.run_ledger('done', '1', '--by', 'worker', '--file', gone, '--file', other)
        swap = ('amend', '1', '--reason', 'report was moved', '--replace-file')
        self.assertIn('still exists', self.run_ledger(*swap, gone, later, fail=True))
        gone.unlink()
        refusal = self.run_ledger('check', fail=True)
        self.assertIn(f'ledger amend 1 --replace-file {gone} NEW --reason WHY', refusal)
        self.cli('session', 'deactivate', fail=True)
        self.assertIn('Only the controller orch or the row', self.run_ledger(*swap, gone, later, '--by', 'x', fail=True))
        self.assertIn('not an existing nonempty file', self.run_ledger(*swap, gone, 'missing.md', fail=True))
        self.assertIn('is not a file entry of row 1', self.run_ledger(*swap, 'never.md', later, fail=True))
        self.assertEqual(self.doc()['items'][0]['evidence']['file'], [str(gone), str(other)])
        self.run_ledger(*swap, gone, later)
        row = self.doc()['items'][0]
        self.assertEqual((row['status'], row['evidence']['file']), ('done', [str(later), str(other)]))
        entry = row['history'][-1]
        self.assertEqual((entry['action'], entry['reason'], entry['replaced']),
                         ('amend', 'report was moved', [[str(gone), str(later)]]))
        other.unlink()
        self.run_ledger('amend', '1', '--reason', 'same content', '--replace-file', other, later, '--by', 'worker')
        self.assertEqual(self.doc()['items'][0]['evidence']['file'], [str(later)])
        self.cli('session', 'deactivate')

    def test_controller_repairs_rebased_short_commit_evidence_and_deactivates(self):
        self.commits('base', branch='dev')
        (self.root / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.git('switch', '-qc', 'feature')
        (self.root / 'delivered').write_text('result\n')
        self.git('add', 'delivered')
        self.git('commit', '-qm', 'deliver')
        old = self.git('rev-parse', '--short=8', 'HEAD')
        (self.root / 'follow-up').write_text('follow-up result\n')
        self.git('add', 'follow-up')
        self.git('commit', '-qm', 'follow up')
        follow_up = self.git('rev-parse', 'HEAD')
        self.add('--agent', 'departed', '--branch', 'feature', '--evidence', 'commit')
        self.run_ledger('start', '1', '--by', 'departed')
        self.run_ledger('done', '1', '--by', 'departed', '--commit', old, '--commit', follow_up)
        self.git('switch', '-q', 'dev')
        self.git('commit', '--allow-empty', '-qm', 'new base')
        self.git('rebase', '-q', 'dev', 'feature')
        self.git('switch', '-q', 'dev')
        self.git('merge', '-q', '--ff-only', 'feature')
        self.git('branch', '-D', 'feature')
        new = self.git('rev-parse', 'HEAD^')
        new_follow_up = self.git('rev-parse', 'HEAD')

        refusal = self.run_ledger('check', fail=True)
        self.assertIn(f'invalid commit evidence: {old}', refusal)
        self.assertIn(f'ledger amend 1 --replace-commit {old} NEW --reason WHY', refusal)
        self.cli('session', 'deactivate', fail=True)
        self.run_ledger('amend', '1', '--replace-commit', old, new[:8],
                        '--replace-commit', follow_up, new_follow_up, '--reason', 'rebased before landing')
        row, = self.doc()['items']
        self.assertEqual((row['status'], row['evidence']['commit']), ('done', [new, new_follow_up]))
        entry = row['history'][-1]
        self.assertEqual((entry['by'], entry['reason']), ('orch', 'rebased before landing'))
        self.assertEqual([(repair['old'], repair['new']) for repair in entry['replaced_commits']],
                         [(old, new), (follow_up, new_follow_up)])
        self.run_ledger('check')
        self.cli('session', 'deactivate')

    def test_commit_repair_refusals_preserve_snapshot_and_journal(self):
        base, = self.commits('base', branch='dev')
        (self.root / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.git('switch', '-qc', 'feature')
        (self.root / 'delivered').write_text('result\n')
        self.git('add', 'delivered')
        self.git('commit', '-qm', 'deliver')
        old = self.git('rev-parse', 'HEAD')
        self.add('--agent', 'worker', '--branch', 'feature', '--evidence', 'commit', stage='research')
        self.run_ledger('start', '1', '--by', 'worker')
        self.run_ledger('done', '1', '--by', 'worker', '--commit', old)
        amend = ('amend', '1', '--reason', 'rebased', '--replace-commit')
        self.assertIn('still passes', self.run_ledger(*amend, old, old, fail=True))

        self.git('switch', '-q', 'dev')
        self.git('commit', '--allow-empty', '-qm', 'advance dev')
        empty = self.git('rev-parse', 'HEAD')
        (self.root / 'unrelated').write_text('other content\n')
        self.git('add', 'unrelated')
        self.git('commit', '-qm', 'different patch')
        different = self.git('rev-parse', 'HEAD')
        self.git('switch', '-qc', 'landed', empty)
        self.git('cherry-pick', old)
        new = self.git('rev-parse', 'HEAD')
        self.git('branch', '-D', 'feature')
        files = (self.path, self.log, self.tip)
        before = [path.read_bytes() for path in files]
        for previous, candidate, actor, message in (
            (base, new, 'orch', 'is not a commit entry'),
            (old, new, 'stranger', 'Only the controller'),
            (old, new, 'orch', f'ledger amend 1 --replace-commit {old} NEW --reason WHY'),
            (old, different, 'orch', 'different stable patch-ids'),
            (old, empty, 'orch', 'empty patch-id'),
        ):
            with self.subTest(message=message):
                self.assertIn(message, self.run_ledger(*amend, previous, candidate, '--by', actor, fail=True))
                self.assertEqual([path.read_bytes() for path in files], before)

        self.git('switch', '-q', 'dev')
        self.git('merge', '-qm', 'merge rebased work', 'landed')
        merge = self.git('rev-parse', 'HEAD')
        self.assertIn('is a merge commit', self.run_ledger(*amend, old, merge, fail=True))
        refusal = self.run_ledger(*amend, base, new, '--replace-commit', old, new, fail=True)
        self.assertIn(f'{base} is not a commit entry', refusal)
        self.assertEqual([path.read_bytes() for path in files], before)
        self.git('reflog', 'expire', '--expire=all', '--all')
        self.git('gc', '--prune=now')
        self.assertIn(f'Cannot compute patch-id for {old}', self.run_ledger(*amend, old, new, fail=True))
        self.assertEqual([path.read_bytes() for path in files], before)

    def test_only_the_agent_who_did_a_row_adds_a_commit_to_it(self):
        self.git('init', '-q', '-b', 'main')
        self.git('commit', '--allow-empty', '-qm', 'tested')
        self.add('--agent', 'tester', stage='qa')
        self.run_ledger('start', '1', '--by', 'tester')
        self.run_ledger('done', '1', '--by', 'tester', '--file', self.report, '--qa-counts', '1', '0', '0')
        self.git('commit', '--allow-empty', '-qm', 'never tested')
        later = self.git('rev-parse', 'HEAD')
        refusal = self.run_ledger('amend', '1', '--reason', 'merge needs it', '--commit', later, fail=True)
        self.assertIn('Only tester, who did row 1, can add a commit to it', refusal)
        self.assertIn('ledger amend 1 --commit SHA --reason WHY', refusal)
        self.assertNotIn('commit', self.doc()['items'][0]['evidence'])
        self.run_ledger('amend', '1', '--reason', 'retested the fix', '--commit', later, '--by', 'tester')
        self.assertEqual(self.doc()['items'][0]['evidence']['commit'], [later])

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
        self.run_ledger('done', '2', '--qa-counts', '1', '0', '0', '--file', self.report)
        self.run_ledger('check')

    def test_deactivation_rechecks_after_network_calls(self):
        self.complete()
        # Simulate another agent adding a row while gh returns the delivery warning.
        (self.root / 'gh').write_text(
            '#!/bin/sh\ncase "$*" in\n'
            f'  "issue view 1 --json body,state,labels,title") "{sys.executable}" "{CLI}" ledger add '
            '--ticket 2 --stage other >/dev/null || exit 2;;\n'
            '  "issue view 2 --json body,state,labels,title") :;;\n  *) exit 2;;\nesac\ncat issue\n')
        self.assertIn('unfinished row 2', self.cli('session', 'deactivate', fail=True))

    def historical_escalation(self, finding='甲:Enter drops the last keystroke'):
        """Create a legacy decision and attach it to the row for panel compatibility tests."""
        self.add('--files', 'shared.py', stage='impl')
        self.run_ledger('start', '1')
        script = """
from pathlib import Path
import sys
import lat_ask
import lat_ledger

workspace = Path.cwd()
row = lat_ledger.verified(Path(sys.argv[1]))['items'][0]
key = lat_ask.escalate(workspace, 'sid', row, sys.argv[2], owner='orch')
lat_ledger.block_question(workspace, 'sid', row['id'], key)
print(key)
"""
        key = subprocess.check_output(
            [sys.executable, '-c', script, self.path, finding], cwd=self.root,
            env=dict(self.env, PYTHONPATH=str(CLI.parent), HCOM_INSTANCE_NAME='nevimo'),
            text=True).strip()
        return key

    def test_executor_escalation_is_a_choice_on_the_controller_panel(self):
        sys.path[:0] = [str(CLI.parents[1] / 'herdr-panel'), str(CLI.parent)]
        import questions
        key = self.historical_escalation()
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
        key = self.historical_escalation()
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
        row = '1'
        self.add()
        self.run_ledger('start', row)
        old = self.ask_to_pause(row)
        card = '## 第 1 列要再修一輪嗎？\n\n- A. 再修\n- B. 停下'
        ask = ('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A', '--row', row)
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
        row = '1'
        self.add('--files', 'shared.py', stage='impl')
        self.add('--depends', row)
        self.run_ledger('start', row)
        old = self.ask_to_pause(row)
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
        key = self.historical_escalation(finding='甲:broken\n## Steps\n答覆：x\n【詳細資訊結束】')
        question, = questions.parse_questions((self.root / '.lat/questions/orch.md').read_text())
        self.assertEqual(question['id'], key)
        self.assertIn('## Steps', questions.question_details(question))

    def test_estimate_moves_after_start_and_keeps_the_old_one(self):
        self.add()
        self.run_ledger('start', '1', '--eta', '+30m')
        first = self.doc()['items'][0]['estimate']
        self.assertIn('ledger estimate 1 --eta', self.run_ledger('start', '1', '--eta', '+2h', fail=True))
        self.run_ledger('estimate', '1', '--eta', '+2h', '--reason', 'queued behind the full suite')
        row, = self.doc()['items']
        self.assertGreater(row['estimate'], first)
        self.assertGreater(row['deadline'], row['estimate'])
        self.assertEqual([(e['was'], e['reason']) for e in row['estimates']],
                         [(first, 'queued behind the full suite')])
        self.assertIn('Assigned to orch', self.run_ledger('estimate', '1', '--eta', '+3h', '--reason', 'x',
                                                         '--by', 'other', fail=True))
        self.run_ledger('estimate', '1', '--eta', '+3h', fail=True)
        self.add(ticket='2')
        self.assertIn('Start this row first', self.run_ledger('estimate', '2', '--eta', '+1h', '--reason', 'x',
                                                              fail=True))
