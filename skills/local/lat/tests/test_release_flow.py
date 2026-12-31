"""Preview and main pushes, the preview deploy and the hotfix approval, through the public
preauth CLI with a temporary repository, bare remote and gate state."""
import json
import os
import re
import shlex
import subprocess
import sys
from unittest import mock

import test_preauth_routing as routing
from test_preauth import OWN, WriteCase, git, SCRIPTS

sys.path.insert(0, str(SCRIPTS))
import _journal  # noqa: E402
import lat_preauth  # noqa: E402

PREAUTH = ('[actions.push]\nallow = true\nbranches = ["dev", "preview", "main"]\n'
           '[actions.deploy-preview]\nallow = true\n')
FLOW = {'integration_branch': 'dev',
        'release_flow': {'integration': 'dev', 'preview': 'preview', 'production': 'main'},
        'full_suites': [{'command': 'true', 'cwd': '.'}]}


class ReleaseCase(WriteCase):
    def setUp(self):
        super().setUp()
        self.remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(self.remote))
        git(self.repo, 'remote', 'add', 'origin', str(self.remote))
        (self.repo / '.suite-gate.json').write_text(json.dumps(FLOW))
        (self.repo / '.gitignore').write_text('.lat/\n')
        self.released = self.commit('flow (#1)')
        git(self.repo, 'push', '-q', 'origin', 'dev:main', 'dev')
        self.write(self.global_file, 'version = 1\n' + PREAUTH)

    def commit(self, message, name='a.txt'):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(message)
        git(self.repo, 'add', '-A')
        git(self.repo, 'commit', '-qm', message)
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.passed(head)
        return head

    def gate_record(self, commit, **fields):
        gate = lat_preauth.load_suite_gate()
        fingerprint = gate.suite_fingerprint(self.repo, FLOW, FLOW['full_suites'][0], commit)
        self.append_gate_record(fingerprint=fingerprint, content_changed=False, **fields)

    def append_gate_record(self, **record):
        """Add one record the way the gate does, to the database it already has."""
        with mock.patch.dict(os.environ, SUITE_GATE_STATE_DIR=str(self.gate_state)):
            lat_preauth.load_suite_gate().append_record(record)

    def passed(self, commit):
        self.gate_record(commit, reusable=True, exit_code=0)

    def preview(self, commit):
        git(self.repo, 'push', '-q', 'origin', f'{commit}:refs/heads/preview')

    def push_check(self, branch, commit):
        return self.check('push', '--branch', branch, '--commit', commit)

    def push_do(self, commit, *extra, fail=False):
        result = self.run_tool('do', '--action', 'push', '--branch', 'main', '--commit', commit, *extra,
                               '--', 'git', 'push', '-q', 'origin', f'{commit}:refs/heads/main')
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stderr

    def remote_main(self):
        return git(self.remote, 'rev-parse', 'refs/heads/main')

    def approvals(self):
        path = self.repo / '.lat/v2/release-approvals.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def hotfix(self):
        git(self.repo, 'switch', '-qc', 'hotfix/1-login', self.released)
        return self.commit('fix login (#1)', 'fix.txt')


