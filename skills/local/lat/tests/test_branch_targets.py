"""[sites] and [branch_targets] (ouob-tw/LoopAgentTeams-work#1151) through the public preauth CLI: the settings,
what they replace, the one deploy action, its approval card, standing yeses and grants."""
import json
import re
import shlex
import shutil
import sys
import tomllib

import test_preauth_routing as routing
from test_preauth import OWN, SCRIPTS, git
from test_release_flow import FLOW, ReleaseCase as ReleaseCases

BOARD_SCRIPTS = SCRIPTS.parents[3] / 'board/scripts'
OLD = ('merge', 'push', 'deploy-test', 'deploy-preview', 'deploy-prod')
PROVE = 'echo {commit} > "$LAT_RELEASE_PROOF"'


def table(name, **values):
    def text(value):
        return json.dumps(value, ensure_ascii=False)
    return f'[{name}]\n' + ''.join(f'{key} = {text(value)}\n' for key, value in values.items() if value is not None)


def site(name, **values):
    return table(f'sites.{name}', **{**dict(url=f'https://{name}.example', deploy='true {commit}',
                                            rollback='true {commit}'), **values})


def branch(name, merge=False, push=False, deploy=False, to=None, full=None, **values):
    return table(f'branch_targets.{name}', auto_merge=merge, auto_push=push, auto_deploy=deploy, site=to,
                 require_full_suite=full, **values)


class Case(ReleaseCases):
    run_cli, cli, answer = routing.Routing.run_cli, routing.Routing.cli, routing.Routing.answer
    CARD = '## 要部署嗎？\n審查與測試都做過。\n\n- A. 部署\n- B. 不要\n\n➡️ A：檢查都做完了。'

    def setUp(self):
        super().setUp()
        self.write(self.bin / 'hcom', '#!/bin/sh\n[ "$*" = "list --json" ] || exit 0\n'
                   f"echo '{json.dumps([OWN])}'\n")
        self.log = self.root / 'ran'
        self.settle()

    def ready(self):
        head = self.ready_merge()
        self.passed(head)  # ready_merge starts the gate's records anew
        return head

    def settings(self, *parts):
        self.write(self.project_file, 'version = 1\nintegration_branch = "dev"\n' + '\n'.join(parts))

    def settle(self, dev=True, preview=True, **prod):
        """The three-stage project: dev → lat-preview, preview → lat-prod, main a milestone."""
        note = f'echo "$PWD {{commit}} $LAT_DEPLOY_COMMIT" >> {self.log}'
        self.settings(site('lat-preview', deploy=note, rollback=note),
                      site('lat-prod', **{**dict(production=True, deploy=f'{note}; {PROVE}', rollback=f'{note}; {PROVE}',
                                                 legacy_targets=['7100 port']), **prod}),
                      branch('dev', True, True, dev, 'lat-preview', False),
                      branch('preview', False, True, preview, 'lat-prod', True), branch('main'))

    def deploy(self, name, commit, *flags, run=(), fail=False):
        result = self.run_tool('do', '--action', 'deploy', '--branch', name, '--commit', commit, *flags,
                               *(('--', *run) if run else ()))
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def deploy_check(self, name, commit, *flags):
        return self.check('deploy', '--branch', name, '--commit', commit, *flags)

    def ran(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def history(self):
        path = self.repo / '.lat/deploy-history.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def past(self, *entries):
        path = self.repo / '.lat/deploy-history.jsonl'
        self.write(path, ''.join(json.dumps(entry) + '\n' for entry in entries))

    def asked(self, action, fail=False, card=None):
        """Ask about `action`; its question ID, or the refusal."""
        args = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'none', '--action', action,
                '--confirm-option', 'A')
        first = self.run_cli(*args, stdin=card or self.CARD)
        if first.returncode and (again := re.search(r'`(uv run [^`]+)`', first.stderr)) and '<中文>' in again[1]:
            words = [re.sub(r'^(\d+)=<中文>$', r'\1=第 \1 項要你決定', word) for word in shlex.split(again[1])[5:]]
            first = self.run_cli(*words, stdin=card or self.CARD)
        self.assertEqual(first.returncode != 0, fail, first.stdout + first.stderr)
        return first.stderr if fail else re.search(r'DECIDE: (D\d+)', first.stdout)[1]

    def targets(self):
        return tomllib.loads(self.project_file.read_text())['branch_targets']


class Schema(Case):
    def problems(self, *parts):
        self.settings(*parts)
        out = self.run_tool('show').stdout
        found = out.split('Problems (every check asks until fixed):\n')
        return found[1].split('Effective settings:')[0] if len(found) > 1 else ''

    def test_three_stage_direct_and_milestone_projects_are_accepted(self):
        prod = site('prod', production=True)
        for name, parts in {
                'three stages': (site('test', worktree='.worktrees/review-site', deploy_mode='command',
                                      deploy_source='x {commit}', rollback_source='y {commit}'), prod,
                                 branch('dev', True, True, True, 'test', False),
                                 branch('preview', to='test', full=True), branch('main', to='prod', full=True)),
                'direct': (prod, branch('dev', True, True), branch('main', to='prod', full=True)),
                'runbook': (site('prod', production=True, deploy=None, deploy_mode='runbook', runbook='docs/d.md',
                                 rollback='docs/d.md Rollback', services=['app']),
                            branch('main', to='prod', full=True, hours='09:00-18:00', timezone='Asia/Taipei')),
                'milestone only': (branch('main'),)}.items():
            with self.subTest(name):
                self.assertEqual(self.problems(*parts), '')

    def test_each_invalid_setting_is_named_and_allows_nothing(self):
        good, dev = site('test'), branch('dev', True, True, True, 'test', False)
        runbook = dict(deploy=None, deploy_mode='runbook', runbook='docs/d.md')
        cases = {
            'no {commit}': ((site('test', deploy='bash deploy.sh'), dev), 'must contain {commit}'),
            'no {commit} in deploy_source': ((site('test', deploy_source='x'), dev), '`deploy_source` must contain'),
            'no {commit} in rollback_source': ((site('test', rollback_source='x'), dev), '`rollback_source` must'),
            'no deploy': ((site('test', deploy=None), dev), '`deploy` is required'),
            'no url': ((site('test', url=None), dev), '`url` is required'),
            'no rollback': ((site('test', rollback=None), dev), '`rollback` is required'),
            'blank rollback': ((site('test', rollback=' '), dev), '`rollback` must not be blank'),
            'missing site': ((good, dev, branch('preview', to='gone', full=True)), 'no [sites.gone]'),
            'no sites at all': ((dev,), 'no [sites.test]'),
            'sites alone': ((good,), '[sites] needs [branch_targets]'),
            'runbook with deploy': ((site('test', **{**runbook, 'deploy': 'x {commit}'}), dev), '`deploy` is for'),
            'command with runbook': ((site('test', runbook='docs/d.md'), dev), '`runbook` is for'),
            'runbook without one': ((site('test', deploy=None, deploy_mode='runbook'), dev), '`runbook` is required'),
            'unknown mode': ((site('test', deploy_mode='magic'), dev), '`deploy_mode` must be one of'),
            'absolute worktree': ((site('test', worktree='/tmp/x'), dev), 'relative'),
            'allow': ((good, dev + 'allow = true\n'), '`allow` is no longer used'),
            'main pushed': ((good, dev, branch('main', push=True)), 'always asks the user'),
            'Master pushed': ((good, dev, branch('Master', push=True)), 'always asks the user'),
            'main by another name': ((good, dev, branch('"refs/heads/main"', push=True)), 'without refs/'),
            **{f'branch {name!r}': ((good, dev, branch(json.dumps(name))), 'name one branch')
               for name in ('preview*', 'pre?iew', 'a[b]', 'a..b', 'a b', '-x', 'x.lock', 'a~1', 'a^', '')},
            'deploy to no site': ((good, dev, branch('main', deploy=True)), 'needs a `site`'),
            'no suite rule': ((good, branch('dev', to='test')), '`require_full_suite` is required'),
            'missing switch': ((good, '[branch_targets.dev]\nauto_merge = true\nauto_push = true\n'),
                               '`auto_deploy` is required'),
            'switch as text': ((good, dev.replace('auto_merge = true', 'auto_merge = "true"')), 'true or false'),
            'hours alone': ((good, dev + 'hours = "09:00-18:00"\n'), 'go together'),
            'standing deploy without a site': ((good, dev + 'always = [{action = "deploy", kinds = ["allow-false"], '
                                                'source = "D1", at = "2026-12-30T00:00:00+00:00"}]\n'), '`always` entry')}
        for name, (parts, reason) in cases.items():
            with self.subTest(name):
                self.assertIn(reason, self.problems(*parts))
                self.assertNotEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')

    def test_the_release_flows_own_production_branch_may_not_be_pushed_automatically(self):
        flow = dict(FLOW, release_flow=dict(FLOW['release_flow'], production='stable'))
        self.write(self.repo / '.suite-gate.json', json.dumps(flow))
        self.assertIn('always asks the user', self.problems(branch('stable', push=True)))

    def test_the_global_layer_takes_neither(self):
        self.write(self.global_file, branch('dev', True, True))
        self.assertIn('belongs in the project layer', self.run_tool('show').stdout)


