"""Public preauth CLI with temporary controller, config, Git and HCOM state."""
import contextlib
import json
import os
import shlex
import shutil
import re
import sqlite3
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
SESSION = '11111111-1111-4111-8111-111111111111'
# The dispatcher lands separately in #896. Exercise the identical command group in isolation.
DRIVER = """
import argparse, sys
sys.path.insert(0, sys.argv.pop(1))
import os, datetime
if os.environ.get("FROZEN_NOW"):
    class Frozen(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls.fromisoformat(os.environ["FROZEN_NOW"]).astimezone(tz)
    datetime.datetime = Frozen
import lat_preauth
parser = argparse.ArgumentParser()
lat_preauth.register(parser.add_subparsers(required=True))
args = parser.parse_args()
sys.exit(args.func(args))
"""
# Fixture Git ignores the host's Git config and hooks, so pushes to the temp remote run no
# installed hook.
# Its own author too: a host without a global identity or a domain name has none to guess.
GIT_ENV = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@t', GIT_COMMITTER_NAME='t',
               GIT_COMMITTER_EMAIL='t@t')


def git(cwd, *args):
    return subprocess.run(['git', '-c', f'core.hooksPath={os.devnull}', '-C', str(cwd), *args],
                          check=True, capture_output=True, text=True, env=GIT_ENV).stdout.strip()


# hcom's entry for the controller that `session` records.
OWN = dict(name='orch', tool='claude', session_id=SESSION, status='active')


class PreauthCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-q', '-b', 'dev')
        git(self.repo, 'config', 'user.email', 't@example.com')
        git(self.repo, 'config', 'user.name', 'T')
        (self.repo / 'a.txt').write_text('a\n')
        git(self.repo, 'add', 'a.txt')
        git(self.repo, 'commit', '-q', '-m', 'first')
        self.gate_state = self.root / 'gate-state'
        self.config = self.root / 'xdg'
        self.global_file = self.config / 'lat' / 'preauth.toml'
        self.project_file = self.repo / '.lat' / 'preauth.toml'
        self.scripts = SCRIPTS
        self.sessions = self.root / 'state/lat2/sessions'
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        # The advisor CLIs are stubbed too: an ask may now call them.
        for name in ('hcom', 'gh', 'agy', 'codex', 'claude'):
            self.write(self.bin / name, '#!/bin/sh\nexit 99\n')
            (self.bin / name).chmod(0o755)

    def session(self, status='active', **extra):
        self.write(self.sessions / f'claude-{SESSION}.json', json.dumps(dict(
            version=2, agent='orch', client='claude', session_id=SESSION, round=1,
            workspace=str(self.repo), status=status, **extra)))

    def run_tool(self, *args, cwd=None, stdin='', moment=''):
        environment = dict(FROZEN_NOW=moment, HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config),
                           GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                           XDG_STATE_HOME=str(self.root / 'state'), CLAUDE_CODE_SESSION_ID=SESSION,
                           PATH=f'{self.bin}:{os.environ["PATH"]}', SUITE_GATE_STATE_DIR=str(self.gate_state))
        command = [sys.executable, '-c', DRIVER, str(self.scripts), 'preauth', *args]
        return subprocess.run(command, capture_output=True, text=True, cwd=cwd or self.repo,
                              input=stdin, env=environment, timeout=30)

    def check(self, action, *extra, **kwargs):
        result = self.run_tool('check', '--action', action, *extra, '--json', **kwargs)
        self.assertEqual(result.stderr, '')
        verdict = json.loads(result.stdout)
        self.assertEqual(result.returncode, 0 if verdict['verdict'] == 'allow' else 1)
        return verdict

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def commit(self, message, name='b.txt'):
        (self.repo / name).write_text(message + '\n')
        git(self.repo, 'add', name)
        git(self.repo, 'commit', '-q', '-m', message)
        return git(self.repo, 'rev-parse', 'HEAD')

    def ready_merge(self, *, qa='qa', reviewer='peer', passed=True, problem=False, tiny=False, stale=False,
                    mutate=None, **qa_fields):
        head = git(self.repo, 'rev-parse', 'HEAD')
        path = self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        self.session(ledger=str(path))
        impl = dict(id=1, agent='dev', stage='impl', ticket='#1', status='done', tiny=False,
                    evidence={'commit': [head[:10]]})
        doc = dict(workspace=str(self.repo), items=[impl, dict(impl, id=2, stage=qa, agent='tester', ticket='1', **qa_fields)],
                   reviews=[dict(row=1, reviewer=reviewer, final=True, commit=head, findings=[])],
                   problems=[dict(id=1, row=2, level='甲', resolution=None)] if problem else [])
        if qa is None:
            doc['items'].pop()
        if reviewer is None:
            doc['reviews'].clear()
        if stale:
            doc['reviews'][0]['commit'] = '0' * 40
        if tiny:
            base = git(self.repo, 'rev-parse', 'HEAD^')
            impl.update(tiny=True, base_commit=base)
            impl['evidence']['gate'] = ['a' * 64]
            check = subprocess.check_output([sys.executable, '-c',
                'import sys,json; sys.path.insert(0,sys.argv[1]); import lat_preauth_size as s; '
                'print(json.dumps(s.tiny_check(sys.argv[2],sys.argv[3])))', str(SCRIPTS), str(self.repo), base])
            doc['reviews'][0]['tiny'] = dict(json.loads(check), commit=head)
            doc['reviews'].append(dict(row=1, reviewer='second', final=True, commit=head, findings=[]))
        if mutate:
            mutate(doc)
        subprocess.run([sys.executable, '-c',
                        'import sys,json,pathlib; sys.path.insert(0,sys.argv[1]); import _journal as j; '
                        'p=pathlib.Path(sys.argv[2]); p.parent.mkdir(parents=True,exist_ok=True); '
                        'j.append(p,j.load(p)[0] if p.exists() else j.ZERO,json.load(sys.stdin),"fixture")',
                        str(SCRIPTS), str(path)], input=json.dumps(doc), text=True, check=True)
        if passed is not None:
            self.gate_summaries(dict(commit=head, passed=passed))
        return head

    def gate_summaries(self, *summaries):
        """Make these the only records of the gate: affected summaries of a commit, pre-merge and
        passing unless they say otherwise."""
        self.no_gate_records()
        self.write(self.gate_state / 'ledger.jsonl', ''.join(json.dumps(dict(dict(
            kind='affected-summary', purpose='pre-merge', passed=True, base='0' * 40, run_id='1' * 32,
            content_changed=False, rerun_only=[], tree=git(self.repo, 'rev-parse', f"{given['commit']}^{{tree}}")),
            **given)) + '\n' for given in summaries))

    def no_gate_records(self):
        shutil.rmtree(self.gate_state, ignore_errors=True)