class IntegrationBranchTests(ReleaseCase):
    """The branch .suite-gate.json names is inherited, and any two settings that name different
    ones refuse merge, push and deploy (ouob-tw/LoopAgentTeams-work#1146)."""

    def gate_settings(self, version=1, branch='dev', flow='dev'):
        release = {'preview': 'preview', 'production': 'main', **({'integration': flow} if flow else {})}
        suites = ({'full_suites': FLOW['full_suites']} if version == 1 else
                  {'version': 2, 'suites': FLOW['full_suites']})
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            **suites, 'release_flow': release, **({'integration_branch': branch} if branch else {})}))

    def round(self, branch):
        path = self.repo / '.lat/v2/ledgers/r.json'
        self.session(ledger=str(path))
        path.parent.mkdir(parents=True, exist_ok=True)
        doc = dict(workspace=str(self.repo), items=[], reviews=[], problems=[], history=[], titles={},
                   orchestrator='orch', next_id=1, integration_branch=branch)
        _journal.append(path, _journal.load(path)[0] if path.exists() else _journal.ZERO, doc, 'fixture')
        return path

    def preauth(self, branch):
        self.write(self.project_file, 'version = 1\n' + (f'integration_branch = "{branch}"\n' if branch else ''))

    def test_what_does_not_name_a_branch_inherits_the_gate_setting(self):
        for version, flow in ((1, 'dev'), (2, None), (2, 'dev')):
            for ledger, layer in ((None, None), ('dev', None), (None, 'dev'), ('dev', 'dev')):
                with self.subTest(version=version, flow=flow, ledger=ledger, layer=layer):
                    self.gate_settings(version, flow=flow)
                    self.round(ledger)
                    self.preauth(layer)
                    verdict = self.check('deploy-test')
                    self.assertIn('integration branch `dev` from .suite-gate.json integration_branch', verdict['basis'])
                    self.assertIn('integration_branch = "dev"  ← .suite-gate.json', self.run_tool('show').stdout)

    def test_any_two_that_differ_are_refused_whatever_was_answered(self):
        head = self.commit('feature (#1)')
        ran = self.root / 'ran'
        cases = {  # gate, release_flow, ledger, preauth
            'gate and flow': ('dev', 'main', None, None), 'gate and ledger': ('dev', None, 'main', None),
            'gate and preauth': ('dev', None, None, 'main'), 'flow and ledger': (None, 'dev', 'main', None),
            'flow and preauth': (None, 'dev', None, 'main'), 'ledger and preauth': (None, None, 'dev', 'main'),
            'the ledger of three': ('dev', 'dev', 'main', 'dev')}
        for version in (1, 2):
            for name, (branch, flow, ledger, layer) in cases.items():
                with self.subTest(name, version=version):
                    self.gate_settings(version, branch, flow)
                    self.round(ledger)
                    self.preauth(layer)
                    for action, target in (('merge', 'dev'), ('push', 'dev'), ('push', 'main'), ('deploy-test', None)):
                        where = ('--branch', target) if target else ()
                        verdict = self.check(action, *where, '--commit', head)
                        self.assertEqual(verdict['verdict'], 'fix')
                        self.assertIn('is set to different branches', verdict['reasons'][0])
                        self.assertEqual(len(verdict['reasons']), 1)
                        for named in filter(None, (branch, flow, ledger, layer)):
                            self.assertIn(f'`{named}` in ', verdict['reasons'][0])
                        done = self.run_tool('do', '--action', action, *where, '--commit', head, '--question', 'D1',
                                             '--', 'touch', str(ran))
                        self.assertNotEqual(done.returncode, 0)
                        self.assertIn('is set to different branches', done.stderr)
                    if ledger is None:  # `show` reads the settings only
                        self.assertIn('is set to different branches', self.run_tool('show').stdout)
        self.assertFalse(ran.exists())

    def test_a_gate_setting_that_cannot_be_read_is_refused(self):
        head = self.commit('feature (#1)')
        for text, why in (('{', 'cannot be read'), ('{"integration_branch": 3}', 'must be a branch name')):
            with self.subTest(why):
                (self.repo / '.suite-gate.json').write_text(text)
                verdict = self.check('push', '--branch', 'dev', '--commit', head)
                self.assertEqual(verdict['verdict'], 'fix')
                self.assertIn(why, verdict['reasons'][0])

    def test_the_project_layer_does_not_hide_a_global_one_that_differs(self):
        head = self.commit('feature (#1)')
        ran = self.root / 'ran'
        for gate, project in (('dev', None), ('dev', 'dev'), (None, 'dev')):
            self.gate_settings(branch=gate, flow=gate)
            self.preauth(project)
            for value, differs in (('main', True), ('dev', False)):
                self.write(self.global_file, f'integration_branch = "{value}"\n')
                for action, branch in (('merge', 'dev'), ('push', 'dev'), ('deploy-test', None), ('install-host', None)):
                    where = ('--branch', branch) if branch else ()
                    with self.subTest(gate=gate, project=project, value=value, action=action):
                        reasons = ' '.join(self.check(action, *where, '--commit', head)['reasons'])
                        self.assertEqual('is set to different branches' in reasons, differs, reasons)
                        if not differs:
                            continue
                        self.assertIn('`main` in global integration_branch', reasons)
                        asked = () if action == 'install-host' else ('--question', 'D1')
                        done = self.run_tool('do', '--action', action, *where, '--commit', head, *asked, '--',
                                             'touch', str(ran))
                        self.assertNotEqual(done.returncode, 0)
                        self.assertIn('is set to different branches', done.stderr)
        self.assertFalse(ran.exists())

    def test_the_controller_aligns_a_ledger_that_names_another_branch(self):
        path = self.round('main')
        def align(by):
            return subprocess.run([sys.executable, str(SCRIPTS / 'lat.py'), 'ledger', 'align-branch', '--reason',
                                   'the project moved to dev', '--by', by, '--ledger', str(path)], cwd=self.repo,
                                  capture_output=True, text=True)
        self.assertIn('Only the controller', align('dev').stderr)
        self.assertIn('is set to different branches', ' '.join(self.check('deploy-test')['reasons']))
        self.assertEqual(align('orch').returncode, 0)
        self.assertIn('integration branch `dev` from .suite-gate.json integration_branch',
                      self.check('deploy-test')['basis'])
        self.assertIn('already inherits', align('orch').stderr)