class Replaced(Case):
    """[branch_targets] replaces five actions, from every layer; nothing else changes."""
    EVERYTHING = ''.join(f'[actions.{name}]\nallow = true\n' + ('branches = ["dev", "other"]\n' if name in OLD[:2] else '')
                         for name in OLD) + '[actions.install-host]\nallow = true\n[actions.appearance]\nallow = true\n'

    def test_old_permissions_from_both_layers_and_old_standing_yeses_open_nothing(self):
        self.write(self.global_file, self.EVERYTHING)
        always = ('[actions.merge]\nallow = true\nbranches = ["dev"]\nalways = [{branch = "dev", kinds = ["allow-false"], '
                  'source = "D9", at = "2026-12-30T00:00:00+00:00", over = ["project"]}]\n')
        self.settings(always, '[actions.push]\nallow = true\nbranches = ["dev"]\n', branch('dev'))
        head = self.ready_merge()
        for action in ('merge', 'push'):
            for name in ('dev', 'other'):
                with self.subTest(action, branch=name):
                    verdict = self.check(action, '--branch', name, '--commit', head)
                    self.assertEqual(verdict['verdict'], 'ask', verdict)
                    self.assertIn('allow-false', verdict['reason_kinds'])
                    self.assertIn(f'branch_targets.{name}.auto_{action}=false', ' '.join(verdict['reasons']))
        self.assertIn('[actions.merge]', ' '.join(verdict['warnings']))
        shown = self.run_tool('show').stdout
        self.assertIn('Warning: [actions.push]', shown)
        self.assertNotIn('D9', shown)
        for action in ('install-host', 'appearance'):
            self.assertIn(f'[actions.{action}]\n    allow = true  ← global', shown)
        self.assertEqual(self.check('appearance')['verdict'], 'allow')

    def test_the_switches_open_merge_and_push_of_their_own_branch_only(self):
        self.write(self.global_file, '')
        head = self.ready_merge()
        for action in ('merge', 'push'):
            with self.subTest(action):
                self.assertEqual(self.check(action, '--branch', 'dev', '--commit', head)['verdict'], 'allow')
                self.assertIn(f'branch_targets.main.auto_{action}=false',
                              ' '.join(self.check(action, '--branch', 'main', '--commit', head)['reasons']))

    def test_old_deploys_are_refused_with_the_new_form_even_with_an_answer(self):
        self.write(self.global_file, self.EVERYTHING)
        self.decision('D1')
        for action in OLD[2:]:
            for question in ((), ('--question', 'D1')):
                with self.subTest(action, question=question):
                    self.assertIn('--action deploy --branch', ' '.join(self.check(action)['reasons']))
                    result = self.run_tool('do', '--action', action, '--commit', 'HEAD', *question,
                                           '--', 'touch', str(self.log))
                    self.assertEqual(result.returncode, 1)
                    self.assertIn('--action deploy --branch', result.stderr)
            self.assertIn('--action deploy --branch', self.asked(f'{action} {self.released}', fail=True))
        self.assertFalse(self.log.exists())

    def test_a_project_without_the_new_table_keeps_the_old_actions(self):
        self.write(self.global_file, self.EVERYTHING)
        self.write(self.project_file, 'integration_branch = "dev"\n[actions.deploy-test]\ntarget = "7110"\n')
        head = self.ready()
        for action in ('merge', 'push'):
            self.assertEqual(self.check(action, '--branch', 'dev', '--commit', head)['verdict'], 'allow')
        for action in ('deploy-test', 'deploy-prod'):
            self.assertEqual(self.check(action)['verdict'], 'allow', action)
        self.assertIn('needs [branch_targets]', ' '.join(self.deploy_check('dev', head)['reasons']))
        self.assertIn('needs [branch_targets]', self.deploy('dev', head, fail=True))
        self.write(self.global_file, self.EVERYTHING.replace('[actions.deploy-test]\nallow = true',
                                                             '[actions.deploy-test]\nallow = false'))
        key = self.asked(f'deploy-test {head}')
        self.assertIn(f'- action: deploy-test {head}\n', (self.decisions / f'{key}.md').read_text())
        self.answer(key, 'A')
        result = self.run_tool('do', '--action', 'deploy-test', '--commit', head, '--question', key,
                               '--', 'touch', str(self.log))
        self.assertEqual(result.returncode, 0, result.stderr)