class LayerTests(PreauthCase):
    def ledger(self, *args, fail=False):
        path = self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        result = subprocess.run([sys.executable, str(SCRIPTS / 'lat.py'), 'ledger', *args, '--ledger', str(path)],
                                cwd=self.repo, capture_output=True, text=True,
                                env=dict(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config),
                                         PATH=f'{self.bin}:{os.environ["PATH"]}',
                                         GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull))
        self.assertEqual(result.returncode != 0, fail, (args, result.stdout, result.stderr))
        return result.stderr if fail else result.stdout

    def amendable(self, mutate=lambda doc: None):
        """A mergeable ledger that the ledger commands can also write to."""
        def complete(doc):
            doc.update(orchestrator='boss', next_id=len(doc['items']) + 1, session_id=SESSION)
            for row in doc['items']:
                row.update(history=[], evidence_kinds=['commit'], worktree=None, branch=None,
                           base_commit=None, files=[], depends_on=[])
            mutate(doc)
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        self.write(self.bin / 'gh', '#!/bin/sh\nexit 1\n')
        (self.bin / 'gh').chmod(0o755)
        return self.ready_merge(mutate=complete)

    def later_commit(self, head):
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'late fix')
        fix = git(self.repo, 'rev-parse', 'HEAD')
        self.gate_summaries(dict(commit=head), dict(commit=fix))
        return fix

    def test_a_merge_check_reads_only_the_summaries_of_its_content(self):
        head = self.amendable()
        others = [dict(commit=head, tree=f'{n:040}') for n in range(5)]
        self.gate_summaries(*others, dict(commit=head, purpose='post-merge'), dict(commit=head))
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', head)['verdict'], 'allow')
        with contextlib.closing(sqlite3.connect(self.gate_state / 'suite-gate.db')) as db, db:
            db.execute("UPDATE records SET data = 'not JSON' WHERE id < 7")
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', head)['verdict'], 'allow')

    def test_the_route_for_a_late_fix_reaches_an_allowed_merge(self):
        head = self.amendable()
        fix = self.later_commit(head)
        refusal = self.ledger('amend', '1', '--reason', 'late fix', '--commit', fix, '--by', 'dev', fail=True)
        route = shlex.split(re.search(r'`ledger (add [^`]+)`', refusal)[1])
        self.ledger(*route, '--by', 'boss')
        self.ledger('start', '3', '--by', 'dev')
        self.ledger('review-result', '--row', '3', '--reviewer', 'peer', '--clean', '--final', '--by', 'peer')
        self.ledger('done', '3', '--by', 'dev', '--commit', fix)
        self.ledger('add', '--ticket', '#1', '--stage', 'qa', '--agent', 'tester', '--by', 'boss')
        self.ledger('start', '4', '--by', 'tester')
        report = self.repo / 'qa.md'
        report.write_text('passed')
        self.ledger('done', '4', '--by', 'tester', '--file', str(report), '--commit', fix, '--qa-counts', '1', '0', '0')
        verdict = self.check('merge', '--branch', 'dev', '--commit', fix)
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])

    def test_a_first_commit_added_to_a_row_keeps_the_one_it_was_closed_on(self):
        report = self.repo / 'qa.md'

        def closed_without_commit(doc):
            report.write_text('passed')
            doc['items'][1].update(candidate=git(self.repo, 'rev-parse', 'HEAD'),
                                   evidence={'file': [str(report)]}, evidence_kinds=['file'])
        head = self.amendable(closed_without_commit)
        fix = self.later_commit(head)
        self.ledger('amend', '2', '--reason', 'retested', '--commit', fix, '--by', 'tester')
        for commit in (head, fix):
            with self.subTest(commit=commit):
                reasons = self.check('merge', '--branch', 'dev', '--commit', commit)['reasons']
                self.assertFalse([r for r in reasons if 'Finish QA' in r], reasons)

    def test_repaired_qa_commit_does_not_count_as_testing_the_new_candidate(self):
        git(self.repo, 'switch', '-qc', 'old-qa')
        old = self.commit('candidate')
        git(self.repo, 'switch', '-q', 'dev')
        self.commit('new base', 'base.txt')
        git(self.repo, 'cherry-pick', old)
        git(self.repo, 'branch', '-D', 'old-qa')

        def old_evidence(doc):
            doc['integration_branch'] = 'dev'
            doc['items'][1]['evidence'] = {'commit': [old]}

        new = self.amendable(mutate=old_evidence)
        args = ('merge', '--branch', 'dev', '--commit', new)
        amend = ('amend', '2', '--reason', 'rebased', '--replace-commit', old, new)
        self.assertIn('Only tester', self.ledger(*amend, '--by', 'boss', fail=True))
        self.ledger(*amend, '--by', 'tester')
        self.ledger('check')
        self.assertIn(f'Finish QA for #1 at {new}', self.check(*args)['reasons'])
        self.ledger('amend', '2', '--reason', 'tested the landed commit', '--commit', new, '--by', 'tester')
        self.assertEqual(self.check(*args)['verdict'], 'allow')

    def test_merge_requires_current_review_completed_qa_and_passing_summary(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        args = ('merge', '--branch', 'dev')
        self.assertEqual(self.check(*args)['verdict'], 'fix')
        for bad in (dict(passed=None), dict(passed=False), dict(qa='qa-draft'),
                    dict(reviewer='@dev'), dict(problem=True), dict(stale=True)):
            with self.subTest(bad):
                head = self.ready_merge(**bad)
                # Agent-fixable; past three send-backs it escalates to ask (test_preauth_routing).
                self.assertIn(self.check(*args, '--commit', head)['verdict'], ('fix', 'escalate'))
        head = self.ready_merge()
        self.assertEqual(self.check(*args, '--commit', head)['verdict'], 'allow')
        # A pass made with uncommitted changes names the commit but tested other content.
        self.gate_summaries(dict(commit=head, tree='0' * 40))
        self.assertEqual(self.check(*args, '--commit', head)['verdict'], 'fix')
        self.assertEqual(self.check(*args, '--commit', self.commit('new'))['verdict'], 'fix')

    def test_production_and_release_ask_about_failed_qa_of_shipped_tickets_and_list_unproven(self):
        failed = dict(qa_counts={'pass': 3, 'fail': 1, 'unproven': 1})
        text = 'QA row 2 for 1 ended with 1 FAIL and 1 UNPROVEN'
        self.ready_merge(**failed)
        # No shipped commit cites #1 yet: the result is another ticket's business.
        self.assertNotIn(text, json.dumps(self.check('deploy-prod'), ensure_ascii=False))
        subprocess.run(['git', '-C', str(self.repo), '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit',
                        '--allow-empty', '--no-verify', '-qm', 'fix: faster list (#1)'], check=True, env=GIT_ENV)
        self.ready_merge(**failed)
        for action, extra in (('deploy-prod', ()), ('push', ('--branch', 'main'))):
            verdict = self.check(action, *extra)
            reason, = [r for r in verdict['reasons'] if text in r]
            self.assertIn("ledger qa-waive 2 --decision '<ID> r<N>'", reason)
            self.assertIsNone(verdict['reason_fixes'][verdict['reasons'].index(reason)])
        # The test site is where open items get proven, and dev is not a release.
        self.assertNotIn(text, ' '.join(self.check('deploy-test')['reasons']))
        self.assertNotIn(text, ' '.join(self.check('push', '--branch', 'dev')['reasons']))
        self.ready_merge(**failed, qa_waiver='D1 r1')
        self.assertNotIn(text, ' '.join(self.check('deploy-prod')['reasons']))
        # UNPROVEN alone does not ask: it is listed, so the record and the delivery report carry it.
        self.ready_merge(qa_counts={'pass': 3, 'fail': 0, 'unproven': 2})
        verdict = self.check('deploy-prod')
        listed = 'ships with QA row 2 for 1 ended with 0 FAIL and 2 UNPROVEN'
        self.assertNotIn('UNPROVEN', ' '.join(verdict['reasons']))
        self.assertIn(listed, verdict['basis'])

    def test_merge_reports_both_missing_review_and_missing_qa(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        head = self.ready_merge(qa=None, reviewer=None)
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('fix merge dev', result.stdout)
        self.assertIn(f'Row 1 needs an independent final review of {head}', result.stdout)
        self.assertIn(f'Finish QA for #1 at {head}', result.stdout)

    def test_merge_do_rechecks_aliased_qa_before_running_command(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        head = self.ready_merge()  # Implementation #1 and QA 1 refer to the same ticket.
        flags = ('--branch', 'dev', '--commit', head)
        self.assertEqual(self.check('merge', *flags)['verdict'], 'allow')
        self.ready_merge(problem=True)
        result = self.run_tool('do', '--action', 'merge', *flags, '--', sys.executable,
                               '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode, 1)
        self.assertIn('check sent merge back to the agent', result.stderr)
        self.assertIn('Resolve problem 1', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())

    def test_confirmed_tiny_exception_only_skips_qa_for_docs_or_tests(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        for name, expected in [('readme.md', 'allow'), ('code.py', 'fix')]:
            self.commit('fix #1', name)
            head = self.ready_merge(qa='qa-draft', tiny=True)
            verdict = self.check('merge', '--branch', 'dev', '--commit', head)
            self.assertEqual(verdict['verdict'], expected, verdict)

    def leave_tiny(self, row='1', fail=False):
        path = self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        result = subprocess.run([sys.executable, str(SCRIPTS / 'lat.py'), 'ledger', 'leave-tiny', row,
                                 '--reason', 'marked tiny by mistake', '--by', 'orch', '--ledger', str(path)],
                                capture_output=True, text=True, cwd=self.repo, env=GIT_ENV, timeout=30)
        self.assertEqual(result.returncode == 0, not fail, result.stderr)

    def test_leaving_the_tiny_lane_ends_its_refusals(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        self.commit('fix #1', 'code.py')

        def reported(doc):
            # The controller implemented a tiny row itself; a normal row, review and QA followed.
            doc['orchestrator'] = 'orch'
            doc['items'][0]['agent'] = 'orch'
            doc['items'].append(dict(doc['items'][0], id=3, agent='dev', tiny=False))
            doc['reviews'].append(dict(doc['reviews'][1], row=3))
        head = self.ready_merge(tiny=True, mutate=reported)
        args = ('merge', '--branch', 'dev', '--commit', head)
        before = self.check(*args)
        self.assertNotEqual(before['verdict'], 'allow')
        self.assertIn('ledger leave-tiny 1', ' '.join(before['reasons']))
        self.leave_tiny()
        after = self.check(*args)
        self.assertEqual(after['verdict'], 'allow', after)

    def test_a_ticket_that_left_the_tiny_lane_needs_final_review_and_qa(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        self.commit('fix #1', 'readme.md')

        def no_qa(doc):
            doc['items'].pop()
            del doc['reviews'][1]  # the only review carries the tiny confirmation
        for reviewed in (True, False):
            with self.subTest(reviewed=reviewed):
                head = self.ready_merge(tiny=True, mutate=lambda doc: (
                    no_qa(doc), reviewed or doc['reviews'].clear()))
                args = ('merge', '--branch', 'dev', '--commit', head)
                self.leave_tiny()
                reasons = ' '.join(self.check(*args)['reasons'])
                # A docs-only change needs QA too; its final, independent review still counts.
                self.assertIn(f'Finish QA for #1 at {head}', reasons)
                self.assertEqual('independent final review' in reasons, not reviewed)
                self.assertNotIn('tiny', reasons)

    def test_cancelled_tiny_rows_do_not_count_at_merge(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        self.commit('fix #1', 'code.py')

        def cancelled(doc):
            doc['orchestrator'] = 'orch'
            doc['items'][0]['tiny'] = False
            # The orchestrator owns it, were it counted.
            doc['items'].insert(0, dict(doc['items'][0], id=3, agent='orch', tiny=True, status='cancelled'))
        head = self.ready_merge(tiny=True, mutate=cancelled)
        verdict = self.check('merge', '--branch', 'dev', '--commit', head)
        self.assertEqual(verdict['verdict'], 'allow', verdict)

    def replaced_row(self, first_base):
        """A cancelled tiny row from `first_base`, then a live one from HEAD^."""
        def mutate(doc):
            doc['items'].append(dict(doc['items'][0], id=3, status='cancelled', base_commit=first_base))
        return mutate

    def test_a_later_base_does_not_hide_a_cancelled_rows_code(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        start = git(self.repo, 'rev-parse', 'HEAD')
        self.commit('fix #1', 'other.txt')
        unrelated = git(self.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated')
        self.commit('\n'.join(['x = 1'] * 100), 'code.py')
        self.commit('fix #1 docs', 'readme.md')
        for base, reason in ((start, '100 added code lines'), ('0' * 40, 'cannot run'),
                             (unrelated, 'unrelated')):
            with self.subTest(reason):
                head = self.ready_merge(tiny=True, mutate=self.replaced_row(base))
                verdict = self.check('merge', '--branch', 'dev', '--commit', head)
                self.assertNotEqual(verdict['verdict'], 'allow')
                self.assertIn(reason, ' '.join(verdict['reasons']))
                self.assertNotIn('row 3', ' '.join(verdict['reasons']))

    def test_a_replacement_row_confirms_the_whole_change(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        start = git(self.repo, 'rev-parse', 'HEAD')
        self.commit('fix #1', 'code.py')
        self.commit('fix #1 docs', 'readme.md')

        def reopened(doc):
            self.replaced_row(start)(doc)
            doc['items'][0].update(status='in_progress', worktree=None, branch=None, history=[])
            doc['reviews'].clear()
        head = self.ready_merge(tiny=True, mutate=reopened)
        path = self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        result = subprocess.run([sys.executable, str(SCRIPTS / 'lat.py'), 'ledger', 'review-result', '--row', '1',
                        '--reviewer', 'peer', '--clean', '--tiny-confirm', '--by', 'peer', '--ledger', str(path)],
                       capture_output=True, text=True, cwd=self.repo, env=GIT_ENV, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        reasons = ' '.join(self.check('merge', '--branch', 'dev', '--commit', head)['reasons'])
        self.assertNotIn('tiny-lane', reasons)

    def test_no_settings_anywhere_asks_every_action(self):
        for action, extra in (('merge', ['--branch', 'dev']), ('push', ['--branch', 'dev']),
                              ('deploy-test', []), ('deploy-prod', []), ('install-host', [])):
            with self.subTest(action=action):
                verdict = self.check(action, *extra)
                self.assertEqual(verdict['verdict'], 'ask')
                self.assertIn(f'no layer sets actions.{action}.allow', verdict['reasons'])

    def test_project_false_tightens_global_allow(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.write(self.project_file, '[actions.merge]\nallow = false\nsource = "P-1"\n')
        verdict = self.check('merge', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertIn('actions.merge.allow=false from project (source P-1)', verdict['reasons'])

    def test_project_allow_loosens_when_global_is_silent(self):
        self.write(self.project_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        verdict = self.check('merge', '--branch', 'dev', '--commit', self.ready_merge())
        self.assertEqual(verdict['verdict'], 'allow')
        self.assertEqual(verdict['reasons'], [])

    def test_keys_resolve_one_by_one_and_name_their_layer(self):
        self.write(self.global_file,
                   '[actions.merge]\nallow = false\nbranches = ["dev"]\nsource = "G-1"\n')
        self.write(self.project_file, '[actions.merge]\nallow = true\nsource = "P-2"\n')
        head = self.ready_merge()
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn(f'allow merge dev {head} — basis: ', result.stdout)
        self.assertIn('allow=true from project (source P-2)', result.stdout)
        self.assertIn('branches=["dev"] from global (source G-1)', result.stdout)

    def test_a_preauth_field_left_in_the_session_record_is_ignored(self):
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n')
        for label, preauth in (
                ('this round', {'round': 1, 'settings': {'actions': {'merge': {'allow': True}}}}),
                ('malformed', {'oops': True}),
                ('unknown key', {'round': 1, 'settings': {'actions': {'merge': {'oops': 1}}}})):
            with self.subTest(label):
                self.session(preauth=preauth)
                verdict = self.check('merge', '--branch', 'dev')
                self.assertEqual(verdict['reason_kinds'], ['allow-false', 'condition'])
                self.assertNotIn('controller', self.run_tool('show').stdout)

    def test_show_lists_the_two_layers_with_effective_settings_and_origins(self):
        self.write(self.global_file, 'version = 1\n'
                   '[actions.push]\nallow = true\nbranches = ["dev"]\nsource = "G-2"\n'
                   '[advisor]\nextended = true\nmay_settle = ["small fixes"]\n')
        self.write(self.project_file, '[actions.push]\nallow = false\n')
        result = self.run_tool('show')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        layers = out.split('Effective settings:')[0].splitlines()[1:]
        self.assertEqual([line.split(':')[0].strip() for line in layers], ['project', 'global'])
        self.assertIn('    allow = false  ← project', out)
        self.assertIn('    branches = ["dev"]  ← global (source G-2)', out)
        self.assertIn('  [actions.merge] (not set; asks)', out)
        self.assertIn('    may_settle = ["small fixes"]  ← global', out)
        self.assertNotIn('專案層的 [advisor] 不生效', out)

    def test_project_advisor_section_is_not_in_effect(self):
        self.write(self.global_file, '[advisor]\nmay_settle = ["from global"]\n')
        self.write(self.project_file, '[advisor]\nmay_settle = ["from project"]\n'
                   'must_ask = ["project only"]\n')
        out = self.run_tool('show').stdout
        self.assertIn('    may_settle = ["from global"]  ← global', out)
        self.assertIn('專案層的 [advisor] 不生效', out)
        self.assertNotIn('from project', out)
        self.assertNotIn('project only', out)
        self.assertNotIn('must_ask', out)
        with self.subTest('nothing in the global layer'):
            self.global_file.unlink()
            out = self.run_tool('show').stdout
            self.assertIn('  [advisor] (not set)', out)
            self.assertIn('專案層的 [advisor] 不生效', out)
            self.assertNotIn('from project', out)
        with self.subTest('it is still checked like the rest of the file'):
            self.write(self.project_file, '[advisor]\noops = 1\n')
            verdict = self.check('merge', '--branch', 'dev')
            self.assertEqual(verdict['verdict'], 'ask')
            self.assertIn('unknown key `oops`', ' '.join(verdict['reasons']))


class ErrorTests(PreauthCase):
    def setUp(self):
        super().setUp()
        self.write(self.project_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')

    def assert_asks(self, global_text, reason):
        self.write(self.global_file, global_text)
        verdict = self.check('merge', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertTrue(any(reason in item for item in verdict['reasons']), verdict['reasons'])
        self.assertIn(reason, self.run_tool('show').stdout)

    def test_malformed_file_asks_rather_than_loosening(self):
        self.assert_asks('[actions.merge\nallow = true\n', 'malformed TOML')

    def test_unknown_key_asks(self):
        self.assert_asks('[actions.push]\nalow = true\n', 'unknown key `alow`')

    def test_the_removed_experiment_key_is_an_unknown_key(self):
        for value in ('true', '"yes"'):
            with self.subTest(value=value):
                self.assert_asks(f'experiment = {value}\n', 'unknown key `experiment`')

    def test_wrong_value_type_asks(self):
        self.assert_asks('[actions.push]\nallow = "yes"\n', '`allow` must be true or false')

    def test_an_unattended_section_is_known_and_its_values_checked(self):
        self.write(self.global_file, '[unattended]\nmode = "unattended"\nmax_hours = 8\n'
                                     'ticket_confirmation = false\n')
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', self.ready_merge())['verdict'], 'allow')
        for text, reason in (('[unattended]\nmode = "always"\n', '`mode` must be one of'),
                             ('[unattended]\nmax_hours = 0\n', '`max_hours` must be'),
                             ('[unattended]\nmax_hours = "8"\n', '`max_hours` must be a whole'),
                             ('[unattended]\nquota = false\n', 'unknown key `quota`')):
            with self.subTest(text):
                self.assert_asks(text, reason)

    def test_unknown_action_in_settings_asks(self):
        self.assert_asks('[actions.rebase]\nallow = true\n', 'unknown action [actions.rebase]')

    def test_always_ask_category_in_settings_asks(self):
        self.assert_asks('[actions.spend]\nallow = true\n', 'never pre-authorized')

    def test_unknown_and_always_ask_actions_are_refused(self):
        for action, reason in (('rebase', 'unknown action `rebase`'),
                               ('change-acceptance', 'always ask'),
                               ('spend', 'always ask'), ('delete-user-data', 'always ask'),
                               ('new-ticket', 'always ask')):
            with self.subTest(action=action):
                verdict = self.check(action)
                self.assertEqual(verdict['verdict'], 'fix' if action == 'rebase' else 'ask')
                self.assertIn(reason, verdict['reasons'][0])

    def test_version_must_be_the_integer_one(self):
        for text in ('version = true\n', 'version = 1.0\n', 'version = 2\n'):
            with self.subTest(text=text):
                self.assert_asks(text, 'version must be 1')

    def test_undecodable_file_asks(self):
        self.global_file.parent.mkdir(parents=True)
        self.global_file.write_bytes(b'\xff\n')
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('unreadable', result.stdout)


ANSWER = ('## 答覆（r1，面板，{time}）\n\n- 題目：{id} r1\n- 答覆：A. 可以\n'
          '- 來源：面板，/x/panel-journal.jsonl 第 3 行，time {time}\n')


class WriteCase(PreauthCase):
    def setUp(self):
        super().setUp()
        self.session()
        self.decisions = self.repo / '.lat' / 'decisions'

    def decision(self, identifier, grants=(), *, status='answered', answer=True):
        text = f'# Q\n- version: r1\n- status: {status}\n- session: {SESSION}\n- confirm-option: A 可以\n'
        text += '\n## 問題與選項\n'
        text += '- grant: global push allow=true branches=dev\n'  # outside the approved scope
        if answer:
            text += '\n' + ANSWER.format(time='2026-10-25T00:30:34+08:00', id=identifier)
        text += '\n## 核准範圍（主控判斷）\n使用者同意。\n' + ''.join(f'{g}\n' for g in grants)
        self.write(self.decisions / f'{identifier}.md', text)

    def approval(self, identifier, commit, *check, branch=None, **kwargs):
        """A record answered yes on a question `ask --action` made: it carries what the check held."""
        self.decision(identifier)
        action = check[0]
        reasons = self.check(*check, **kwargs)['reasons']
        path = self.decisions / f'{identifier}.md'
        line = ' '.join(filter(None, (action, branch, commit)))
        path.write_text(path.read_text().replace('- status:', (
            f'- action: {line}\n- confirm-option: A 可以\n- action-reasons: {json.dumps(reasons, ensure_ascii=False)}\n'
            '- offer-revision: r1\n- status:'), 1))

    def grant(self, *args):
        return self.run_tool('grant', *args)

    def records(self):
        path = self.repo / '.lat' / 'v2/preauth-records' / f'{SESSION}-r1.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


class GrantTests(WriteCase):
    def test_refusals_leave_every_file_unchanged(self):
        self.write(self.project_file, '# mine\n[actions.push]\nallow = false\n')
        before = self.project_file.read_bytes()
        args = ('--layer', 'project', '--action', 'push', '--allow', 'true',
                '--branches', 'dev', '--source', 'D-1')
        line = '- grant: project push allow=true branches=dev'
        for label, kwargs, reason in (
                ('no human answer', dict(grants=[line], status='pending', answer=False),
                 'status is pending'),
                ('answered without a source line', dict(grants=[line], answer=False),
                 'no answer section'),
                ('no grant line', dict(), 'has no `- grant:` line'),
                ('grant line differs', dict(grants=['- grant: project push allow=true '
                                                    'branches=main']),
                 'no `- grant:` line matches'),
                ('grant names another layer', dict(grants=['- grant: global push allow=true '
                                                           'branches=dev']),
                 'no `- grant:` line matches')):
            with self.subTest(label):
                self.decision('D-1', **kwargs)
                result = self.grant(*args)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn('refused, nothing changed', result.stderr)
                self.assertIn(reason, result.stderr)
                self.assertEqual(self.project_file.read_bytes(), before)
                self.assertEqual(self.records(), [])
        with self.subTest('missing record'):
            self.assertIn('not found', self.grant('--layer', 'project', '--action', 'push',
                                                  '--allow', 'true', '--source', 'D-9').stderr)

    def test_project_grant_writes_the_rule_with_its_source(self):
        self.decision('D-2', ['- grant: project push allow=true branches=dev'])
        result = self.grant('--layer', 'project', '--action', 'push', '--allow', 'true',
                            '--branches', 'dev', '--source', 'D-2')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.project_file.read_text(),
                         '[actions.push]\nallow = true\nbranches = ["dev"]\nsource = "D-2"\n')
        self.assertIn('    allow = true  ← project (source D-2)', self.run_tool('show').stdout)
        self.assertEqual([(r['kind'], r['grant'], r['source']) for r in self.records()],
                         [('grant', 'project push allow=true branches=dev', 'D-2')])

    def test_global_grant_keeps_hand_written_comments_and_sections(self):
        original = ('# my settings, keep me\nversion = 1\n\n'
                    '[actions.merge]  # merges\nallow = true # yes\n'
                    'branches = [\n  "dev",  # only dev\n]\nsource = "OLD"\n\n'
                    '# about pushes\n[actions.push]\nallow = false\n\n'
                    '[advisor]\nextended = true\nmust_ask = ["money"]  # never\n')
        self.write(self.global_file, original)
        self.decision('D-3', ['- grant: global merge branches=dev,release'])
        result = self.grant('--layer', 'global', '--action', 'merge', '--branches', 'dev',
                            'release', '--source', 'D-3')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.global_file.read_text(), original.replace(
            'branches = [\n  "dev",  # only dev\n]\nsource = "OLD"\n',
            '# only dev\nbranches = ["dev", "release"]\nsource = "D-3"\n'))
        self.decision('D-4', ['- grant: global deploy-prod allow=false'])
        self.assertEqual(self.grant('--layer', 'global', '--action', 'deploy-prod', '--allow',
                                    'false', '--source', 'D-4').returncode, 0)
        text = self.global_file.read_text()
        self.assertTrue(text.startswith(original.replace(
            'branches = [\n  "dev",  # only dev\n]\nsource = "OLD"\n',
            '# only dev\nbranches = ["dev", "release"]\nsource = "D-3"\n')))
        self.assertTrue(text.endswith('\n[actions.deploy-prod]\nallow = false\nsource = "D-4"\n'))

class HoldTests(WriteCase):
    """Commits the user chose to merge but not push stay held until a human-answered decision
    releases them: push and deploy-prod checks ask, the global pre-push hook refuses."""

    def setUp(self):
        super().setUp()
        self.remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(self.remote))
        git(self.repo, 'remote', 'add', 'origin', str(self.remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.write(self.global_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n'
                                     '[actions.deploy-prod]\nallow = true\n')
        self.held = self.commit('feat(lat): not to push (#313)')
        self.decision('HOLD-1')  # the answer "merge, but do not push"
        self.holds_file = self.repo / '.lat' / 'preauth-holds.json'

    def hold(self, *args, **kwargs):
        return self.run_tool('hold', *args, **kwargs)

    def add(self, *commits, decision='HOLD-1', **kwargs):
        result = self.hold('add', '--commit', *(commits or [self.held]), '--decision', decision,
                           '--by', 'orch', **kwargs)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def release(self, decision):
        return self.hold('release', '--commit', self.held, '--decision', decision,
                         '--by', 'orch')

    def listed(self):
        result = self.hold('list', '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_add_list_and_release_keep_who_when_and_why(self):
        self.add(self.held[:8])
        [entry] = self.listed()
        self.assertEqual((entry['commit'], entry['decision'], entry['by'], entry['released']),
                         (self.held, 'HOLD-1', 'orch', None))
        self.assertTrue(entry['at'])
        self.assertIn(f'{self.held[:12]} held (decision HOLD-1, by orch',
                      self.hold('list').stdout)
        with self.subTest('an unknown commit and a second hold of the same commit are refused'):
            for commit in ('nope', self.held):
                result = self.hold('add', '--commit', commit, '--decision', 'HOLD-1', '--by', 'x')
                self.assertEqual(result.returncode, 1)
            self.assertEqual(len(self.listed()), 1)
        before = self.holds_file.read_bytes()
        self.decision('PUSH-1')
        for command in ('add', 'release'):
            with self.subTest(f'{command} without a name is refused unchanged'):
                result = self.hold(command, '--commit', self.held, '--decision', 'PUSH-1',
                                   '--by', ' ')
                self.assertEqual(result.returncode, 1)
                self.assertIn('--by needs', result.stderr)
                self.assertEqual(self.holds_file.read_bytes(), before)
        result = self.release('PUSH-1')
        self.assertEqual(result.returncode, 0, result.stderr)
        released = self.listed()[0]['released']
        self.assertEqual((released['decision'], released['by']), ('PUSH-1', 'orch'))
        self.assertTrue(released['at'])
        self.assertIn('released (decision PUSH-1', self.hold('list').stdout)

    def test_release_needs_another_human_answered_decision(self):
        self.add()
        self.decision('PUSH-2', status='pending', answer=False)
        for decision, reason in (('PUSH-2', 'PUSH-2 status is pending'),
                                 ('PUSH-9', 'not found'),
                                 ('HOLD-1', 'the decision that placed the hold')):
            with self.subTest(decision):
                result = self.release(decision)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertIsNone(self.listed()[0]['released'])
        self.decision('PUSH-1')
        self.assertEqual(self.release('PUSH-1').returncode, 0)

    def test_do_push_hook_compares_actual_ref_and_commit(self):
        git(self.repo, 'update-ref', 'refs/remotes/origin/dev', self.held)
        flags = ('do', '--action', 'push', '--branch', 'dev', '--commit', 'dev', '--')
        for branch, commit, expected in (('dev', self.held, 0), ('main', self.held, 1),
                                         ('dev', git(self.repo, 'rev-parse', 'HEAD^'), 1)):
            refs = f'refs/heads/dev {commit} refs/heads/{branch} {"0"*40}\n'
            wrapper = ('import subprocess, sys; sys.exit(subprocess.run('
                       f'sys.argv[1:], input={refs!r}, text=True).returncode)')
            result = self.run_tool(*flags, sys.executable, '-c', wrapper, sys.executable,
                                   '-c', DRIVER, str(SCRIPTS), 'preauth', 'pre-push', 'origin')
            self.assertEqual(result.returncode, expected, result.stderr)
            self.assertEqual(self.records()[-1]['commit'], self.held)
            self.assertEqual(self.records()[-1]['result'], 'failed' if expected else 'succeeded')

    def test_do_push_sends_only_the_tags_its_command_names(self):
        # `git push origin --tags` published dev tags nobody approved.
        git(self.repo, 'update-ref', 'refs/remotes/origin/dev', self.held)
        refs = (f'refs/heads/dev {self.held} refs/heads/dev {"0"*40}\n'
                f'refs/tags/v1 {self.held} refs/tags/v1 {"0"*40}\n'
                f'refs/tags/dev30 {self.held} refs/tags/dev30 {"0"*40}\n')
        wrapper = ('import subprocess, sys; sys.exit(subprocess.run('
                   f'sys.argv[1:sys.argv.index("--end")], input={refs!r}, text=True).returncode)')
        hook = (sys.executable, '-c', DRIVER, str(SCRIPTS), 'preauth', 'pre-push', 'origin')
        flags = ('do', '--action', 'push', '--branch', 'dev', '--commit', 'dev', '--', sys.executable, '-c', wrapper)
        result = self.run_tool(*flags, *hook, '--end', 'git', 'push', 'origin', 'dev', '--tags')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('tag `v1` is not named', result.stderr)
        self.assertIn('git push origin <branch> dev30', result.stderr)
        result = self.run_tool(*flags, *hook, '--end', 'git', 'push', 'origin', 'dev', 'v1')
        self.assertIn('tag `dev30` is not named', result.stderr)
        self.assertNotIn('tag `v1`', result.stderr)
        result = self.run_tool(*flags, *hook, '--end', 'git', 'push', 'origin', 'dev', 'v1', 'refs/tags/dev30')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.run_tool('pre-push', 'origin', stdin=refs.split('\n', 1)[1]).returncode, 1)

    def test_held_push_and_deploy_and_active_hook(self):
        self.add()
        for action, flags in [('push', ['--branch', 'dev']), ('deploy-prod', [])]:
            verdict = self.check(action, *flags)
            self.assertIn('HOLD-1', ' '.join(verdict['reasons']))
        refs = f'refs/heads/dev {self.held} refs/heads/dev {"0"*40}\n'
        result = self.run_tool('pre-push', 'origin', stdin=refs)
        self.assertEqual(result.returncode, 1)
        self.assertIn('HOLD-1', result.stderr)
        self.assertIn('not started by', result.stderr)
        self.session(status='inactive')
        self.assertEqual(self.run_tool('pre-push', 'origin', stdin=refs).returncode, 1)
        self.decision('RELEASE')
        self.assertEqual(self.release('RELEASE').returncode, 0)
        self.assertEqual(self.run_tool('pre-push', 'origin', stdin=refs).returncode, 0)


class DoTests(WriteCase):
    def test_manual_install_is_not_an_approval_override(self):
        self.decision('D1')
        result = self.run_tool('do', '--action', 'install-host', '--question', 'D1',
                               '--commit', 'HEAD', '--', sys.executable, '-c', 'open("ran","w").close()')
        self.assertEqual(result.returncode, 1)
        self.assertIn('install-host requires', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())

    def test_notices_options_are_refused(self):
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        result = self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', '1234567',
                               '--to', 'other', '--', sys.executable, '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode, 1)
        self.assertIn('merge sends no notices', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())

    def test_auto_manual_denied_failure_and_correction(self):
        # A ready merge leaves only the user's reasons (no layer allows it) under the answer.
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', self.ready_merge())
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        for question in ((), ('--question', 'D1')):
            self.decision('D1', status='pending')
            result = self.run_tool(*flags, *question, *run)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertFalse((self.repo / 'ran').exists())
            self.assertEqual(self.records(), [])
        self.approval('D1', flags[-1], 'merge', '--branch', 'dev', '--commit', flags[-1], branch='dev')
        result = self.run_tool(*flags, '--question', 'D1', *run)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        flags = (*flags[:-1], self.ready_merge())
        result = self.run_tool(*flags, '--', sys.executable, '-c', 'raise SystemExit(7)')
        self.assertEqual(result.returncode, 7, result.stderr)
        manual, auto = self.records()
        self.assertEqual((manual['kind'], manual['question'], manual['result']), ('manual', 'D1', 'succeeded'))
        self.assertEqual((auto['kind'], auto['result']), ('auto', 'failed'))
        self.assertIn('allow merge', auto['basis'])
        result = self.run_tool('do', '--kind', 'correction', '--commit', manual['commit'][:7],
                               '--note', 'clarified')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.session(status='inactive')
        report = self.run_tool('report')
        for field in ('依預先授權自動執行', '人工核准（合併、推送、部署）', '免確認開工', '設定寫入',
                      '已更正：clarified', '人工核准，待決 D1', '依據：allow merge'):
            self.assertIn(field, report.stdout)

    def test_merge_runs_only_on_the_target_branch(self):
        # #938: a merge must not land on whatever branch another controller switched to.
        self.write(self.project_file, '[actions.merge]\nallow=true\nbranches=["dev"]\n')
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', self.ready_merge())
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        git(self.repo, 'switch', '-q', '-c', 'fix/other')
        for where in (None, 'detached'):
            if where:
                git(self.repo, 'switch', '-q', '--detach', 'dev')
            result = self.run_tool(*flags, *run)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn('merge targets `dev`', result.stderr)
            self.assertIn('detached HEAD' if where else 'on branch `fix/other`', result.stderr)
            self.assertFalse((self.repo / 'ran').exists())
            self.assertEqual(self.records(), [])
        git(self.repo, 'switch', '-q', 'dev')
        result = self.run_tool(*flags, *run)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())
        self.assertEqual(self.records()[-1]['result'], 'succeeded')
        # From a worktree on another branch, --workspace names both the checked folder and
        # where the merge runs.
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'fix/linked', str(linked))
        where = self.root / 'where'
        result = self.run_tool(*flags, '--workspace', str(self.repo), '--', sys.executable, '-c',
                               f'import os; open({str(where)!r}, "w").write(os.getcwd())',
                               cwd=linked)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(Path(where.read_text()).resolve(), self.repo.resolve())

    def test_linked_controller_uses_shared_human_answer(self):
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(linked))
        self.decision('D1', status='pending')
        self.write(self.sessions / f'claude-{SESSION}.json', json.dumps(dict(
            version=2, agent='orch', client='claude', session_id=SESSION, round=1,
            workspace=str(linked), status='active')))
        self.write(linked / '.lat/decisions/D1.md', '- status: answered\n## 答覆\n- 來源：local\n')
        # push: its reasons here (unset, a commit with no ticket) all need the user.
        flags = ('do', '--action', 'push', '--branch', 'dev', '--commit', 'HEAD',
                 '--question', 'D1', '--', sys.executable, '-c', 'pass')
        denied = self.run_tool(*flags, cwd=linked)
        self.assertEqual(denied.returncode, 1, denied.stderr)
        self.assertEqual(self.records(), [])
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.approval('D1', head, 'push', '--branch', 'dev', '--commit', head, branch='dev', cwd=linked)
        result = self.run_tool(*flags, cwd=linked)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_appearance_intake_and_old_commands(self):
        flags = ('do', '--kind', 'appearance-intake', '--source', 'chat', '--issue', '#313')
        self.assertEqual(self.run_tool(*flags).returncode, 1)
        self.write(self.project_file, '[actions.appearance]\nallow=true\n')
        self.assertEqual(self.run_tool(*flags).returncode, 0)
        self.assertIn('#313', self.run_tool('report').stdout)
        for name in ('notice', 'record', 'now'):
            self.assertEqual(self.run_tool(name).returncode, 2)

class TimeWindowTests(PreauthCase):
    """`check` runs through a shim that freezes the tool's clock; the real clock is never read."""
    WINDOW = 'hours = "01:00-08:00"\ntimezone = "Asia/Taipei"\n'
    ALLOW = '[actions.merge]\nallow = true\nbranches = ["dev"]\n'

    def merge_at(self, moment, *extra):
        return self.check('merge', '--branch', 'dev', '--commit', self.ready_merge(), *extra, moment=moment)

    def verdicts(self, cases):
        for moment, verdict in cases:
            with self.subTest(moment):
                self.assertEqual(self.merge_at(moment)['verdict'], verdict)

    def test_only_inside_the_window_allows_with_the_end_excluded(self):
        self.write(self.project_file, self.ALLOW + self.WINDOW)
        self.verdicts((('2026-10-30T00:59:59+08:00', 'ask'), ('2026-10-30T01:00:00+08:00', 'allow'),
                       ('2026-10-30T07:59:59+08:00', 'allow'), ('2026-10-30T08:00:00+08:00', 'ask')))

    def test_a_window_across_midnight_is_one_span_over_two_days(self):
        self.write(self.project_file, self.ALLOW
                   + 'hours = "22:00-06:00"\ntimezone = "Asia/Taipei"\n')
        self.verdicts((('2026-10-30T21:59:00+08:00', 'ask'), ('2026-10-30T22:00:00+08:00', 'allow'),
                       ('2026-10-30T23:59:00+08:00', 'allow'), ('2026-10-31T00:00:00+08:00', 'allow'),
                       ('2026-10-31T05:59:00+08:00', 'allow'), ('2026-10-31T06:00:00+08:00', 'ask')))

    def test_the_window_reads_the_configured_zone_not_the_clock_zone(self):
        self.write(self.project_file, self.ALLOW + self.WINDOW)
        self.verdicts((('2026-10-29T19:00:00+00:00', 'allow'), ('2026-10-30T03:00:00+00:00', 'ask')))

    def test_outside_is_a_condition_that_names_the_window_inside_goes_in_the_basis(self):
        self.write(self.project_file, self.ALLOW + self.WINDOW + 'source = "P-1"\n')
        window = ('actions.merge.hours 01:00-08:00 from project (source P-1), '
                  'timezone Asia/Taipei from project (source P-1)')
        verdict = self.merge_at('2026-10-30T09:30:00+08:00')
        self.assertEqual(verdict['reason_kinds'], ['condition'])
        self.assertEqual(verdict['reasons'], [f'now 09:30 is outside {window}'])
        verdict = self.merge_at('2026-10-30T03:00:00+08:00')
        self.assertIn(f'now 03:00 is inside {window}', verdict['basis'])

    def test_show_names_the_window(self):
        self.write(self.project_file, self.ALLOW + self.WINDOW)
        output = self.run_tool('show').stdout
        self.assertIn('hours = "01:00-08:00"  ← project', output)
        self.assertIn('timezone = "Asia/Taipei"  ← project', output)

    def test_a_bad_window_is_a_setting_error_even_at_a_time_it_would_cover(self):
        for settings, reason in (
                ('hours = "01:00-08:00"\n', 'no layer sets `timezone`'),
                ('timezone = "Asia/Taipei"\n', 'no layer sets `hours`'),
                ('hours = "01:00-08:00"\ntimezone = "Mars/Base"\n', '`timezone` must be'),
                ('hours = "01:00-08:00"\ntimezone = ""\n', '`timezone` must be'),
                ('hours = "01:00-08:00"\ntimezone = "localtime"\n', '`timezone` must be'),
                ('hours = "1:00-8:00"\ntimezone = "Asia/Taipei"\n', '`hours` must be'),
                ('hours = "01:00-24:00"\ntimezone = "Asia/Taipei"\n', '`hours` must be'),
                ('hours = "03:00-03:00"\ntimezone = "Asia/Taipei"\n', '`hours` must be'),
                ('hours = 1\ntimezone = "Asia/Taipei"\n', '`hours` must be a string')):
            with self.subTest(settings):
                self.write(self.project_file, self.ALLOW + settings)
                verdict = self.merge_at('2026-10-30T03:00:00+08:00')
                self.assertEqual(verdict['verdict'], 'ask')
                self.assertEqual(set(verdict['reason_kinds']), {'error'})
                self.assertTrue(any(reason in item for item in verdict['reasons']),
                                verdict['reasons'])


class DeployCase(WriteCase):
    """A project whose full suite passed, with a `do` that runs from the copied scripts."""

    def setUp(self):
        super().setUp()
        self.scripts = self.root / 'skills/lat/scripts'
        for name in ('lat.py', '_lat_common.py', 'lat_session.py', 'lat_preauth.py', 'lat_spend.py', 'lat_preauth_always.py',
                     'lat_watch.py', 'lat_ledger.py', 'lat_scope.py', 'lat_duty.py', '_journal.py'):
            if (SCRIPTS / name).exists():
                self.write(self.scripts / name, (SCRIPTS / name).read_text())
        self.write(self.root / 'skills/three-tier-testing/scripts/suite-gate.py',
                   'import json, subprocess\n'
                   'def load_registry(top): return json.loads((top/".suite-gate.json").read_text())\n'
                   'def lacking_full_suites(top, version, registry):\n'
                   '    assert registry["full_suites"] == [{"cwd":".","command":"test"}]\n'
                   '    assert version == subprocess.check_output(["git","rev-parse","HEAD"], cwd=top, text=True).strip()\n'
                   '    return []\n')
        self.write(self.repo / '.suite-gate.json', '{"full_suites":[{"cwd":".","command":"test"}]}')
        self.write(self.project_file, 'integration_branch="dev"\n[actions.deploy-test]\n'
                   'allow=true\ntarget="stage"\n')
        self.write(self.bin / 'hcom', '#!/bin/sh\n[ "$*" = "list --json" ] || exit 99\n'
                   f"echo '{json.dumps([OWN])}'\n")


class AutomaticDeploy(DeployCase):
    def test_manual_partial_deploy_across_projects(self):
        target = self.root / 'other'
        git(self.root, 'clone', '-q', str(self.repo), str(target))
        self.write(target / '.lat/preauth.toml', '[actions.deploy-test]\ntarget="staging"\n')
        # Its full suite passed (fake gate), so no agent-fixable reason remains under the answer.
        self.write(target / '.suite-gate.json', '{"full_suites":[{"cwd":".","command":"test"}]}')
        commit = git(target, 'rev-parse', 'HEAD')
        self.approval('D1', commit, 'deploy-test', '--commit', commit, '--workspace', str(target))
        result = self.run_tool('do', '--action', 'deploy-test', '--partial', '--workspace', str(target),
                               '--controller-workspace', str(self.repo), '--question', 'D1',
                               '--commit', commit[:9], '--', sys.executable, '-c', 'pass', cwd=target)
        self.assertEqual(result.returncode, 0, result.stderr)
        history = json.loads((target / '.lat/deploy-history.jsonl').read_text())
        self.assertTrue(history['partial'])
        self.assertEqual((history['target'], history['commit'], history['approval'], history['question']),
                         ('staging', commit, 'manual', 'D1'))
        self.assertEqual(self.records()[0]['action_repo'], str(target))
        self.assertFalse((self.repo / '.lat/deploy-history.jsonl').exists())

    def test_advisors_redeploy_production_only_to_a_commit_already_deployed_there(self):
        self.write(self.project_file, 'integration_branch="dev"\n[actions.deploy-prod]\nallow=false\n')
        commit = git(self.repo, 'rev-parse', 'HEAD')
        self.approval('D1', commit, 'deploy-prod', '--commit', commit)
        path = self.decisions / 'D1.md'
        path.write_text(path.read_text().replace('- status: answered', '- status: advisor-resolved\n- choice: A 可以'))
        flags = ('do', '--action', 'deploy-prod', '--commit', commit, '--question', 'D1', '--',
                 sys.executable, '-c', 'open("ran", "w").close()')
        history = self.repo / '.lat/deploy-history.jsonl'
        other = dict(action='deploy-prod', target=None, commit=commit)
        for text in ('', json.dumps(dict(other, result='failed')), json.dumps(dict(other, action='deploy-test',
                                                                                    result='succeeded')),
                     json.dumps(dict(other, target='another-site', result='succeeded'))):
            with self.subTest(history=text):
                self.write(history, text + '\n' if text else '')
                result = self.run_tool(*flags)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn('first production deploy', result.stderr)
                self.assertFalse((self.repo / 'ran').exists())
        self.write(history, json.dumps(dict(other, result='succeeded')) + '\n')
        result = self.run_tool(*flags)
        self.assertEqual(result.returncode, 0, result.stderr)
        last = json.loads(history.read_text().splitlines()[-1])
        self.assertEqual((last['approval'], last['question']), ('advisor', 'D1'))

    def test_advisors_roll_production_back_to_an_older_deployed_commit(self):
        self.write(self.project_file, 'integration_branch="dev"\n[actions.deploy-prod]\nallow=false\n')
        old = git(self.repo, 'rev-parse', 'HEAD')
        self.commit('newer')
        git(self.repo, 'checkout', '-q', old)
        history = self.repo / '.lat/deploy-history.jsonl'
        self.write(history, json.dumps(dict(action='deploy-prod', target=None, commit=old, result='succeeded')) + '\n')
        self.approval('D1', old, 'deploy-prod', '--commit', old)
        path = self.decisions / 'D1.md'
        path.write_text(path.read_text().replace('- status: answered', '- status: advisor-resolved\n- choice: A 可以'))
        result = self.run_tool('do', '--action', 'deploy-prod', '--commit', old, '--question', 'D1', '--',
                               sys.executable, '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())

    def test_each_requested_deploy_commit_has_its_own_count(self):
        commits = [self.commit(f'c{n}', f'c{n}.txt') for n in range(4)]
        self.commit('tip', 'tip.txt')
        for commit in commits:
            with self.subTest(commit):
                verdict = self.check('deploy-test', '--commit', commit)
                self.assertEqual(verdict['verdict'], 'fix', verdict)
        for _ in range(3):
            self.check('deploy-test', '--commit', commits[0][:9])  # an alias of the same commit
        self.assertEqual(self.check('deploy-test', '--commit', commits[0])['verdict'], 'escalate')
        for n in range(4):  # unknown references are each their own request, not HEAD
            self.assertEqual(self.check('deploy-test', '--commit', f'badref{n}')['verdict'], 'fix')

    def test_git_230_main_and_linked_paths(self):
        import shlex
        import shutil
        shim = self.bin / 'git'
        shim.write_text(f"""#!/bin/sh
for arg; do
  shift
  if [ "$arg" = --path-format=absolute ]; then echo "$arg"; else set -- "$@" "$arg"; fi
done
exec {shlex.quote(shutil.which('git'))} "$@"
""")
        shim.chmod(0o755)
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(linked))
        self.assertEqual(self.check('deploy-test')['verdict'], 'allow')
        self.assertIn('not the main checkout', ' '.join(self.check('deploy-test', cwd=linked)['reasons']))
        self.assertIn('target = "stage"', self.run_tool('show', cwd=linked).stdout)
        gate = SCRIPTS.parents[1] / 'three-tier-testing/scripts/suite-gate.py'
        env = dict(HOME=str(self.root), PATH=f'{self.bin}:{os.environ["PATH"]}',
                   SUITE_GATE_STATE_DIR=str(self.gate_state), GIT_CONFIG_NOSYSTEM='1')
        for checkout in (self.repo, linked):
            self.write(checkout / '.suite-gate.json', json.dumps({'full_suites': [{'command': 'test'}]}))
            output = subprocess.check_output([sys.executable, gate, 'cleanup-done', '--command', 'test'],
                                             cwd=checkout, env=env, text=True)
            self.assertIn(f'in {self.repo}/', output)

    def test_no_recipients_and_failed_result(self):
        result = self.run_tool('do', '--action', 'deploy-test', '--commit', 'HEAD', '--partial',
                               '--', sys.executable, '-c', 'raise SystemExit(8)')
        self.assertEqual(result.returncode, 8, result.stderr)
        entry, = self.records()
        self.assertEqual((entry['kind'], entry['notice_before'], entry['notice_after']),
                         ('auto', 'none-1', 'none-2'))
        self.assertIn('+00:00', entry['started'])
        history = json.loads((self.repo / '.lat/deploy-history.jsonl').read_text())
        self.assertEqual((history['result'], history['partial'], history['approval']),
                         ('failed', True, 'preauth'))
        self.assertIn('無人可通知', self.run_tool('report').stdout)

    def test_missing_recipient_refuses_before_running(self):
        result = self.run_tool('do', '--action', 'deploy-test', '--commit', 'HEAD',
                               '--to', 'gone', '--', sys.executable, '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('not live on HCOM', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())
        self.assertEqual(self.records(), [])

    def test_notice_delivery_and_last_minute_revocation(self):
        self.write(self.bin / 'hcom', f'#!{sys.executable}\nOWN = {json.dumps(OWN)!r}\n' + r"""
import datetime, json, sys
from pathlib import Path
args = sys.argv[1:]
events = Path("events")
if args == ["list", "--json"]:
    print('[' + OWN + ',{"name":"other","tool":"codex","session_id":"peer","status":"listening"}]')
elif args[:-1] == ["send", "@other", "--intent", "inform", "--name", "orch", "--"]:
    settings = Path(".lat/preauth.toml")
    if Path("revoke").exists():
        settings.write_text(settings.read_text().replace("allow=true", "allow=false"))
    event = dict(type="message", id=1 if not events.exists() else 2,
                 ts=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                 data={"from":"orch", "scope":"mentions", "mentions":["other"],
                       "delivered_to":["other"], "text":args[-1]})
    events.write_text(json.dumps(event))
elif (args[:7] == ["events", "--type", "message", "--from", "orch", "--full", "--after"]
      and len(args) == 10 and args[8:] == ["--last", "200"]):
    assert datetime.datetime.fromisoformat(args[7]).tzinfo
    print(events.read_text())
else:
    sys.exit(99)
""")
        self.write(self.sessions / 'codex-peer.json', json.dumps(dict(
            version=2, agent='other', client='codex', session_id='peer', workspace=str(self.repo), status='active')))
        flags = ('do', '--action', 'deploy-test', '--commit', 'HEAD',
                 '--', sys.executable, '-c', 'open("actions", "a").write("run")')
        result = self.run_tool(*flags)
        self.assertEqual(result.returncode, 0, result.stderr)
        auto, = self.records()
        self.assertEqual((auto['notice_before'], auto['notice_after']), (1, 2))
        (self.repo / 'revoke').touch()
        result = self.run_tool(*flags)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual((self.repo / 'actions').read_text(), 'run')
        self.assertEqual(self.records(), [auto])

    # Records the send, then lists it as the event hcom logs: the sender by its base name.
    NAMED_HCOM = r"""
import datetime, json, sys
from pathlib import Path
args, root = sys.argv[1:], Path(__file__).parent
people = json.loads((root / "people.json").read_text())
log = root / "sent.jsonl"
if args == ["list", "--json"]:
    print(json.dumps(people))
elif args[0] == "send":
    end = args.index("--intent")
    to, (_, intent, flag, sender, dashes, text) = [a[1:] for a in args[1:end]], args[end:]
    assert (intent, flag, dashes) == ("inform", "--name", "--")
    base = {p["name"]: p.get("base_name") or p["name"] for p in people}
    count = len(log.read_text().splitlines()) if log.exists() else 0
    with log.open("a") as stream:
        print(json.dumps(dict(type="message", id=count + 1, ts=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                              data={"from": base[sender], "scope": "mentions", "mentions": to, "delivered_to": to,
                                    "text": text})), file=stream)
elif args[0] == "events":
    wanted = args[args.index("--from") + 1]
    for line in log.read_text().splitlines():
        if json.loads(line)["data"]["from"] == wanted:
            print(line)
else:
    sys.exit(99)
"""

    def test_notices_use_current_names_and_skip_whoever_took_an_old_one(self):
        self.write(self.bin / 'hcom', f'#!{sys.executable}\n' + self.NAMED_HCOM)
        own_record = self.sessions / f'claude-{SESSION}.json'
        first = json.loads(own_record.read_text())

        def entry(client, sid, name, **extra):
            own = (dict(tool='antigravity', transcript_path=f'/x/brain/{sid}/log.jsonl') if client == 'agy'
                   else dict(tool=client, session_id=sid))
            return dict(own, name=name, status='listening', **extra)

        def deploy(*people, to=()):
            self.write(self.bin / 'people.json', json.dumps(people))
            (self.bin / 'sent.jsonl').unlink(missing_ok=True)
            result = self.run_tool('do', '--action', 'deploy-test', '--commit', 'HEAD', '--partial',
                                   *(('--to', *to) if to else ()), '--', sys.executable, '-c', 'pass')
            log = self.bin / 'sent.jsonl'
            data = [json.loads(line)['data'] for line in log.read_text().splitlines()] if log.exists() else []
            return result, {(m['from'], *m['mentions']) for m in data}

        for client in ('codex', 'claude', 'agy'):
            with self.subTest(client):
                for old in self.sessions.glob('*.json'):
                    old.unlink()
                self.write(self.sessions / f'{client}-{SESSION}.json', json.dumps(dict(first, client=client)))
                self.write(self.sessions / f'{client}-peer.json', json.dumps(dict(
                    version=2, agent='other', client=client, session_id='peer', workspace=str(self.repo),
                    status='active')))
                own = entry(client, SESSION, 'team-renamed', base_name='renamed')
                takers = entry(client, 'x1', 'orch'), entry(client, 'x2', 'other')
                peer = entry(client, 'peer', 'moved')
                result, sent = deploy(own, *takers, peer)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(sent, {('renamed', 'moved')})
                last = self.records()[-1]
                self.assertEqual((last['notice_before'], last['notice_after']), (1, 2))
                # Named on purpose, by the recorded or the current name.
                for name in ('other', 'moved'):
                    self.assertEqual(deploy(own, *takers, peer, to=[name])[1], {('renamed', 'moved')})
                # The peer is gone or stopped; only the agent that took its name is there.
                for people in (takers, (*takers, dict(peer, status='inactive'))):
                    result, sent = deploy(own, *people)
                    self.assertEqual((result.returncode, sent), (0, set()), result.stderr)
                    self.assertIn('recorded but not live: other', result.stderr)
                    self.assertTrue(self.records()[-1]['notice_before'].startswith('none-'))
                    result, sent = deploy(own, *people, to=['other'])
                    self.assertEqual((result.returncode, sent), (1, set()))
                    self.assertIn('not live on HCOM: other', result.stderr)
                # Its own session is not listed: nothing goes out under the old name.
                result, sent = deploy(*takers, peer)
                self.assertEqual((result.returncode, sent), (1, set()))
                self.assertIn(f'{client} session', result.stderr)

    def test_after_notice_failure_keeps_failed_deploy_history_and_report(self):
        result = self.run_tool('do', '--action', 'deploy-test', '--commit', 'HEAD',
                               '--', sys.executable, '-c',
                               'import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('
                               '"#!/bin/sh\\nexit 1\\n"); raise SystemExit(9)', str(self.bin / "hcom"))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('after-notice', result.stderr)
        history = json.loads((self.repo / '.lat/deploy-history.jsonl').read_text())
        self.assertEqual(history['result'], 'failed')
        self.assertEqual(self.records()[0]['result'], 'failed')
        self.assertIn('通知失敗', self.run_tool('report').stdout)


class WorktreeDeploy(DeployCase):
    """deploy-test from a named worktree while the main checkout stays on the production commit (#1056)."""

    def setUp(self):
        super().setUp()
        git(self.repo, 'add', '.suite-gate.json')  # the deployed commit carries its registry
        git(self.repo, 'commit', '-q', '-m', 'ahead')
        self.tip = git(self.repo, 'rev-parse', 'dev')
        git(self.repo, 'checkout', '-q', '--detach', 'dev^')
        self.site = self.repo / '.worktrees/review-site'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(self.site), 'dev')
        self.write(self.repo / '.git/info/exclude', '.worktrees\n.lat\n')
        self.name('.worktrees/review-site')

    def name(self, path, action='deploy-test'):
        self.write(self.project_file, 'integration_branch="dev"\n[actions.deploy-test]\nallow=true\n'
                   f'target="stage"\n' + (f'[actions.{action}]\n' if action != 'deploy-test' else '')
                   + f'worktree={json.dumps(path)}\n')

    def deploy(self, *extra):
        return self.run_tool('do', '--action', 'deploy-test', '--commit', 'HEAD', '--partial', *extra,
                             '--', sys.executable, '-c',
                             f'import os; open({str(self.root / "ran")!r},"w").write(os.getcwd())')

    def test_the_named_worktree_is_checked_and_deployed_from(self):
        (self.repo / 'a.txt').write_text('production edit\n')  # the main folder does not matter
        for where in (self.repo, self.site):
            verdict = self.check('deploy-test', cwd=where)
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / 'ran').read_text(), str(self.site))
        history = json.loads((self.repo / '.lat/deploy-history.jsonl').read_text())
        self.assertEqual((history['commit'], history['worktree']), (self.tip, str(self.site)))

    def refused(self, words):
        verdict = self.check('deploy-test')
        self.assertNotEqual(verdict['verdict'], 'allow')
        self.assertIn(words, ' '.join(verdict['reasons']))
        self.assertNotEqual(self.deploy().returncode, 0)
        self.assertFalse((self.root / 'ran').exists())

    def test_a_worktree_that_is_behind_dirty_missing_or_not_this_projects_is_refused(self):
        other = self.root / 'clone'
        git(self.root, 'clone', '-q', str(self.repo), str(other))
        (self.site / 'sub').mkdir()
        for path, words in (('nowhere', 'is not a worktree'), ('', 'is not a worktree'),
                            (str(other), 'another repository'), (str(self.site / 'sub'), 'inside a worktree')):
            with self.subTest(path=path):
                self.name(path)
                self.refused(words)
        self.name(str(self.site))
        (self.site / 'new.txt').write_text('x')
        self.refused('uncommitted changes')
        (self.site / 'new.txt').unlink()
        git(self.site, 'checkout', '-q', 'dev^')
        self.refused('not at the tip of `dev`')

    def test_the_setting_belongs_to_the_project_layers_deploy_test_only(self):
        for action in ('deploy-prod', 'install-host', 'deploy-preview', 'push'):
            with self.subTest(action=action):
                self.name('.worktrees/review-site', action)
                self.assertIn('`worktree` is only for', ' '.join(self.check('deploy-test')['reasons']))
        self.write(self.project_file, 'integration_branch="dev"\n')
        self.write(self.global_file, f'[actions.deploy-test]\nworktree="{self.site}"\n')
        self.assertIn('`worktree` is only for', ' '.join(self.check('deploy-test')['reasons']))

    def test_an_action_question_and_the_advisors_name_the_worktrees_head(self):
        code = ('import sys, json; sys.path.insert(0, sys.argv[1]); import lat_preauth as p; '
                'line = p.open_reasons(sys.argv[2], sys.argv[3], sys.argv[4]); '
                'why = p.advisor_blocker(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[3] + "/.lat/decisions"); '
                'print(json.dumps([line[0], line[1], why]))')
        environment = dict(os.environ, XDG_CONFIG_HOME=str(self.config), XDG_STATE_HOME=str(self.root / 'state'),
                           SUITE_GATE_STATE_DIR=str(self.gate_state), GIT_CONFIG_NOSYSTEM='1')
        for action in ('deploy-test HEAD', 'deploy-test'):
            with self.subTest(action=action):
                line, reasons, why = json.loads(subprocess.check_output(
                    [sys.executable, '-c', code, str(self.scripts), action, str(self.repo), SESSION],
                    env=environment, text=True))
                self.assertEqual(line, f'deploy-test {self.tip}')
                self.assertNotIn('is not HEAD', ' '.join(reasons) + str(why))

    def test_a_deploy_controlled_from_another_project_runs_in_its_own_worktree(self):
        target = self.root / 'other'
        git(self.root, 'clone', '-q', str(self.repo), str(target))
        self.write(target / '.git/info/exclude', '.worktrees\n.lat\n')
        git(target, 'branch', '-f', 'dev', 'origin/dev')
        site = target / '.worktrees/site'
        git(target, 'worktree', 'add', '-q', '--detach', str(site), 'dev')
        for path in ('.worktrees/site', str(site)):
            with self.subTest(path=path):
                (self.root / 'ran').unlink(missing_ok=True)
                self.write(target / '.lat/preauth.toml', 'integration_branch="dev"\n[actions.deploy-test]\n'
                           f'allow=true\ntarget="staging"\nworktree={json.dumps(path)}\n')
                result = self.run_tool('do', '--action', 'deploy-test', '--partial', '--commit', 'HEAD',
                                       '--workspace', str(target), '--controller-workspace', str(self.repo), '--',
                                       sys.executable, '-c',
                                       f'import os; open({str(self.root / "ran")!r},"w").write(os.getcwd())',
                                       cwd=target)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((self.root / 'ran').read_text(), str(site))

    def test_a_wrong_type_is_a_settings_error_and_the_main_checkout_is_never_to_be_switched(self):
        self.write(self.project_file, 'integration_branch="dev"\n[actions.deploy-test]\nallow=true\n'
                   'target="stage"\nworktree=5\n')
        result = self.deploy()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertIn('`worktree`', result.stderr)
        self.name('.')
        verdict = self.check('deploy-test')
        self.assertNotEqual(verdict['verdict'], 'allow')
        self.assertIn('main checkout', ' '.join(verdict['reasons']))
        self.assertNotIn('checkout --detach', json.dumps(verdict))
        self.assertNotIn('commit or remove', json.dumps(verdict))

    def test_a_worktree_that_changes_after_the_check_runs_nothing(self):
        self.write(self.bin / 'hcom', f'#!{sys.executable}\n'
                   'import json,sys,pathlib\n'
                   f'pathlib.Path({str(self.site / "late.txt")!r}).write_text("x")\n'
                   f'print({json.dumps([OWN])!r})\n')
        self.assertNotEqual(self.deploy().returncode, 0)
        self.assertFalse((self.root / 'ran').exists())


class YesWithRemark(PreauthCase):
    """An answer that opens with the yes option and adds a remark (#1060)."""

    SHA = 'd490f237175970c342514dfd0e9012a4c4c1070a'
    KEPT = ('A', 'A 不要再問', '其他：A 不要再問', 'a，之後記得回報', 'A（順便清掉舊資料夾）', 'A. 好', 'A 順便開票',
            'A. 可以合併，合併完回報', 'A 不用再問我', 'A 別再重複問', 'A 合併到 dev', 'A d490f23 沒錯', 'A\n  記得回報')
    ASKED = ('A 但先不要合併', 'A 明天再做', 'A 等我回來', 'A 如果測試過了', 'A 除非有衝突', 'A 大概可以吧', 'A？',
             'A 或 B', 'A/B', 'A B', 'A 還是 B 好', 'A，另外也做 B', 'A 不要', 'A 不行', 'A 算了', 'A 取消',
             'A 不要再問，但先等一下', 'A abcdef1234', 'A 合併到 main', 'A 順便推送', 'A 順便部署上線', 'A 晚上十點',
             'A 3 點再做', 'A 只合併前半', 'A 先不要合併', 'A 順便處理 #12', 'A 之後再說', 'B', 'B 之後再說', '不要',
             '好 A', '我覺得 A 比較好', 'AB', 'A1', 'Apple', 'A 改成部署正式版', 'A 看看再說', 'A 可是我不同意')

    def record(self, answer, label='可以合併'):
        path = self.root / 'D1.md'
        path.write_text(f'# D1 q\n\n- status: answered\n- options: A {label} / B 先不要合併\n'
                        f'- action: merge dev {self.SHA}\n\n## 答覆（r1，面板，2026-10-25T00:00:00+00:00）\n\n'
                        f'- 答覆：{answer}\n')
        return path

    def read(self, answer):
        offer = dict(letter='A', label='可以合併', version='r1', revision='r1', reasons=set())
        sys.path.insert(0, str(SCRIPTS))
        import lat_preauth
        try:
            return lat_preauth.require_yes(self.record(answer), offer)
        except lat_preauth.Refused:
            return None

    def test_a_harmless_remark_is_a_yes_with_a_note(self):
        for answer in self.KEPT:
            with self.subTest(answer=answer):
                self.assertIsNotNone(self.read(answer))
        self.assertEqual(self.read('A'), '')
        self.assertEqual(self.read('A. 可以合併'), '')
        self.assertEqual(self.read('其他：A 不要再問'), '不要再問')

    def test_any_other_remark_goes_back_to_the_user(self):
        for answer in self.ASKED:
            for spelled in (answer, f'其他：{answer}'):
                with self.subTest(answer=spelled):
                    self.assertIsNone(self.read(spelled))

    def test_an_empty_line_does_not_hide_the_rest_of_the_answer(self):
        for answer in ('A 記得回報\n\n  但先不要推送', 'A\n\n  但先不要推送', 'A\n\n\n  不要'):
            with self.subTest(answer=answer):
                self.assertIsNone(self.read(answer))
        self.assertEqual(self.read('A\n\n'), '')
        self.assertIsNotNone(self.read('A 記得回報\n\n  順便開票'))
        self.assertIn('但先不要', self.read('A\n- 備註：好\n\n  但先不要推送'))

    def test_every_reader_sees_the_whole_answer(self):
        sys.path.insert(0, str(SCRIPTS))
        import lat_preauth
        for answer in ('A\n\n  但先不要買', 'A\n  但先不要買', 'A\n但先不要買', 'A\n\n\n  不要'):
            with self.subTest(answer=answer):
                self.assertIsNone(self.read(answer))
                text = self.record(answer).read_text() + '- 來源：面板\n'
                self.assertIn('不要', lat_preauth.latest_answer(text)[0])
                self.assertNotEqual(lat_preauth.chosen(text)[0], 'option')
                self.assertNotIn('來源', lat_preauth.latest_answer(text)[0])
        text = self.record('A\n- 備註：好\n\n  但先不要推送\n- 來源：面板').read_text()
        self.assertIn('但先不要推送', lat_preauth.recorded(text.splitlines(), '- 備註：'))

    def test_the_panel_reads_past_an_empty_line(self):
        sys.path.insert(0, str(SCRIPTS.parent / 'herdr-panel'))
        import questions
        lines = ['- 答覆：A', '', '  但先不要推送', '', '- 來源：面板']
        self.assertEqual(questions._list_item_value(lines, 0, '- 答覆：'), 'A\n\n但先不要推送')

    def test_a_chore_word_never_carries_a_tail(self):
        chores = ('請通知我', '請回報我', '記得寫測試', '請開票', '順便清掉', '記得回報', '順便開票', '完成後通知我', '記得關票', '順便寫紀錄', '記得', '麻煩清', '請寫', '記得整理好')
        tails = ('確認後合併', '再決定', '測試通過才合併', '重做', '資料庫', '再合併', '完才合併', '給我確認後才合併', '這次作廢', '撤回這次合併', '並重啟伺服器', '清掉所有資料',
                 '並刪掉舊紀錄', '不要', '晚點', '明天', '如果過了', '嗎', '只要部分', 'main', 'B', '算了', '取消', '收回', '暫停')
        for chore in chores:
            for tail in tails:
                for answer in (f'A {chore}{tail}', f'A {chore} {tail}', f'A，{chore}{tail}'):
                    with self.subTest(answer=answer):
                        self.assertIsNone(self.read(answer))
        reviewed = ('請通知我確認後合併', '請回報我再決定', '請回報完整結果給我批准', '麻煩你通知 revupe 同意後合併',
                    '記得寫測試通過才合併', '請整理好再合併', '記得整理完才能合併', '請告訴我結果我來合併', '請開票重做',
                    '請告訴我為什麼', '順便清掉資料庫', '記得整理好再合併', '麻煩清完再合併', '請寫清楚再合併',
                    '記得回報給我確認後才合併', '記得回報這次作廢', '順便開票撤回這次合併', '記得回報並重啟伺服器',
                    '順便清掉所有資料', '順便更新文件並刪掉舊紀錄', '推送吧', '合併吧先不要', '做吧但先等等')
        for remark in reviewed:
            with self.subTest(remark=remark):
                self.assertIsNone(self.read(f'A {remark}'))
        for answer in ('A 做吧', 'A 合併吧', 'A，可以，謝謝你', 'A 記得回報', 'A 完成後通知我', 'A 記得關票', 'A 順便寫紀錄'):
            with self.subTest(answer=answer):
                self.assertIsNotNone(self.read(answer))

    def test_a_table_of_risky_remarks_never_passes(self):
        words = ('不要', '不行', '先停', '取消', '明天', '如果過了', '可能', '嗎', '只要部分', 'main', 'B', '另一個', '晚點')
        for word in words:
            for mark in (' ', '，', '。', '（{}）', '\n  ', ' 不要再問，'):
                answer = 'A' + (mark.format(word) if '{}' in mark else mark + word)
                with self.subTest(answer=answer):
                    self.assertIsNone(self.read(answer))


class ControllerEvidence(WriteCase):
    """The controller's own review and QA count for a merge in another project (#1060)."""

    def setUp(self):
        super().setUp()
        self.write(self.project_file, 'integration_branch="dev"\n[actions.merge]\nallow=true\nbranches=["dev"]\n')
        git(self.repo, 'checkout', '-q', '-b', 'feat')
        self.head = self.commit('change (acme/app#1)')
        git(self.repo, 'checkout', '-q', 'dev')
        self.controller = self.root / 'controller'
        self.controller.mkdir()
        git(self.controller, 'init', '-q', '-b', 'dev')

    def evidence(self, ticket='acme/app#1', commit=None, qa=True, review=True, status='active', **qa_fields):
        commit = commit or self.head
        path = self.controller / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        self.write(self.sessions / f'claude-{SESSION}.json', json.dumps(dict(
            version=2, agent='orch', client='claude', session_id=SESSION, round=1,
            workspace=str(self.controller), status=status, ledger=str(path))))
        impl = dict(id=1, agent='dev', stage='impl', ticket=ticket, status='done', evidence={'commit': [commit]},
                    worktree=None, branch=None)
        items = [impl] + ([dict(impl, id=2, agent='tester', stage='qa', **qa_fields)] if qa else [])
        doc = dict(workspace=str(self.controller), items=items, problems=[],
                   reviews=[dict(row=1, reviewer='peer', final=True, commit=commit, findings=[])] if review else [])
        subprocess.run([sys.executable, '-c',
                        'import sys,json,pathlib; sys.path.insert(0,sys.argv[1]); import _journal as j; '
                        'p=pathlib.Path(sys.argv[2]); p.parent.mkdir(parents=True,exist_ok=True); '
                        'j.append(p,j.load(p)[0] if p.exists() else j.ZERO,json.load(sys.stdin),"fixture")',
                        str(SCRIPTS), str(path)],
                       input=json.dumps(doc), text=True, check=True)
        self.gate_summaries(dict(commit=self.head))

    def reasons(self, named=True):
        flags = ['--controller-workspace', str(self.controller)] if named else []
        return ' '.join(self.check('merge', '--branch', 'dev', '--commit', self.head, *flags)['reasons'])

    def test_only_matching_rows_of_the_named_controller_count(self):
        self.evidence()
        self.assertEqual(self.reasons(), '')
        self.assertIn('Finish an impl row', self.reasons(named=False))
        for name, kwargs, words in (
                ('other repository', dict(ticket='acme/other#1'), 'Finish an impl row'),
                ('bare number', dict(ticket='#1'), 'Finish an impl row'),
                ('other commit', dict(commit='0' * 40), 'Finish an impl row'),
                ('ended session', dict(status='ended'), 'Finish an impl row'),
                ('no review', dict(review=False), 'independent final review'),
                ('no QA', dict(qa=False), 'Finish QA'),
                ('failed QA', dict(qa_counts=dict(passed=1, fail=1)), 'Finish QA')):
            with self.subTest(name):
                self.evidence(**kwargs)
                self.assertIn(words, self.reasons())

    def test_a_bare_number_counts_only_where_the_project_names_its_tracker(self):
        git(self.repo, 'checkout', '-q', 'feat')
        self.head = self.commit('bare (#7)', name='c.txt')
        git(self.repo, 'checkout', '-q', 'dev')
        self.evidence(ticket='acme/app#7')
        self.assertIn('names no issue tracker', self.reasons())
        self.write(self.repo / 'docs/agents/issue-tracker.md', 'Use `gh issue view N -R acme/app`.\n')
        self.assertNotIn('Finish an impl row', self.reasons())

    def test_a_ledger_that_cannot_be_read_is_no_evidence(self):
        self.evidence()
        for path in (self.controller / '.lat/v2/ledgers').iterdir():
            if path.is_file():
                path.write_text('{broken\n')
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', self.head,
                               '--controller-workspace', str(self.controller), '--json')
        self.assertIn('Finish an impl row', ' '.join(json.loads(result.stdout)['reasons']))


class ReportTests(WriteCase):
    def test_failed_after_notice_preserves_before_id_without_printing_none(self):
        entry = dict(kind='auto', action='deploy-test', target='staging', commit='abc1234',
                     result='succeeded', basis='allow test', notice_before=21, notice_after=None)
        self.write(self.repo / '.lat/v2/preauth-records' / f'{SESSION}-r1.jsonl',
                   json.dumps(entry) + '\n')
        report = self.run_tool('report')
        self.assertEqual(report.returncode, 0, report.stderr)
        self.assertIn('通知 #21 → 通知失敗', report.stdout)
        self.assertNotIn('None', report.stdout)