class Preview(ReleaseCase):
    def test_a_dev_commit_with_passes_is_allowed_and_one_without_main_is_not(self):
        head = self.commit('feature (#1)')
        self.ready_merge(passed=None)  # a ledger naming ticket #1, which the push check requires
        self.assertEqual(self.push_check('preview', head)['verdict'], 'allow')
        git(self.repo, 'push', '-q', 'origin', f'{head}:refs/heads/main')
        git(self.repo, 'reset', '-q', '--hard', self.released)
        other = self.commit('other (#1)', 'b.txt')
        self.assertIn('does not contain', ' '.join(self.push_check('preview', other)['reasons']))

    def test_a_missing_suite_pass_is_listed(self):
        (self.repo / 'a.txt').write_text('untested')
        git(self.repo, 'commit', '-qam', 'untested (#7)')
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.assertIn('no passing full-suite record', ' '.join(self.push_check('preview', head)['reasons']))

    def test_the_preview_deploy_takes_only_the_remote_preview_tip(self):
        head = self.commit('feature (#7)')
        verdict = self.check('deploy-preview', '--commit', head)
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertIn('preview', ' '.join(verdict['reasons']))
        self.preview(head)
        self.assertEqual(self.check('deploy-preview', '--commit', head)['verdict'], 'allow')
        self.assertEqual(self.check('deploy-preview', '--commit', self.released)['verdict'], 'ask')

    def test_the_notices_to_the_user_are_recorded_and_reported(self):
        head = self.commit('feature (#7)')
        for outcome, note in (('started', '預計 40 分鐘'), ('succeeded', '預覽站已更新'),
                              ('failed', '看板整套沒過')):
            result = self.run_tool('do', '--kind', 'preview-notice', '--commit', head,
                                   '--outcome', outcome, '--note', note)
            self.assertEqual(result.returncode, 0, result.stderr)
        report = self.run_tool('report').stdout
        for note in ('預計 40 分鐘', '預覽站已更新', '看板整套沒過'):
            self.assertIn(note, report)