class Command(Case):
    def test_the_sites_own_command_runs_for_the_commit_and_is_recorded(self):
        head = self.commit('feature (#1)')
        self.deploy('dev', head)
        self.assertEqual(self.ran(), [f'{self.repo} {head} {head}'])
        entry, = self.history()
        self.assertEqual({key: entry[key] for key in ('action', 'branch', 'site', 'url', 'commit', 'partial', 'result')},
                         dict(action='deploy', branch='dev', site='lat-preview', url='https://lat-preview.example',
                              commit=head, partial=False, result='succeeded'))

    def test_a_trailing_command_must_be_the_sites_own(self):
        head = self.commit('feature (#1)')
        for run in (('touch', 'x'), ('bash', '-c', f'echo {head}'), ('true',)):
            with self.subTest(run):
                self.assertIn('is not the command of site `lat-preview`', self.deploy('dev', head, run=run, fail=True))
        self.assertEqual((self.ran(), self.history()), ([], []))
        self.deploy('dev', head, run=(f'echo "$PWD {head} $LAT_DEPLOY_COMMIT" >> {self.log}',))
        self.assertEqual(len(self.ran()), 1)

    def test_only_what_the_branch_ships_now_deploys(self):
        old = self.commit('old (#1)')
        head = self.commit('feature (#1)')
        for name, commit, reason in (('dev', old, 'not the tip of `dev`'),
                                     ('preview', head, 'not the tip of the remote `preview`'),
                                     ('main', head, 'has no site'), ('gone', head, 'does not list `gone`'),
                                     ('dev', 'f' * 40, 'unknown commit')):
            with self.subTest(name, commit=commit):
                self.assertIn(reason, self.deploy(name, commit, fail=True))
        self.preview(head)
        self.deploy('preview', head)
        self.assertEqual(len(self.ran()), 1)

    def test_no_card_and_no_answer_opens_a_commit_the_branch_does_not_ship(self):
        self.settle(preview=False)
        head = self.commit('feature (#1)')
        self.preview(head)
        key = self.asked(f'deploy preview lat-prod {head}')
        self.answer(key, 'A')
        self.preview(self.commit('newer (#1)'))
        self.assertIn('not the tip of the remote `preview`', self.deploy('preview', head, '--question', key, fail=True))
        self.assertIn('no answer lets this deploy run', self.asked(f'deploy preview lat-prod {head}', fail=True))
        self.assertEqual(self.ran(), [])

    def test_a_production_command_must_prove_the_commit(self):
        head = self.commit('feature (#1)')
        self.preview(head)
        for name, command in (('nothing reported', 'true {commit}'),
                              ('another commit', f'true {{commit}}; echo {self.released} > "$LAT_RELEASE_PROOF"')):
            with self.subTest(name):
                self.settle(deploy=command)
                self.assertIn('LAT_RELEASE_PROOF', self.deploy('preview', head, fail=True))
                self.assertEqual(self.history()[-1]['result'], 'failed')

    def test_production_needs_every_full_suite_and_other_sites_may_use_the_affected_tests(self):
        base = self.commit('deployed (#1)')
        self.past(dict(action='deploy', site='lat-preview', commit=base, result='succeeded', partial=False))
        (self.repo / 'a.txt').write_text('untested')
        git(self.repo, 'commit', '-qam', 'untested (#1)')
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.assertEqual(self.deploy_check('dev', head)['verdict'], 'fix')
        with (self.gate_state / 'ledger.jsonl').open('a') as log:
            log.write(json.dumps(dict(kind='affected-summary', purpose='post-merge', passed=True, base=base,
                                      tree=git(self.repo, 'rev-parse', 'HEAD^{tree}'), run_id='r', time='1')) + '\n')
        self.assertEqual(self.deploy_check('dev', head)['verdict'], 'allow')
        self.preview(head)
        self.assertIn('no passing full-suite record', ' '.join(self.deploy_check('preview', head)['reasons']))

    def test_production_still_checks_holds_and_failed_qa(self):
        head = self.commit('feature (#1)')
        self.preview(head)
        self.ready_merge(qa_counts={'pass': 1, 'fail': 1, 'unproven': 0}, passed=None)
        self.run_tool('hold', 'add', '--commit', head, '--decision', 'D1', '--by', 'x')
        reasons = ' '.join(self.deploy_check('preview', head)['reasons'])
        self.assertIn('held commits', reasons)
        self.assertIn('ended with 1 FAIL', reasons)
        self.assertEqual(self.deploy_check('dev', head)['verdict'], 'allow')

    def test_a_preview_without_the_hotfix_on_main_may_not_ship(self):
        head = self.commit('feature (#1)')
        self.preview(head)
        fix = self.hotfix()
        git(self.repo, 'push', '-q', 'origin', f'{fix}:refs/heads/main')
        git(self.repo, 'switch', '-q', 'dev')
        self.assertIn('does not contain the latest remote `main`', self.deploy('preview', head, fail=True))

    def test_a_shared_site_does_not_excuse_the_preview_from_the_hotfix_on_main(self):
        text = self.project_file.read_text().replace(branch('main'), branch('main', to='lat-prod', full=True))
        self.project_file.write_text(text)
        old = self.commit('feature (#1)')
        self.preview(old)
        self.assertEqual(self.deploy_check('preview', old)['verdict'], 'allow')
        fix = self.hotfix()
        git(self.repo, 'push', '-q', 'origin', f'{fix}:refs/heads/main')
        git(self.repo, 'switch', '-q', 'dev')
        self.assertIn('does not contain the latest remote `main`', self.deploy('preview', old, fail=True))
        git(self.repo, 'merge', '-q', '--no-edit', fix)
        merged = git(self.repo, 'rev-parse', 'HEAD')
        self.passed(merged)
        self.preview(merged)
        self.deploy('preview', merged)

    def test_a_branch_that_differs_from_main_only_in_case_must_contain_main_too(self):
        text = self.project_file.read_text().replace(branch('main'), branch('main', to='lat-prod', full=True)
                                                     + branch('Main', deploy=True, to='lat-prod', full=True))
        self.project_file.write_text(text)
        old = self.commit('feature (#1)')
        git(self.repo, 'push', '-q', 'origin', f'{old}:refs/heads/Main')
        self.assertEqual(self.deploy_check('Main', old)['verdict'], 'allow')
        fix = self.hotfix()
        git(self.repo, 'push', '-q', 'origin', f'{fix}:refs/heads/main')
        git(self.repo, 'switch', '-q', 'dev')
        self.assertIn('does not contain the latest remote `main`', self.deploy('Main', old, fail=True))
        self.assertEqual(self.ran(), [])

    def test_an_open_finding_on_anything_shipped_stops_an_automatic_production_deploy(self):
        self.past(dict(action='deploy', site='lat-prod', commit=self.released, result='succeeded', partial=False))
        self.commit('feature (#1)')
        self.commit('another ticket (#2)')
        head = self.ready_merge(passed=None)
        self.preview(head)
        self.assertEqual(self.deploy_check('preview', head)['verdict'], 'allow')
        self.ready_merge(passed=None, problem=True)
        verdict = self.deploy_check('preview', head)
        self.assertIn('recorded-failure', verdict['reason_kinds'])
        self.assertIn('problem 1 (甲) is unresolved', self.deploy('preview', head, fail=True))
        self.assertEqual(self.ran(), [])
        self.assertEqual(self.deploy_check('dev', head)['verdict'], 'allow')
        # Shipped before: the finding is on nothing this deploy brings.
        self.past(dict(action='deploy', site='lat-prod', commit=head, result='succeeded', partial=False))
        later = self.commit('later (#2)')
        self.preview(later)
        self.assertEqual(self.deploy_check('preview', later)['verdict'], 'allow')

    def test_only_the_exact_remote_branch_gives_the_tip(self):
        head = self.commit('feature (#1)')
        # ls-remote's pattern matches this ref too, and lists it first.
        git(self.repo, 'push', '-q', 'origin', f'{head}:refs/aaa/refs/heads/preview')
        self.assertIn('not the tip of the remote `preview`', self.deploy('preview', head, fail=True))
        self.preview(self.released)
        self.assertIn('not the tip of the remote `preview`', self.deploy('preview', head, fail=True))

    def test_the_source_switch_picks_the_source_commands_and_needs_install_permission(self):
        flow = dict(FLOW, release_flow=dict(FLOW['release_flow'], production_source=True))
        self.write(self.repo / '.suite-gate.json', json.dumps(flow))
        self.write(self.repo / 'skills/local/x/SKILL.md', '---\nname: x\n---\n')
        head = self.commit('switch (#1)')
        self.preview(head)
        self.settle(deploy_source=f'echo source >> {self.log}; {PROVE}', rollback_source='false {commit}')
        self.assertIn('actions.install-host.allow', ' '.join(self.deploy_check('preview', head)['reasons']))
        self.write(self.global_file, '[actions.install-host]\nallow = true\n')
        self.deploy('preview', head)
        self.assertEqual(self.ran(), ['source'])

    def test_a_rollback_needs_an_earlier_full_deploy_to_the_same_site_and_a_yes(self):
        old, partial, other, never = (self.commit(f'{name} (#1)') for name in ('old', 'partial', 'other', 'never'))
        self.preview(self.commit('now (#1)'))
        done = dict(action='deploy', site='lat-prod', result='succeeded', partial=False)
        self.past(dict(action='deploy-prod', target='7100 port', result='succeeded', commit=old),
                  dict(done, commit=partial, partial=True), dict(done, commit=other, site='lat-preview'),
                  dict(done, commit=never, result='failed'))
        for commit in (partial, other, never):
            self.assertIn('it is no rollback', self.deploy('preview', commit, '--rollback', fail=True))
        self.assertIn('needs --rollback', self.deploy('preview', old, fail=True))
        self.assertEqual(self.deploy_check('preview', old, '--rollback')['reason_kinds'], ['rollback'])
        key = self.asked(f'deploy preview lat-prod {old}')
        self.answer(key, 'A')
        self.deploy('preview', old, '--rollback', '--question', key)
        self.assertEqual(self.history()[-1]['commit'], old)

    def test_old_production_entries_without_a_target_belong_to_the_only_production_site(self):
        old = self.commit('old (#1)')
        self.preview(self.commit('now (#1)'))
        self.past(dict(action='deploy-prod', target=None, result='succeeded', commit=old))
        self.assertEqual(self.deploy_check('preview', old, '--rollback')['reason_kinds'], ['rollback'])
        text = self.project_file.read_text()
        self.project_file.write_text(text + site('second', production=True))
        self.assertIn('it is no rollback', ' '.join(self.deploy_check('preview', old, '--rollback')['reasons']))

    def test_a_hotfix_ships_only_with_the_users_hotfix_yes(self):
        head = self.hotfix()
        self.ready_merge(passed=None)
        self.assertIn('not the tip of the remote `main`', self.deploy('preview', head, '--hotfix', fail=True))
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        git(self.repo, 'push', '-q', 'origin', f'{head}:refs/heads/main')
        self.assertIn('not approved', self.deploy('preview', head, '--hotfix', fail=True))
        git(self.repo, 'push', '-qf', 'origin', f'{self.released}:refs/heads/main')
        self.push_do(head, '--question', 'D1')
        self.assertIn('needs --rollback', self.deploy('preview', head, fail=True))
        self.assertIn('--hotfix is for a production site', self.deploy('dev', head, '--hotfix', fail=True))
        self.deploy('preview', head, '--hotfix')
        self.assertEqual((self.history()[-1]['commit'], self.history()[-1]['hotfix']), (head, True))

    def test_flags_that_fit_no_deploy_are_refused(self):
        head = self.commit('feature (#1)')
        for flag in ('--partial', '--full'):
            self.assertIn('always in full', self.deploy('dev', head, flag, fail=True))
        for flag in ('--rollback', '--hotfix', '--full'):
            result = self.run_tool('check', '--action', 'push', '--branch', 'dev', flag)
            self.assertEqual(result.returncode, 1)
            self.assertIn('only for --action deploy', result.stderr)

    def test_the_real_deploy_script_builds_the_named_commit_while_head_is_elsewhere(self):
        for name in ('curl', 'systemctl', 'bun'):
            self.write(self.bin / name, '#!/bin/sh\n' + ('printf 200\n' if name == 'curl' else 'exit 0\n'))
            (self.bin / name).chmod(0o755)
        self.write(self.bin / 'trash', '#!/bin/sh\nmv -- "$1" "$(mktemp -d)"\n')
        (self.bin / 'trash').chmod(0o755)
        self.write(self.repo / '.gitignore', '.lat/\nboard/build*\n')
        (self.repo / 'board/scripts').mkdir(parents=True)
        shutil.copy(BOARD_SCRIPTS / 'deploy.sh', self.repo / 'board/scripts/deploy.sh')
        approved = self.commit('approved', 'board/source.txt')
        self.preview(approved)
        self.commit('ahead', 'board/source.txt')
        self.settle(deploy='LAT_DEPLOY_COMMIT={commit} LAT_DEPLOY_INSTALL=true LAT_DEPLOY_RESTART=true LAT_DEPLOY_BUILD='
                           '\'mkdir -p "$LAT_BOARD_BUILD_DIR" && cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"\' '
                           'bash board/scripts/deploy.sh')
        self.deploy('preview', approved)
        self.assertEqual((self.repo / 'board/build/index.js').read_text(), 'approved')
        self.assertEqual(self.history()[-1]['result'], 'succeeded')


class ReleaseBranch(Case):
    """Which branch production ships from (#1153), and that a hotfix on main is not taken back."""

    def source(self, on):
        flow = dict(FLOW, release_flow=dict(FLOW['release_flow'], production_source=on))
        self.write(self.repo / '.suite-gate.json', json.dumps(flow))
        self.write(self.global_file, '[actions.install-host]\nallow = true\n')
        return self.commit(f'switch {on} (#1)', 'switch.txt')

    def install(self, *commit):
        return self.check('install-host', *(('--commit', *commit) if commit else ()))

    def refuses(self, reason, verdict):
        self.assertNotEqual(verdict['verdict'], 'allow')
        self.assertIn(reason, ' '.join(verdict['reasons']))

    def approved_hotfix(self):
        """An approved hotfix from the released commit, on the remote main."""
        return self.approved_hotfix_at(self.hotfix())

    def real_release(self):
        """The production site ships with the real release.py; what it installs and restarts is faked."""
        for name in ('curl', 'systemctl', 'bun'):
            self.write(self.bin / name, '#!/bin/sh\n' + ('printf 200\n' if name == 'curl' else 'exit 0\n'))
            (self.bin / name).chmod(0o755)
        self.write(self.bin / 'trash', '#!/bin/sh\nmv -- "$1" "$(mktemp -d)"\n')
        (self.bin / 'trash').chmod(0o755)
        self.write(self.repo / '.gitignore', '.lat/\nboard/build*\n')
        fakes = (f'LAT_RELEASE_DIR={self.root}/release LAT_RELEASE_INSTALL=true LAT_RELEASE_RESTART=true '
                 'LAT_DEPLOY_INSTALL=true LAT_DEPLOY_RESTART=true LAT_DEPLOY_BUILD=\'mkdir -p "$LAT_BOARD_BUILD_DIR" '
                 '&& cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"\' ')
        script = f'{fakes}{shlex.quote(sys.executable)} {SCRIPTS.parents[3] / "scripts/release.py"}'
        self.settle(deploy_source=f'{script} publish --commit {{commit}}',
                    rollback_source=f'{script} rollback --commit {{commit}}')

    def built(self):
        return (self.repo / 'board/build/index.js').read_text()

    def stale_preview_is_refused(self, on):
        self.source(on)
        self.real_release()
        base = self.commit('base', 'board/source.txt')
        git(self.repo, 'push', '-q', 'origin', 'dev:main')
        self.released = base
        old = self.commit('old preview (#1)', 'board/source.txt')
        self.preview(old)
        self.assertEqual(self.install(old)['verdict'], 'allow')
        self.deploy('preview', old)
        fix = self.approved_hotfix()
        self.deploy('preview', fix, '--hotfix')
        self.assertEqual((self.history()[-1]['commit'], self.history()[-1]['hotfix']), (fix, True))
        git(self.repo, 'switch', '-q', 'dev')
        self.refuses('does not contain the latest remote `main`', self.install(old))
        self.assertIn('does not contain the latest remote `main`', self.deploy('preview', old, fail=True))
        before = self.project_file.read_text()
        self.project_file.write_text(before.replace('auto_deploy = true', 'auto_deploy = false'))
        key = self.asked(f'deploy preview lat-prod {old}')
        self.assertIn(f'deploy preview lat-prod {old}', (self.decisions / f'{key}.md').read_text())
        self.answer(key, 'A')
        self.deploy('preview', old, '--rollback', '--question', key)
        self.assertEqual((self.history()[-1]['commit'], self.history()[-1]['rollback']), (old, True))
        self.project_file.write_text(before)
        git(self.repo, 'merge', '-q', '--no-edit', fix)
        merged = git(self.repo, 'rev-parse', 'HEAD')
        self.passed(merged)
        self.preview(merged)
        self.assertEqual(self.install(merged)['verdict'], 'allow')
        self.deploy('preview', merged)
        self.assertEqual((self.history()[-1]['commit'], self.history()[-1]['result']), (merged, 'succeeded'))

    def test_a_preview_without_the_hotfix_is_refused_with_the_source_switch_on(self):
        self.stale_preview_is_refused(True)
        self.assertEqual(self.built(), 'old preview (#1)')

    def test_a_preview_without_the_hotfix_is_refused_with_the_source_switch_off(self):
        self.stale_preview_is_refused(False)

    def test_production_ships_only_the_tip_of_the_branch_bound_to_it(self):
        for name in ('preview', 'main'):  # LoopAgentTeams, Morari
            for on in (True, False):
                with self.subTest(name, source=on):
                    self.settings(site('prod', production=True, deploy=PROVE),
                                  branch('dev', True, True), branch(name, deploy=True, to='prod', full=True))
                    first = self.source(on)
                    git(self.repo, 'push', '-q', 'origin', 'dev:main')
                    tip = self.commit(f'{name} {on} (#1)')
                    git(self.repo, 'push', '-q', 'origin', f'{tip}:refs/heads/{name}')
                    ahead = self.commit(f'ahead {name} {on} (#1)')
                    self.assertEqual(self.deploy_check(name, tip)['verdict'], 'allow')
                    for commit in (first, ahead):
                        self.refuses(f'not the tip of the remote `{name}`', self.deploy_check(name, commit))
                    if on:
                        self.assertEqual((self.install()['verdict'], self.install(tip)['verdict']), ('allow', 'allow'))
                        self.refuses(f'not the tip of the remote `{name}`', self.install(ahead))
                    else:  # from the integration branch, as before
                        self.assertEqual(self.install(ahead)['verdict'], 'allow')

    def test_with_main_bound_and_the_switch_off_skills_install_from_dev_as_before(self):
        self.settings(site('prod', production=True), branch('main', to='prod', full=True))
        head = self.source(False)
        git(self.repo, 'push', '-q', 'origin', f'{self.hotfix()}:refs/heads/main')
        git(self.repo, 'switch', '-q', 'dev')
        self.assertEqual(self.install(head)['verdict'], 'allow')

    def test_the_skills_of_a_hotfix_install_only_when_approved_and_not_yet_in_the_preview(self):
        self.source(True)
        self.preview('dev')
        head = self.hotfix()
        git(self.repo, 'push', '-q', 'origin', f'{head}:refs/heads/main')
        self.refuses('has not approved', self.install(head))
        git(self.repo, 'push', '-qf', 'origin', f'{self.released}:refs/heads/main')
        self.assertEqual(self.approved_hotfix_at(head), head)
        self.assertEqual(self.install(head)['verdict'], 'allow')
        git(self.repo, 'switch', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--no-edit', head)
        self.preview('dev')
        self.refuses('not the tip of the remote `preview`', self.install(head))

    def approved_hotfix_at(self, head):
        self.ready_merge(passed=None)
        self.approval('D1', head, 'push', '--branch', 'main', '--commit', head, branch='main')
        self.push_do(head, '--question', 'D1')
        return head

    def test_a_production_site_without_a_branch_installs_nothing(self):
        head = self.source(True)
        git(self.repo, 'push', '-q', 'origin', 'dev:main')
        self.preview(head)
        self.settings(site('lat-prod', production=True), branch('preview'), branch('main'))
        for commit in ((), (head,)):
            self.refuses('no branch in [branch_targets] deploys to the production site', self.install(*commit))

    def test_skills_install_from_the_checked_commit_wherever_the_command_is_started(self):
        scripts = SCRIPTS.parents[3] / 'scripts'
        (self.repo / 'scripts').mkdir()
        shutil.copy(scripts / 'install-skills.py', self.repo / 'scripts')
        shutil.copytree(SCRIPTS.parents[1] / 'three-tier-testing/scripts', ignore=shutil.ignore_patterns('__pycache__'),
                        dst=self.repo / 'skills/local/three-tier-testing/scripts')
        self.write(self.bin / 'bunx', f"""#!{sys.executable}
import shutil, sys
from pathlib import Path
args = sys.argv[1:]
for name in args[args.index('--skill') + 1:args.index('--global')]:
    for place in ('.agents/skills', '.claude/skills', '.gemini/config/skills'):
        shutil.copytree(next(Path(args[2]).glob('skills/*/' + name)), Path.home() / place / name, dirs_exist_ok=True)
""")
        (self.bin / 'bunx').chmod(0o755)
        self.source(False)
        skill = '---\nname: x\n---\n'
        self.write(self.repo / 'skills/local/x/SKILL.md', skill + 'stale\n')
        old = self.commit('old (#1)')
        stale = self.root / 'stale'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(stale), old)
        self.write(self.repo / 'skills/local/x/SKILL.md', skill + 'with the hotfix\n')
        head = self.commit('with the hotfix (#1)')
        git(self.repo, 'push', '-q', 'origin', 'dev:main')
        installed = self.root / 'home/.agents/skills/x/SKILL.md'
        for script in ('scripts/install-skills.py', str(stale / 'scripts/install-skills.py')):
            with self.subTest(script):
                shutil.rmtree(self.root / 'home', ignore_errors=True)
                result = self.run_tool('do', '--action', 'install-host', '--workspace', str(self.repo), '--commit', head,
                                       '--', sys.executable, script, cwd=stale)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(installed.read_text(), skill + 'with the hotfix\n')
        silent = self.run_tool('do', '--action', 'install-host', '--workspace', str(self.repo), '--commit', head,
                               '--', 'true', cwd=stale)
        self.assertNotEqual(silent.returncode, 0)
        self.assertIn('did not report', silent.stderr)

    def test_two_branches_on_production_sites_leave_the_source_undecided(self):
        head = self.source(True)
        git(self.repo, 'push', '-q', 'origin', 'dev:main')
        self.preview(head)
        text = self.project_file.read_text()
        self.project_file.write_text(text.replace(branch('main'), branch('main', to='lat-prod', full=True)))
        self.refuses('cannot tell which branch production ships from', self.install(head))