class Production(ReleaseCase):
    def test_the_preview_tip_asks_and_the_card_reasons_name_the_batch(self):
        head = self.commit('feature (#7)', 'skills/local/x/SKILL.md')
        self.gate_record(head, reusable=False, exit_code=1)
        self.gate_record(head, reusable=True, exit_code=0, rerun_reason='timing')
        self.preview(head)
        verdict = self.push_check('main', head)
        self.assertEqual((verdict['verdict'], set(verdict['reason_kinds'])), ('ask', {'release'}))
        reasons = ' '.join(verdict['reasons'])
        for part in ('#7', 'timing', 'skills/local/x'):
            self.assertIn(part, reasons)
        self.push_do(head, fail=True)
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        self.push_do(head, '--question', 'D1')
        self.assertEqual(self.remote_main(), head)
        self.assertEqual([(a['commit'], a['question']) for a in self.approvals()], [(head, 'D1')])

    def test_a_hotfix_needs_review_and_the_users_yes_before_it_is_recorded(self):
        head = self.hotfix()
        self.ready_merge(reviewer=None, passed=None)
        verdict = self.push_check('main', head)
        self.assertIn('急修', ' '.join(verdict['reasons']))
        self.assertIn('independent final review', ' '.join(verdict['reasons']))
        self.run_tool('check', '--action', 'push', '--branch', 'main', '--commit', head,
                      '--cannot-fix', 'no reviewer', moment='2020-01-01T00:00:00+08:00')
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        self.assertIn('independent final review', self.push_do(head, '--question', 'D1', fail=True))
        self.assertEqual((self.approvals(), self.remote_main()), ([], self.released))

    def test_a_later_no_ends_the_approval_of_an_earlier_yes(self):
        head = self.commit('feature (#1)')
        self.preview(head)
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        failed = self.run_tool('do', '--action', 'push', '--branch', 'main', '--commit', head,
                               '--question', 'D1', '--', 'false')
        self.assertNotEqual(failed.returncode, 0)
        gate = lat_preauth.load_suite_gate()
        self.assertTrue(gate.release_approved(self.repo, head, 'main'))
        self.approval('D2', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        record = self.decisions / 'D2.md'
        record.write_text(record.read_text().replace('- 答覆：A. 可以', '- 答覆：B. 不要')
                          .replace('2026-10-25T00:30:34', '2026-10-26T00:30:34'))
        self.assertIn('D2', self.push_do(head, '--question', 'D1', fail=True))
        self.assertFalse(gate.release_approved(self.repo, head, 'main'))
        self.assertEqual(self.remote_main(), self.released)

    def test_a_spelled_out_production_branch_is_the_same_branch(self):
        self.write(self.global_file, 'version = 1\n' + PREAUTH.replace('"main"', '"refs/heads/main"'))
        head = self.commit('feature (#1)')
        self.preview(head)
        for spelling in ('refs/heads/main', 'heads/main', 'origin/main', 'HEAD:main'):
            with self.subTest(spelling):
                verdict = self.push_check(spelling, head)
                self.assertEqual(verdict['verdict'], 'ask')
                self.assertIn('release:', ' '.join(verdict['reasons']))

    def test_an_open_blocking_finding_keeps_a_reviewed_hotfix_back(self):
        head = self.hotfix()
        self.ready_merge(passed=None, problem=True)
        self.assertIn('problem 1', ' '.join(self.push_check('main', head)['reasons']))
        self.run_tool('check', '--action', 'push', '--branch', 'main', '--commit', head,
                      '--cannot-fix', 'nobody can', moment='2020-01-01T00:00:00+08:00')
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        self.push_do(head, '--question', 'D1', fail=True)
        self.assertEqual((self.approvals(), self.remote_main()), ([], self.released))

    def test_content_that_failed_twice_is_not_allowed_to_preview(self):
        head = self.commit('feature (#1)')
        self.ready_merge(passed=None)
        for fields in (dict(reusable=False), dict(reusable=False), dict(reusable=True)):
            self.gate_record(head, **fields)
        self.assertIn('failed twice', ' '.join(self.push_check('preview', head)['reasons']))

    def test_a_reviewed_approved_hotfix_goes_out_merges_back_and_outdates_the_preview(self):
        waiting = self.commit('feature (#7)')
        self.preview(waiting)
        head = self.hotfix()
        self.ready_merge(passed=None)
        self.push_do(head, fail=True)
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        self.push_do(head, '--question', 'D1')
        self.assertEqual(self.remote_main(), head)
        self.assertEqual([a['commit'] for a in self.approvals()], [head])
        git(self.repo, 'switch', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--no-edit', 'hotfix/1-login')
        reasons = ' '.join(self.push_check('main', waiting)['reasons'])
        self.assertIn('send a new preview from `dev`', reasons)


class ReleaseSource(ReleaseCase):
    """release_flow.production_source (#1039): where a production deploy and the host's skills
    may come from."""
    DEPLOY = ('[actions.deploy-prod]\nallow = true\n[actions.install-host]\nallow = true\n')

    def setUp(self):
        super().setUp()
        self.write(self.global_file,
                   'version = 1\nintegration_branch = "dev"\n' + PREAUTH + self.DEPLOY)

    def switch(self, on):
        flow = dict(FLOW, release_flow=dict(FLOW['release_flow'], production_source=on))
        (self.repo / '.suite-gate.json').write_text(json.dumps(flow))
        return self.commit(f'switch {on} (#1)', 'switch.txt')

    def release_main(self, commit):
        git(self.repo, 'push', '-q', 'origin', f'{commit}:refs/heads/main')

    def deploy_check(self, action, commit):
        return self.check(action, '--commit', commit)

    def test_off_ships_dev_as_before_and_on_ships_only_the_remote_main_tip(self):
        off = self.switch(False)
        for action in ('deploy-prod', 'install-host'):
            with self.subTest(action, switch='off'):
                self.assertEqual(self.deploy_check(action, off)['verdict'], 'allow')
        on = self.switch(True)
        self.release_main(on)
        ahead = self.commit('not released yet (#1)')
        (self.repo / 'a.txt').write_text('uncommitted')
        for action in ('deploy-prod', 'install-host'):
            with self.subTest(action, switch='on'):
                self.assertEqual(self.deploy_check(action, on)['verdict'], 'allow')
                refused = self.deploy_check(action, ahead)
                self.assertNotEqual(refused['verdict'], 'allow')
                self.assertIn('not the tip of the remote `main`', ' '.join(refused['reasons']))

    def test_an_approved_hotfix_on_main_deploys(self):
        self.switch(True)
        self.release_main('dev')
        git(self.repo, 'switch', '-qc', 'hotfix/1-login')
        head = self.commit('fix login (#1)', 'fix.txt')
        git(self.repo, 'switch', '-q', 'dev')
        self.release_main(head)
        self.assertEqual(self.deploy_check('deploy-prod', head)['verdict'], 'allow')

    def test_an_earlier_release_is_a_rollback_and_a_commit_never_released_is_refused(self):
        first = self.switch(True)
        skipped = self.commit('never deployed (#1)')
        latest = self.commit('latest (#1)')
        self.release_main(latest)
        self.write(self.repo / '.lat/deploy-history.jsonl', json.dumps(
            dict(action='deploy-prod', target=None, commit=first, result='succeeded')) + '\n')
        self.assertEqual(self.deploy_check('deploy-prod', first)['reason_kinds'], ['rollback'])
        self.assertIn('condition', self.deploy_check('deploy-prod', skipped)['reason_kinds'])


    def test_do_binds_the_command_to_the_approved_commit_and_wants_it_back(self):
        self.write(self.bin / 'hcom', '#!/bin/sh\n[ "$*" = "list --json" ] || exit 0\n'
                   f"echo '{json.dumps([OWN])}'\n")
        (self.bin / 'hcom').chmod(0o755)
        tip = self.switch(True)
        self.release_main(tip)
        self.commit('not released (#1)')
        history = self.repo / '.lat/deploy-history.jsonl'
        do = ('do', '--action', 'deploy-prod', '--commit', tip, '--')
        unbound = self.run_tool(*do, 'sh', '-c', 'git rev-parse HEAD > built')
        self.assertNotEqual(unbound.returncode, 0, unbound.stdout)
        self.assertIn('LAT_RELEASE_PROOF', unbound.stderr)
        self.assertEqual(json.loads(history.read_text().splitlines()[-1])['result'], 'failed')
        bound = self.run_tool(*do, 'sh', '-c', 'printf %s "$LAT_DEPLOY_COMMIT" > built; '
                              'printf "%s\\n" "$LAT_RELEASE_COMMIT" > "$LAT_RELEASE_PROOF"')
        self.assertEqual(bound.returncode, 0, bound.stderr)
        self.assertEqual((self.repo / 'built').read_text(), tip)
        self.assertEqual(json.loads(history.read_text().splitlines()[-1])['result'], 'succeeded')

    def test_a_linked_worktree_may_not_release(self):
        tip = self.switch(True)
        self.release_main(tip)
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(linked))
        for action in ('deploy-prod', 'install-host'):
            with self.subTest(action):
                verdict = self.check(action, '--commit', tip, '--workspace', str(linked), cwd=linked)
                self.assertIn('is not the main checkout', ' '.join(verdict['reasons']))


class HotfixQuestion(ReleaseCase):
    """The question the user reads: asked through the public `ask`, answered in chat."""
    run_cli, cli, answer = routing.Routing.run_cli, routing.Routing.cli, routing.Routing.answer

    def test_an_older_unanswered_question_does_not_block_the_newer_yes_on_a_push(self):
        head = self.commit('feature (#1)')
        self.preview(head)
        ask = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish',
               '--action', f'push main {head}', '--confirm-option', 'A')
        card = '## 要上線嗎？\n新功能。\n\n- A. 上線\n- B. 不要\n\n➡️ A：已驗過。'
        for _ in ('D1', 'D2'):
            printed = self.run_cli(*ask, stdin=card).stderr
            command = shlex.split(re.search(r'`(uv run [^`]+)`', printed)[1])[5:]
            self.cli(*(re.sub(r'^(\d+)=<中文>$', r'\1=這是新版本', word) for word in command), stdin=card)
        self.answer('D2', 'A. 上線')
        self.push_do(head, '--question', 'D2')
        self.assertEqual(self.remote_main(), head)

    def test_the_card_says_hotfix_and_the_commit_and_its_yes_releases_it(self):
        head = self.hotfix()
        self.ready_merge(passed=None)
        ask = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish',
               '--action', f'push main {head}', '--confirm-option', 'A')
        card = '## 要上線嗎？\n修好登入。\n\n- A. 上線\n- B. 不要\n\n➡️ A：已驗過。'
        printed = self.run_cli(*ask, stdin=card).stderr
        command = shlex.split(re.search(r'`(uv run [^`]+)`', printed)[1])[5:]

        def fill(line):
            return [re.sub(r'^(\d+)=<中文>$', rf'\1={line}', word) for word in command]
        self.assertIn('must say 急修', self.cli(*fill('這是新版本'), stdin=card, fail=True))
        self.cli(*fill(f'急修 {head[:12]} 直接上正式版'), stdin=card)
        self.assertIn(f'急修 {head[:12]}', (self.repo / '.lat/questions/orch.md').read_text())
        self.answer('D1', 'A. 上線')
        self.push_do(head, '--question', 'D1')
        self.assertEqual(self.remote_main(), head)