class Worktree(Case):
    """Morari: dev and preview share a test site that deploys from its own worktree."""

    def setUp(self):
        super().setUp()
        self.write(self.repo / '.gitignore', '.lat/\n.worktrees/\n')
        self.tree = self.repo / '.worktrees/review-site'
        self.approved = self.commit('approved', 'app.txt')
        self.preview(self.approved)
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(self.tree))
        self.head = self.commit('ahead', 'app.txt')
        self.shared('git checkout -q --detach {commit} && ')

    def shared(self, checkout, worktree='.worktrees/review-site'):
        command = f'{checkout}echo "$PWD $(cat app.txt)" >> {self.log} && : {{commit}}'
        self.settings(site('ai-dev', worktree=worktree, deploy=command, rollback=command),
                      branch('dev', True, True, True, 'ai-dev', False), branch('preview', deploy=True, to='ai-dev', full=True))

    def test_the_approved_preview_is_built_while_dev_and_the_worktree_are_ahead(self):
        git(self.tree, 'checkout', '-q', '--detach', self.head)
        self.deploy('preview', self.approved)
        self.assertEqual(self.ran(), [f'{self.tree} approved'])
        self.deploy('dev', self.head)
        self.assertEqual(self.ran()[1:], [f'{self.tree} ahead'])
        self.assertEqual(git(self.repo, 'symbolic-ref', '--short', 'HEAD'), 'dev')

    def test_a_dirty_or_wrong_worktree_is_refused(self):
        (self.tree / 'left.txt').write_text('x')
        self.assertIn('uncommitted changes', self.deploy('preview', self.approved, fail=True))
        (self.tree / 'left.txt').unlink()
        for worktree, reason in (('.', 'must be a separate worktree'), ('.worktrees', 'folder inside a worktree'),
                                 ('.worktrees/gone', 'is not a worktree')):
            with self.subTest(worktree):
                self.shared('', worktree)
                self.assertIn(reason, self.deploy('preview', self.approved, fail=True))
        self.assertEqual(self.ran(), [])

    def test_the_approved_commit_is_checked_out_before_a_command_that_does_not(self):
        git(self.tree, 'checkout', '-q', '--detach', self.head)
        self.shared('')
        self.deploy('preview', self.approved)
        self.assertEqual(self.ran(), [f'{self.tree} approved'])

    def test_a_worktree_that_cannot_be_put_at_the_commit_runs_nothing(self):
        git(self.tree, 'checkout', '-q', '--detach', self.head)
        lock = self.repo / '.git/worktrees/review-site/index.lock'
        lock.touch()
        self.assertIn('cannot check out', self.deploy('preview', self.approved, fail=True))
        # Nor on a branch that is at the commit already: it could move under the command.
        lock.unlink()
        git(self.tree, 'checkout', '-q', '-b', 'review', self.approved)
        lock.touch()
        self.assertIn('cannot check out', self.deploy('preview', self.approved, fail=True))
        self.assertEqual((self.ran(), self.history()), ([], []))
        lock.unlink()
        self.deploy('preview', self.approved)
        self.assertEqual(git(self.tree, 'rev-parse', '--symbolic-full-name', 'HEAD'), 'HEAD')

    def test_an_ignored_local_file_the_commit_tracks_is_left_alone(self):
        old = self.commit('tracked setting', 'local.conf')
        self.preview(old)
        git(self.repo, 'rm', '-q', 'local.conf')
        self.write(self.repo / '.gitignore', '.lat/\n.worktrees/\nlocal.conf\n')
        git(self.tree, 'checkout', '-q', '--detach', self.commit('ignored now', 'app.txt'))
        (self.tree / 'local.conf').write_bytes(b'mine\n')
        self.assertIn('local.conf', self.deploy('preview', old, fail=True))
        self.assertEqual((self.tree / 'local.conf').read_bytes(), b'mine\n')
        self.assertEqual((self.ran(), self.history()), ([], []))

    def test_a_command_that_leaves_another_checkout_is_a_failure(self):
        self.shared(f'git checkout -q --detach {self.head} && ')
        self.assertIn('another commit was built', self.deploy('preview', self.approved, fail=True))
        self.assertEqual(self.history()[-1]['result'], 'failed')


class Runbook(Case):
    IDS = {'app': 'sha256:' + 'a' * 64, 'agent': 'sha256:' + 'b' * 64}
    STALE = 'sha256:' + 'c' * 64

    def setUp(self):
        super().setUp()
        self.head = self.commit('release (#1)')
        git(self.repo, 'push', '-q', 'origin', 'dev:main')
        self.site()

    def site(self, services=('app', 'agent')):
        self.settings(site('ai-prod', production=True, deploy=None, deploy_mode='runbook', runbook='docs/deploy.md',
                           rollback='docs/deploy.md Rollback', services=list(services) if services else None),
                      branch('dev', True, True), branch('main', deploy=True, to='ai-prod', full=True))

    def switch(self, images=None, builds=None, more='', proof=None):
        """A runbook command: it leaves an images.list and a build record behind."""
        def put(rows, name):
            return ''.join(f'echo "{row}" >> "${name}"; ' for row in rows)
        images = self.IDS if images is None else images
        builds = [(name, image, self.head) for name, image in self.IDS.items()] if builds is None else builds
        return ('sh', '-c', put((f'{name} img:{name} {image}' for name, image in images.items()), 'LAT_DEPLOY_IMAGES')
                + put((' '.join(row) for row in builds), 'LAT_DEPLOY_BUILDS')
                + (f'echo {proof} > "$LAT_RELEASE_PROOF"; ' if proof else '') + f'echo x >> {self.log}; {more}')

    def refused(self, reason, *flags, run=None):
        self.assertIn(reason, self.deploy('main', self.head, *flags, run=self.switch() if run is None else run, fail=True))

    def test_the_scope_must_be_said_and_full_takes_no_narrowed_command(self):
        self.refused('say --partial')
        self.refused('give one of', '--partial', '--full')
        self.refused('give its command', '--full', run=())
        for run in (('docker', 'compose', 'up', '--no-deps', 'app'), ('sh', '-c', 'docker compose up --no-deps app'),
                    ('docker', 'compose', 'up', '--no-deps=true')):
            self.refused('--no-deps', '--full', run=run)
        self.assertEqual((self.ran(), self.history()), ([], []))
        result = self.run_tool('check', '--action', 'deploy', '--branch', 'main', '--commit', self.head)
        self.assertIn('say --partial', result.stderr)

    def test_the_checkout_must_be_the_approved_commit_before_and_after(self):
        (self.repo / 'left.txt').write_text('x')
        self.refused('has uncommitted changes', '--full')
        (self.repo / 'left.txt').unlink()
        self.commit('ahead (#1)')
        for flag in ('--full', '--partial'):
            self.refused('not at the approved', flag)
        self.assertEqual(self.ran(), [])
        git(self.repo, 'checkout', '-q', '--detach', self.head)
        self.refused('not at the approved', '--full', run=self.switch(more='git checkout -q dev'))
        self.assertEqual(self.history()[-1]['result'], 'failed')

    def test_full_needs_every_service_on_an_image_built_from_the_commit(self):
        app, agent = self.IDS.items()
        for name, run, reason in (
                ('no evidence', self.switch({}, []), 'nothing shows which images'),
                ('stale image', self.switch(dict(self.IDS, agent=self.STALE)), 'for the image of agent'),
                ('stale image with its own record', self.switch(
                    dict(self.IDS, agent=self.STALE), [(*app, self.head), ('agent', self.STALE, self.released)]),
                 'for the image of agent'),
                ('no build record', self.switch(builds=[]), 'for the image of app, agent'),
                ('service left out', self.switch(dict([app])), 'not switched: agent'),
                ('a tag for an ID', self.switch(dict(self.IDS, agent='agent:latest')), 'unreadable image line'),
                ('proof beside a stale image', self.switch(dict(self.IDS, agent=self.STALE), proof=self.head),
                 'for the image of agent'),
                ('proof of another commit', self.switch(proof=self.released), 'names another commit')):
            with self.subTest(name):
                self.refused(reason, '--full', run=run)
                self.assertEqual((self.history()[-1]['result'], self.history()[-1]['partial']), ('failed', False))
        self.deploy('main', self.head, '--full', run=self.switch())
        self.assertEqual((self.history()[-1]['result'], self.history()[-1]['partial']), ('succeeded', False))

    def test_a_reported_commit_stands_for_the_build_but_never_for_the_services(self):
        for name, images, reason in (('commit only', {}, 'nothing shows which images'),
                                     ('one service', {'app': self.IDS['app']}, 'not switched: agent')):
            with self.subTest(name):
                self.refused(reason, '--full', run=self.switch(images, [], proof=self.head))
                self.assertEqual(self.history()[-1]['result'], 'failed')
        self.deploy('main', self.head, '--full', run=self.switch(builds=[], proof=self.head))
        self.assertEqual(self.history()[-1]['result'], 'succeeded')
        self.site(services=None)
        for proof in (None, self.head):
            self.refused('services does not list', '--full', run=self.switch(proof=proof))

    def test_partial_is_recorded_as_partial_and_is_no_rollback_target(self):
        self.deploy('main', self.head, '--partial', run=self.switch({}, []))
        self.assertEqual((self.history()[-1]['result'], self.history()[-1]['partial']), ('succeeded', True))
        self.refused('it is no rollback', '--partial', '--rollback')

    def test_a_failed_command_is_a_failure_whatever_it_proves(self):
        self.deploy('main', self.head, '--full', run=self.switch(more='exit 3'), fail=True)
        self.assertEqual(self.history()[-1]['result'], 'failed')


class Card(Case):
    def setUp(self):
        super().setUp()
        self.settle(dev=False, preview=False)
        self.head = self.commit('feature (#1)')
        self.preview(self.head)

    def test_a_yes_covers_only_its_branch_site_and_commit(self):
        action = f'deploy dev lat-preview {self.head}'
        key = self.asked(action)
        self.assertIn(f'- action: {action}\n', (self.decisions / f'{key}.md').read_text())
        self.answer(key, 'A')
        self.assertIn(f'asks about `{action}`', self.deploy('preview', self.head, '--question', key, fail=True))
        before = self.project_file.read_text()
        self.project_file.write_text(before.replace('site = "lat-preview"', 'site = "lat-prod"'))
        self.assertIn(f'asks about `{action}`', self.deploy('dev', self.head, '--question', key, fail=True))
        self.project_file.write_text(before)
        self.assertEqual(self.ran(), [])
        self.deploy('dev', self.head, '--question', key)
        self.assertEqual((len(self.ran()), self.history()[-1]['question']), (1, key))
        self.assertIn('asks about', self.deploy('dev', self.commit('next (#1)'), '--question', key, fail=True))

    def test_a_card_that_does_not_name_all_four_is_refused(self):
        for action, reason in ((f'deploy dev {self.head}', 'write the action as'), ('deploy dev lat-preview', 'write the'),
                               (f'deploy dev lat-prod {self.head}', 'deploys to `lat-preview`'),
                               (f'deploy dev lat-preview {self.head} x', 'write the')):
            with self.subTest(action):
                self.assertIn(reason, self.asked(action, fail=True))
        key = self.asked(f'deploy dev lat-preview {self.head}')
        self.answer(key, 'A')
        path = self.decisions / f'{key}.md'
        text = path.read_text()
        for line in (f'deploy dev {self.head}', f'deploy dev lat-preview {self.head[:12]}', f'deploy-test {self.head}'):
            path.write_text(text.replace(f'deploy dev lat-preview {self.head}', line))
            self.assertIn('asks about', self.deploy('dev', self.head, '--question', key, fail=True), line)

    def test_a_no_about_one_site_holds_it_and_a_yes_about_another_does_not_free_it(self):
        first = self.asked(f'deploy dev lat-preview {self.head}')
        self.answer(first, 'A')
        self.answer(self.asked(f'deploy dev lat-preview {self.head}'), 'B')
        other = self.asked(f'deploy preview lat-prod {self.head}')
        self.answer(other, 'A')
        self.assertIn('no longer approves this', self.deploy('dev', self.head, '--question', first, fail=True))
        self.deploy('preview', self.head, '--question', other)


class Standing(Case):
    def entry(self, action, **extra):
        kinds = extra.pop('kinds', ['allow-false'])
        return (f'{{action = "{action}", ' + ''.join(f'{key} = "{value}", ' for key, value in extra.items())
                + f'kinds = {json.dumps(kinds)}, source = "D7", at = "2026-12-30T00:00:00+00:00"}}')

    def stand(self, *entries):
        self.settings(site('one'), site('two'),
                      branch('dev', to='one', full=False) + (f'always = [{", ".join(entries)}]\n' if entries else ''),
                      branch('preview', to='two', full=True))
        self.head = self.ready()
        self.past(*(dict(action='deploy', site=name, commit=self.released, result='succeeded', partial=False)
                    for name in ('one', 'two')))  # what a deploy brings is only known from an earlier one

    def verdicts(self):
        return {action: self.check(action, '--branch', 'dev', '--commit', self.head)['verdict']
                for action in ('merge', 'push', 'deploy')}

    def test_an_open_entry_lets_through_only_its_own_action_site_and_reasons(self):
        self.stand()
        self.assertEqual(set(self.verdicts().values()), {'ask'})
        for action, extra in (('merge', {}), ('push', {}), ('deploy', dict(site='one'))):
            with self.subTest(action):
                self.stand(self.entry(action, **extra))
                self.assertEqual({name for name, verdict in self.verdicts().items() if verdict == 'allow'}, {action})
                self.assertIn(f'always {action} dev{" one" if extra else ""} from project (source D7)',
                              self.run_tool('show').stdout)
        self.preview(self.head)
        self.assertEqual(self.deploy_check('preview', self.head)['verdict'], 'ask')
        self.stand(self.entry('deploy', site='two'))
        self.assertEqual(self.verdicts()['deploy'], 'ask')
        self.assertIn('not in effect', self.run_tool('show').stdout)
        self.stand(self.entry('merge', kinds=['no-ticket']))
        self.assertEqual(self.verdicts()['merge'], 'ask')

    def test_the_fourth_yes_can_stand_and_is_closed_alone(self):
        self.stand(self.entry('merge'))
        for number in range(4):
            self.head = self.commit(f'work {number} (#1)')
            key = self.asked(f'deploy dev one {self.head}')
            card = (self.decisions / f'{key}.md').read_text()
            self.assertEqual('always-option: C' in card, number == 3)
            self.answer(key, 'C' if number == 3 else 'A')
            self.deploy('dev', self.head, '--question', key)
        self.assertIn('部署 dev 到 one', card)
        entry = self.targets()['dev']['always'][1]
        self.assertRegex(entry.pop('at'), r'\+00:00$')
        self.assertEqual(entry, dict(action='deploy', site='one', kinds=['allow-false'], source=key))
        self.head = self.ready()
        self.assertEqual(self.verdicts(), dict(merge='allow', push='ask', deploy='allow'))
        self.decision('D-9', ['- grant: project branch-target branch=dev auto_deploy=false'])
        result = self.grant('--layer', 'project', '--action', 'branch-target', '--branch', 'dev',
                            '--set', 'auto_deploy=false', '--source', 'D-9')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('closed_at', self.targets()['dev']['always'][1])
        self.assertNotIn('closed_at', self.targets()['dev']['always'][0])
        self.assertEqual(self.verdicts(), dict(merge='allow', push='ask', deploy='ask'))


    def close(self, action, *site, fail=False):
        line = f'branch=dev close={action}' + (f' site={site[0]}' if site else '')
        self.decision('D-9', [f'- grant: project branch-target {line}'])
        result = self.grant('--layer', 'project', '--action', 'branch-target', '--branch', 'dev', '--close-always', action,
                            *(('--site', *site) if site else ()), '--source', 'D-9')
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stderr

    def closed(self):
        return [(entry['action'], entry.get('site')) for entry in self.targets()['dev']['always'] if 'closed_at' in entry]

    def test_one_standing_yes_is_closed_and_its_siblings_stay(self):
        self.stand(self.entry('merge'), self.entry('push'), self.entry('deploy', site='one'),
                   self.entry('deploy', site='two'))
        self.close('deploy', 'two')
        self.assertEqual(self.closed(), [('deploy', 'two')])
        self.assertEqual(set(self.verdicts().values()), {'allow'})
        self.close('deploy', 'one')
        self.close('push')
        self.assertEqual(self.closed(), [('push', None), ('deploy', 'one'), ('deploy', 'two')])
        self.assertEqual(self.verdicts(), dict(merge='allow', push='ask', deploy='ask'))
        before = self.project_file.read_bytes()
        self.assertIn('no open standing yes to push', self.close('push', fail=True))
        self.assertIn('--site <site> for deploy only', self.close('deploy', fail=True))
        self.assertIn('--site <site> for deploy only', self.close('merge', 'one', fail=True))
        self.assertEqual(self.project_file.read_bytes(), before)

    def tables(self):
        """The same standing yeses written as [[…]] tables, one header quoted, with comments."""
        self.stand()
        text = self.project_file.read_text()
        self.project_file.write_text(text.replace('[branch_targets.preview]', """[[branch_targets.dev.always]]
# why push stands
action = "push"
kinds = [
  "allow-false",  # the switch
]
source = "D7"
at = "2026-12-30T00:00:00+00:00"

[[branch_targets."dev".always]]
action = "merge"
kinds = ["allow-false"]
source = "D8"
at = "2026-12-30T00:00:00+00:00"

[branch_targets.preview]"""))
        self.assertEqual(self.verdicts(), dict(merge='allow', push='allow', deploy='ask'))

    def test_standing_yeses_written_as_table_arrays_are_closed_and_added_to(self):
        self.tables()
        others = {name: row for name, row in self.targets().items() if name != 'dev'}
        self.decision('D-9', ['- grant: project branch-target branch=dev auto_push=false'])
        result = self.grant('--layer', 'project', '--action', 'branch-target', '--branch', 'dev',
                            '--set', 'auto_push=false', '--source', 'D-9')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.closed(), [('push', None)])
        self.assertEqual(self.verdicts(), dict(merge='allow', push='ask', deploy='ask'))
        self.assertEqual({name: row for name, row in self.targets().items() if name != 'dev'}, others)
        for comment in ('# why push stands', '# the switch'):
            self.assertIn(comment, self.project_file.read_text())
        self.tables()
        self.close('merge')
        self.assertEqual(self.closed(), [('merge', None)])
        self.tables()
        for number in range(4):
            self.head = self.commit(f'work {number} (#1)')
            key = self.asked(f'deploy dev one {self.head}')
            self.answer(key, 'C' if number == 3 else 'A')
            self.deploy('dev', self.head, '--question', key)
        self.assertEqual([entry['action'] for entry in self.targets()['dev']['always']], ['push', 'merge', 'deploy'])

    def test_a_push_to_the_production_branch_is_confirmed_every_time(self):
        for name, flow, target in (('direct project', None, 'main'), ('release flow', 'stable', 'stable')):
            with self.subTest(name):
                registry = {key: value for key, value in FLOW.items() if key != 'release_flow'}
                if flow:
                    registry['release_flow'] = dict(FLOW['release_flow'], production=flow)
                self.write(self.repo / '.suite-gate.json', json.dumps(registry))
                self.settings(branch('dev', True, True), branch(target))
                for number in range(4):
                    self.head = self.commit(f'{name} {number} (#1)')
                    git(self.repo, 'push', '-q', 'origin', 'dev')  # no branch keeps the earlier registry
                    self.ready()
                    if flow:
                        break  # The flow's own release reason is covered by test_release_flow.
                    key = self.asked(f'push {target} {self.head}')
                    text = (self.decisions / f'{key}.md').read_text()
                    self.assertNotIn('always-option', text)
                    self.assertIn('每次都要確認', re.search(r'always-never: (.*)', text)[1])
                    self.answer(key, 'A')
                # Nor does one written by hand open it.
                self.settings(branch('dev', True, True), branch(target) + f'always = [{self.entry("push")}]\n')
                self.assertIn('allow-false', self.check('push', '--branch', target, '--commit', self.head)['reason_kinds'])
                self.assertIn('(not in effect', self.run_tool('show').stdout)


class Grant(Case):
    def switch(self, value, name='dev', source=None, layer='project', fail=False):
        self.decision('D-1', [source or f'- grant: project branch-target branch={name} {value}'])
        result = self.grant('--layer', layer, '--action', 'branch-target', '--branch', name, '--set', value,
                            '--source', 'D-1')
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stderr

    def test_the_replaced_actions_are_refused_without_a_write(self):
        before = self.project_file.read_bytes()
        for action in OLD:
            with self.subTest(action):
                self.decision('D-1', [f'- grant: project {action} allow=false'])
                result = self.grant('--layer', 'project', '--action', action, '--allow', 'false', '--source', 'D-1')
                self.assertEqual(result.returncode, 1)
                self.assertIn('--action branch-target --branch', result.stderr)
        self.assertEqual((self.project_file.read_bytes(), self.records()), (before, []))
        for layer, action in (('global', 'push'), ('project', 'install-host')):
            self.decision('D-1', [f'- grant: {layer} {action} allow=false'])
            result = self.grant('--layer', layer, '--action', action, '--allow', 'false', '--source', 'D-1')
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_switch_is_written_to_its_branch_only(self):
        others = {name: row for name, row in self.targets().items() if name != 'dev'}
        self.switch('auto_push=false')
        self.assertEqual((self.targets()['dev']['auto_push'], self.targets()['dev']['source']), (False, 'D-1'))
        self.assertEqual({name: row for name, row in self.targets().items() if name != 'dev'}, others)
        self.assertEqual(self.records()[-1]['grant'], 'project branch-target branch=dev auto_push=false')
        self.switch('auto_push=true')
        self.assertIs(self.targets()['dev']['auto_push'], True)

    def test_a_switch_the_branch_may_not_have_is_refused(self):
        before = self.project_file.read_bytes()
        for value, name, reason in (('auto_push=true', 'main', 'always asks the user'),
                                    ('auto_deploy=true', 'main', 'has no site'),
                                    ('auto_merge=true', 'gone', 'does not list `gone`'),
                                    ('allow=true', 'dev', '--set takes'), ('auto_merge=yes', 'dev', '--set takes')):
            with self.subTest(value, branch=name):
                self.assertIn(reason, self.switch(value, name, fail=True))
        self.assertIn('no `- grant:` line matches', self.switch(
            'auto_merge=false', source='- grant: project branch-target branch=preview auto_merge=false', fail=True))
        self.assertIn('--layer project', self.switch('auto_merge=true', layer='global', fail=True))
        self.assertEqual((self.project_file.read_bytes(), self.records()), (before, []))
        self.write(self.project_file, '[actions.push]\nallow = false\n')
        self.assertIn('has no [branch_targets]', self.switch('auto_push=true', fail=True))


del ReleaseCases
